package opencode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/datadirlock"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

type v2Credential struct {
	ID            string          `json:"id"`
	IntegrationID string          `json:"integrationID"`
	Label         string          `json:"label"`
	Active        bool            `json:"active"`
	Value         json.RawMessage `json:"value"`
	legacy        bool
}

type v2SyncFingerprint struct {
	Source        string `json:"source"`
	Destination   string `json:"destination"`
	DestinationID string `json:"destinationID,omitempty"`
	LocalRefresh  bool   `json:"localRefresh,omitempty"`
}

const v2AuthStateFile = ".opencode-auth-sync.json"

type v2AuthState struct {
	Version  int                          `json:"version"`
	Accounts map[string]v2SyncFingerprint `json:"accounts"`
	// KnownIDs distinguishes stale rows present before sync (false) and
	// rows managed by sync (true) from new, isolated native sign-ins (absent).
	KnownIDs      map[string]bool   `json:"knownIDs"`
	LegacyLogouts map[string]string `json:"legacyLogouts,omitempty"`
}

// LockV2Credentials serializes AO's sign-in and sync transactions: neither
// may change the selection between the other's export/import and switch.
func LockV2Credentials(ctx context.Context, home string) (unlock func(), err error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return nil, err
	}
	lock, err := datadirlock.AcquireNamed(ctx, home, ".opencode-auth-sync.lock", time.Minute)
	if err != nil {
		return nil, err
	}
	return func() { _ = lock.Release() }, nil
}

// V2LaunchAuthHome validates the terminal's database before locking its account store.
func V2LaunchAuthHome() (string, error) {
	home, err := V2DataHome()
	if err != nil || os.Getenv("OPENCODE_DB") != V2DatabasePath(home) {
		return "", errors.New("invalid OpenCode 2 account setup")
	}
	return home, nil
}

// WithV2NativeAuth holds the credential lock in the terminal process for the entire native flow.
func WithV2NativeAuth(ctx context.Context, binary, home, action string, run func() error) error {
	unlock, err := LockV2Credentials(ctx, home)
	if err != nil {
		return err
	}
	defer unlock()
	path := filepath.Join(home, v2AuthStateFile)
	state, err := readV2SyncState(ctx, path)
	if err != nil {
		return err
	}
	var destination []v2Credential
	if state.KnownIDs == nil || action == "logout" {
		probe, cancel := context.WithTimeout(ctx, 15*time.Second)
		destination, err = isolatedV2Credentials(probe, binary, home)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if action == "logout" {
				return errors.Errorf("could not record OpenCode accounts before logout: %w", err)
			}
			slog.WarnContext(ctx, "opencode-v2: preserving unknown local accounts after failed pre-login export", "error", err)
		}
	}
	if state.KnownIDs == nil {
		state.KnownIDs = v2InitialIDs(destination)
		if err := writeV2SyncState(path, state); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := run(); err != nil || action != "logout" {
		return err
	}
	probe, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	remaining, err := isolatedV2Credentials(probe, binary, home)
	if err != nil {
		return errors.Errorf("could not check OpenCode accounts after logout: %w", err)
	}
	ids := v2InitialIDs(remaining)
	for _, removed := range destination {
		if _, exists := ids[removed.ID]; exists {
			continue
		}
		if !state.KnownIDs[removed.ID] && removed.Active {
			if state.LegacyLogouts == nil {
				state.LegacyLogouts = make(map[string]string)
			}
			state.LegacyLogouts[removed.IntegrationID] = v2ValueFingerprint(removed.Value)
		}
		state.KnownIDs[removed.ID] = true
	}
	return writeV2SyncState(path, state)
}

func v2InitialIDs(destination []v2Credential) map[string]bool {
	ids := make(map[string]bool, len(destination))
	for _, credential := range destination {
		ids[credential.ID] = false
	}
	return ids
}

// SyncV2Credentials copies source credentials and selections into OpenCode 2's
// isolated home. OpenCode's auth commands must never open the live source
// database: starting their standalone server can migrate it.
func SyncV2Credentials(ctx context.Context, binary, dataHome, workDir string, projectEnv map[string]string) error {
	unlock, err := LockV2Credentials(ctx, dataHome)
	if err != nil {
		return err
	}
	defer unlock()
	source, err := exportV2Source(ctx, binary, dataHome)
	if err != nil || len(source) == 0 {
		return err
	}
	statePath := filepath.Join(dataHome, v2AuthStateFile)
	state, err := readV2SyncState(ctx, statePath)
	if err != nil {
		return errors.Errorf("read OpenCode credential sync state: %w", err)
	}
	destination, err := isolatedV2Credentials(ctx, binary, dataHome)
	if err != nil {
		return errors.Errorf("inspect isolated OpenCode credentials: %w", err)
	}
	previous := state.Accounts
	knownIDs := maps.Clone(state.KnownIDs)
	if knownIDs == nil {
		knownIDs = v2InitialIDs(destination)
	}
	byID := make(map[string]v2Credential, len(destination))
	active := make(map[string]v2Credential)
	for _, credential := range destination {
		byID[credential.ID] = credential
		if credential.Active {
			active[credential.IntegrationID] = credential
		}
	}
	// A regular OpenCode account can also be labelled "AO". Pin only an
	// isolated AO sign-in, not a source account imported under that label.
	mirrored := make(map[string]bool, len(source)+len(previous))
	legacyMatches := make(map[string]int)
	for _, credential := range source {
		if local := byID[credential.ID]; local.IntegrationID == credential.IntegrationID {
			mirrored[credential.ID] = true
		}
		if !credential.legacy {
			if old, ok := previous[v2LegacyID(credential.IntegrationID)]; ok && matchesV2Fingerprint(old.Source, credential.Value) {
				legacyMatches[credential.IntegrationID]++
			}
		}
	}
	for id, before := range previous {
		mirrored[id] = true
		mirrored[before.localID(id)] = true
	}
	next := maps.Clone(previous)
	// OpenCode resolves providers and their connection policies in the
	// project that owns the launch. Store selectors stay pinned to dataHome.
	projectCommand := func(args ...string) *exec.Cmd {
		cmd := v2AuthCommand(ctx, binary, dataHome, args...)
		if workDir != "" {
			cmd.Dir = workDir
		}
		for _, key := range []string{"OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_PROJECT_DISABLE", "OPENCODE_DISABLE_PROJECT_CONFIG"} {
			if value, ok := projectEnv[key]; ok {
				cmd.Env = append(cmd.Env, key+"="+value)
			}
		}
		return cmd
	}
	var syncErr error
	for _, credential := range source {
		if err := ctx.Err(); err != nil {
			syncErr = errors.Join(syncErr, err)
			break
		}
		if credential.ID == "" || credential.IntegrationID == "" {
			continue
		}
		before, known := previous[credential.ID]
		if credential.legacy && !known && state.LegacyLogouts[credential.IntegrationID] == v2ValueFingerprint(credential.Value) {
			continue
		}
		var migratedID string
		if !known && !credential.legacy && legacyMatches[credential.IntegrationID] == 1 {
			// The user's first native migration assigns a permanent ID to
			// what the snapshots tracked by integration. Transfer its local
			// association only for an unambiguous match to the old source.
			id := v2LegacyID(credential.IntegrationID)
			if old := previous[id]; matchesV2Fingerprint(old.Source, credential.Value) {
				before, migratedID = old, id
				if before.DestinationID == "" {
					before.DestinationID = before.localID(id)
					if _, ok := byID[before.DestinationID]; !ok {
						before.DestinationID = id
					}
				}
			}
		}
		if migratedID != "" {
			delete(next, migratedID)
			next[credential.ID] = before
		}
		localID := before.DestinationID
		if localID == "" {
			localID = credential.ID
		}
		if _, observed := state.KnownIDs[localID]; observed && byID[localID].ID == "" {
			// Native logout removes the row. Failed imports never enter KnownIDs.
			continue
		}
		target := v2CredentialTarget(credential, before, byID, time.Now())
		if target.ID == "" {
			continue
		}
		if _, exists := byID[target.ID]; !exists {
			payload, err := json.Marshal([]v2Credential{target})
			if err == nil {
				cmd := projectCommand("import")
				cmd.Stdin = bytes.NewReader(payload)
				err = cmd.Run()
			}
			if err != nil {
				// A disabled or unavailable integration must not prevent
				// unrelated accounts from syncing and saving their baselines.
				syncErr = errors.Join(syncErr, errors.Errorf("import OpenCode %s account: %w", credential.IntegrationID, err))
				continue
			}
			byID[target.ID] = target
		}
		sourceHash, localHash := v2ValueFingerprint(credential.Value), v2ValueFingerprint(target.Value)
		next[credential.ID] = v2SyncFingerprint{
			Source: sourceHash, Destination: localHash, DestinationID: target.ID,
			LocalRefresh: sourceHash != localHash && before.locallyChanged(target.Value),
		}
		knownIDs[target.ID] = true
		selected := active[credential.IntegrationID]
		managed, existed := knownIDs[selected.ID]
		pinned := selected.ID != "" && !managed && !mirrored[selected.ID] && (!existed || selected.Label == "AO")
		if credential.Active && !pinned && selected.ID != target.ID {
			if err := projectCommand("switch", credential.IntegrationID, target.ID).Run(); err != nil {
				syncErr = errors.Join(syncErr, errors.Errorf("select OpenCode %s account: %w", credential.IntegrationID, err))
				continue
			}
			active[credential.IntegrationID] = target
		}
	}
	if !maps.Equal(previous, next) || !maps.Equal(state.KnownIDs, knownIDs) {
		state.Accounts, state.KnownIDs = next, knownIDs
		syncErr = errors.Join(syncErr, writeV2SyncState(statePath, state))
	}
	return syncErr
}

func exportV2Source(ctx context.Context, binary, dataHome string) ([]v2Credential, error) {
	sourceHome, database := filepath.Dir(dataHome), os.Getenv("OPENCODE_DB")
	if override := os.Getenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME"); override != "" {
		if !filepath.IsAbs(override) {
			return nil, errors.New("OpenCode credential source home must be absolute")
		}
		sourceHome, database = override, V2DatabaseName
	}
	store := filepath.Join(sourceHome, "opencode")
	sourceDB := v2SourceDatabase(store, database)
	if sourceDB == "" { // OpenCode does not migrate legacy auth into :memory:.
		return nil, nil
	}
	info, err := os.Stat(sourceDB)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, errors.Errorf("inspect OpenCode credential source: %w", err)
	}
	authPath := filepath.Join(store, "auth.json")
	_, authErr := os.Stat(authPath)
	if authErr != nil && !errors.Is(authErr, os.ErrNotExist) {
		return nil, authErr
	}
	if info != nil {
		if !info.Mode().IsRegular() {
			return nil, errors.New("OpenCode credential source is not a regular database file")
		}
		if isolated, err := os.Stat(filepath.Join(dataHome, "opencode", V2DatabaseName)); err == nil && os.SameFile(info, isolated) {
			return nil, nil
		}
		credentials, format, err := readV2CredentialRows(ctx, sourceDB, authErr == nil)
		if err != nil || format == v2CurrentRows {
			return credentials, err
		}
		if format == v2LegacyFile {
			info = nil
		}
	}
	if info == nil && authErr != nil {
		return nil, nil
	}

	snapshotHome, err := os.MkdirTemp(dataHome, ".auth-source-")
	if err != nil {
		return nil, errors.Errorf("prepare OpenCode credential snapshot: %w", err)
	}
	defer func() { _ = os.RemoveAll(snapshotHome) }()
	snapshotStore := filepath.Join(snapshotHome, "opencode")
	if err := os.Mkdir(snapshotStore, 0o700); err != nil {
		return nil, errors.Errorf("prepare OpenCode credential snapshot: %w", err)
	}
	var sourceIDs map[string]bool
	if info != nil {
		snapshotDB := filepath.Join(snapshotStore, V2DatabaseName)
		if err := snapshotSQLiteDatabase(ctx, sourceDB, snapshotDB); err != nil {
			return nil, errors.Errorf("snapshot OpenCode credential source: %w", err)
		}
		sourceIDs, err = v2SnapshotCredentialIDs(ctx, snapshotDB)
		if err != nil {
			return nil, errors.Errorf("inspect OpenCode credential snapshot: %w", err)
		}
	}
	cmd := v2AuthCommand(ctx, binary, snapshotHome, "export")
	// Only a non-default credential source needs a private XDG root to read its legacy auth.json.
	if sourceHome != filepath.Dir(dataHome) {
		if err := copyV2AuthFile(ctx, authPath, filepath.Join(snapshotStore, "auth.json")); err != nil {
			return nil, errors.Errorf("snapshot OpenCode legacy credentials: %w", err)
		}
		cmd.Env = append(cmd.Env, "XDG_DATA_HOME="+snapshotHome)
	} else if filepath.Clean(os.Getenv("XDG_DATA_HOME")) == dataHome {
		// When AO itself inherited the private home, the source auth.json is still in its parent.
		cmd.Env = append(cmd.Env, "XDG_DATA_HOME="+sourceHome)
	}
	source, err := exportV2Credentials(cmd)
	if err != nil {
		return nil, errors.Errorf("export OpenCode credentials: %w", err)
	}
	// A pending auth.json migration invents a new ID on every snapshot.
	// Credentials absent before the snapshot's migrations ran get an identity
	// based on their legacy integration, which has only one credential.
	for index := range source {
		if _, exists := sourceIDs[source[index].ID]; !exists {
			source[index].legacy = true
			source[index].ID = v2LegacyID(source[index].IntegrationID)
		}
	}
	return source, nil
}

type v2SourceFormat int

const (
	v2CurrentRows v2SourceFormat = iota
	v2LegacyFile
	v2PendingMigration
)

func isolatedV2Credentials(ctx context.Context, binary, home string) ([]v2Credential, error) {
	path := filepath.Join(home, "opencode", V2DatabaseName)
	if _, err := os.Stat(path); err == nil {
		credentials, format, err := readV2CredentialRows(ctx, path, true)
		if err == nil && format == v2CurrentRows {
			return credentials, nil
		}
	}
	return exportV2Credentials(v2AuthCommand(ctx, binary, home, "export"))
}

func readV2CredentialRows(ctx context.Context, path string, hasLegacyFile bool) ([]v2Credential, v2SourceFormat, error) {
	db, err := sql.Open("sqlite", ReadOnlyDSN(path, 0))
	if err != nil {
		return nil, v2CurrentRows, err
	}
	defer func() { _ = db.Close() }()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, v2CurrentRows, err
	}
	defer func() { _ = tx.Rollback() }()
	var columns int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM pragma_table_info('credential')
		WHERE name IN ('id','integration_id','label','value','active','time_created')`).Scan(&columns); err != nil {
		return nil, v2CurrentRows, err
	}
	if columns == 0 {
		return nil, v2LegacyFile, nil
	}
	if columns != 6 {
		return nil, v2PendingMigration, nil
	}
	if hasLegacyFile {
		var migrated bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM migration WHERE id='20260805200742_import_legacy_credentials')`).Scan(&migrated); err != nil || !migrated {
			return nil, v2PendingMigration, nil
		}
	}
	// OpenCode uses the newest row as the selection when older rows have no active flag.
	rows, err := tx.QueryContext(ctx, `SELECT id, integration_id, label, value,
		row_number() OVER (PARTITION BY integration_id ORDER BY active DESC, time_created DESC, id DESC) = 1
		FROM credential WHERE integration_id IS NOT NULL AND integration_id != '' ORDER BY active, time_created, id`)
	if err != nil {
		return nil, v2CurrentRows, err
	}
	defer func() { _ = rows.Close() }()
	var result []v2Credential
	for rows.Next() {
		var c v2Credential
		var value []byte
		if err := rows.Scan(&c.ID, &c.IntegrationID, &c.Label, &value, &c.Active); err != nil {
			return nil, v2CurrentRows, err
		}
		var fields struct {
			Configuration json.RawMessage `json:"configuration"`
		}
		if json.Unmarshal(value, &fields) != nil || fields.Configuration != nil {
			return nil, v2PendingMigration, nil
		}
		c.Value = value
		result = append(result, c)
	}
	return result, v2CurrentRows, rows.Err()
}

func v2LegacyID(integration string) string {
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte("ao-opencode-v2-legacy\x00"+integration)).String()
}

func (before v2SyncFingerprint) localID(sourceID string) string {
	if before.DestinationID != "" {
		return before.DestinationID
	}
	// Both historical state formats predate DestinationID. The previous
	// source digest identifies a previously imported replacement even if it
	// has since refreshed locally or its original row has been removed.
	return v2ReplacementID(sourceID, before.Source)
}

func (before v2SyncFingerprint) locallyChanged(value json.RawMessage) bool {
	baseline := before.Destination
	if baseline == "" {
		baseline = before.Source
	}
	return before.LocalRefresh || (baseline != "" && !matchesV2Fingerprint(baseline, value))
}

func v2CredentialTarget(source v2Credential, before v2SyncFingerprint, byID map[string]v2Credential, now time.Time) v2Credential {
	fingerprint := v2ValueFingerprint(source.Value)
	local := byID[before.localID(source.ID)]
	if before.Source == "" {
		// An import can succeed before the process writes its first baseline.
		// Its deterministic ID still identifies it after an isolated refresh.
		local = byID[v2ReplacementID(source.ID, fingerprint)]
	}
	if local.IntegrationID != source.IntegrationID && (before.DestinationID == "" || before.DestinationID == source.ID) {
		local = byID[source.ID]
	}
	if source.legacy && local.ID == "" && before.Source == "" {
		// The one-time store copy and the private source snapshot migrate the
		// same auth.json independently, assigning different credential IDs.
		// Bind an exact match instead of importing a duplicate on first launch.
		var hasSelection bool
		for _, candidate := range byID {
			if candidate.IntegrationID == source.IntegrationID && candidate.Active {
				hasSelection = true
			}
			if candidate.IntegrationID == source.IntegrationID && candidate.Label == source.Label &&
				v2ValueFingerprint(candidate.Value) == fingerprint &&
				(local.ID == "" || candidate.Active || (!local.Active && candidate.ID < local.ID)) {
				local = candidate
			}
		}
		if local.ID == "" && hasSelection {
			return v2Credential{}
		}
	}
	if local.IntegrationID == source.IntegrationID {
		localHash := v2ValueFingerprint(local.Value)
		if localHash == fingerprint {
			return local
		}
		// A divergent first observation has no chronology, except when the
		// source has a usable OAuth access token and the local one expired.
		// Otherwise propagate a source rotation only if the associated local
		// credential has not changed since we last observed it.
		sourceOnly := before.Source != "" && !matchesV2Fingerprint(before.Source, source.Value) && !before.locallyChanged(local.Value)
		firstUsable := before.Source == "" && v2UsableOAuthOverExpired(source.Value, local.Value, now)
		if !sourceOnly && !firstUsable {
			return local
		}
	}
	// Import skips occupied IDs. Reuse a matching record, or choose the next
	// deterministic ID. A historical replacement can itself have rotated.
	for {
		existing, occupied := byID[source.ID]
		if !occupied {
			return source
		}
		if existing.IntegrationID == source.IntegrationID && v2ValueFingerprint(existing.Value) == fingerprint {
			return existing
		}
		source.ID = v2ReplacementID(source.ID, fingerprint)
	}
}

func v2UsableOAuthOverExpired(source, local json.RawMessage, now time.Time) bool {
	type token struct {
		Type, MethodID, Access string
		Expires                int64
		Metadata               struct{ AccountID string }
	}
	var s, l token
	return json.Unmarshal(source, &s) == nil && json.Unmarshal(local, &l) == nil &&
		s.Type == "oauth" && l.Type == "oauth" && s.MethodID != "" && s.MethodID == l.MethodID &&
		s.Metadata.AccountID == l.Metadata.AccountID && s.Access != "" &&
		s.Expires > now.Add(5*time.Minute).UnixMilli() && l.Expires > 0 && l.Expires <= now.UnixMilli()
}

func v2ValueFingerprint(value json.RawMessage) string {
	var compact bytes.Buffer
	if json.Compact(&compact, value) == nil {
		value = compact.Bytes()
	}
	sum := sha256.Sum256(value)
	return fmt.Sprintf("%x", sum)
}

func matchesV2Fingerprint(hash string, value json.RawMessage) bool {
	if hash == v2ValueFingerprint(value) {
		return true
	}
	// Earlier sync state hashed the indented value inside OpenCode's auth export array.
	var exported bytes.Buffer
	return json.Indent(&exported, value, "    ", "  ") == nil && hash == fmt.Sprintf("%x", sha256.Sum256(exported.Bytes()))
}

func v2ReplacementID(id, fingerprint string) string {
	digest, err := hex.DecodeString(fingerprint)
	if err != nil || len(digest) != sha256.Size {
		return ""
	}
	return uuid.NewSHA1(uuid.NameSpaceOID, append([]byte("ao-opencode-v2\x00"+id+"\x00"), digest...)).String()
}

func v2SnapshotCredentialIDs(ctx context.Context, path string) (map[string]bool, error) {
	db, err := sql.Open("sqlite", ReadOnlyDSN(path, 0))
	if err != nil {
		return nil, err
	}
	defer func() { _ = db.Close() }()
	var exists int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='credential'`).Scan(&exists); err != nil {
		return nil, err
	}
	ids := make(map[string]bool)
	if exists == 0 {
		return ids, nil
	}
	rows, err := db.QueryContext(ctx, `SELECT id FROM credential`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids[id] = true
	}
	return ids, rows.Err()
}

func readV2SyncState(ctx context.Context, path string) (v2AuthState, error) {
	empty := v2AuthState{Version: 1, Accounts: make(map[string]v2SyncFingerprint)}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return empty, err
	}
	state, err := decodeV2SyncState(data)
	if err != nil {
		var syntax *json.SyntaxError
		var shape *json.UnmarshalTypeError
		if errors.As(err, &syntax) || errors.As(err, &shape) {
			slog.WarnContext(ctx, "opencode-v2: rebuilding invalid credential sync state")
			return empty, nil
		}
	}
	return state, err
}

func decodeV2SyncState(data []byte) (v2AuthState, error) {
	var entries map[string]json.RawMessage
	state := v2AuthState{Version: 1, Accounts: make(map[string]v2SyncFingerprint)}
	if err := json.Unmarshal(data, &entries); err != nil {
		return state, err
	}
	var version int
	if v := entries["version"]; len(v) != 0 && json.Unmarshal(v, &version) == nil && version != 0 {
		if version != state.Version {
			return state, errors.Errorf("unsupported OpenCode credential sync state version %d", version)
		}
		err := json.Unmarshal(data, &state)
		if state.Accounts == nil {
			state.Accounts = make(map[string]v2SyncFingerprint)
		}
		return state, err
	}
	// The two unversioned formats keyed records directly by source ID.
	for id, entry := range entries {
		var fingerprint v2SyncFingerprint
		if len(entry) > 0 && entry[0] == '"' {
			// Earlier versions recorded only the source value. With no local
			// baseline, preserve the isolated credential on the next sync.
			if err := json.Unmarshal(entry, &fingerprint.Source); err != nil {
				return state, err
			}
		} else if err := json.Unmarshal(entry, &fingerprint); err != nil {
			return state, err
		}
		state.Accounts[id] = fingerprint
	}
	return state, nil
}

func writeV2SyncState(path string, state v2AuthState) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return hookutil.AtomicWriteFile(path, data, 0o600)
}

func exportV2Credentials(cmd *exec.Cmd) ([]v2Credential, error) {
	cmd.Env = append(cmd.Env, "OPENCODE_CONFIG_PROJECT_DISABLE=1")
	output, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	var credentials []v2Credential
	if err := json.Unmarshal(output, &credentials); err != nil {
		return nil, err
	}
	return credentials, nil
}

func v2AuthCommand(ctx context.Context, binary, home string, args ...string) *exec.Cmd {
	cmd := aoprocess.CommandContext(ctx, binary, append([]string{"auth"}, append(args, "--standalone")...)...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Env = append(agentlaunch.ProcessEnvForLaunchBinary(ctx, binary), V2StoreEnv(home)...)
	cmd.Env = append(cmd.Env, "OPENCODE_DATA_DIR=")
	cmd.WaitDelay = time.Second
	cmd.Dir = home
	cmd.Stderr = io.Discard
	return cmd
}

func copyV2AuthFile(ctx context.Context, source, destination string) error {
	info, err := os.Stat(source)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("OpenCode auth.json is not a regular file")
	}
	input, err := os.Open(source)
	if err != nil {
		return err
	}
	defer func() { _ = input.Close() }()
	output, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	copyErr := copyFileContext(ctx, output, input)
	return errors.Join(copyErr, output.Close())
}

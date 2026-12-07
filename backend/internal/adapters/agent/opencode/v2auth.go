package opencode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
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
}

const v2AuthStateFile = ".opencode-auth-sync.json"

type v2AuthState struct {
	Version  int                          `json:"version"`
	Accounts map[string]v2SyncFingerprint `json:"accounts"`
	// KnownIDs distinguishes stale rows present before sync (false) and
	// rows managed by sync (true) from new, isolated native sign-ins (absent).
	KnownIDs map[string]bool `json:"knownIDs"`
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

// PrepareV2NativeLogin remembers the existing rows if Settings is opened
// before the first sync. The CLI can then create and select a native account
// with any label; a later launch will recognize that it was added locally.
func PrepareV2NativeLogin(ctx context.Context, binary, home string) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	unlock, err := LockV2Credentials(ctx, home)
	if err != nil {
		return err
	}
	defer unlock()
	path := filepath.Join(home, v2AuthStateFile)
	state, err := readV2SyncState(ctx, path)
	if err != nil || state.KnownIDs != nil {
		return err
	}
	destination, err := exportV2Credentials(ctx, binary, home)
	if err != nil {
		return err
	}
	state.KnownIDs = v2InitialIDs(destination)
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
		return fmt.Errorf("read OpenCode credential sync state: %w", err)
	}
	destination, err := exportV2Credentials(ctx, binary, dataHome)
	if err != nil {
		return fmt.Errorf("inspect isolated OpenCode credentials: %w", err)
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
			if old, ok := previous[v2LegacyID(credential.IntegrationID)]; ok && old.Source == v2ValueFingerprint(credential.Value) {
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
		var migratedID string
		if !known && !credential.legacy && legacyMatches[credential.IntegrationID] == 1 {
			// The user's first native migration assigns a permanent ID to
			// what the snapshots tracked by integration. Transfer its local
			// association only for an unambiguous match to the old source.
			id := v2LegacyID(credential.IntegrationID)
			if old := previous[id]; old.Source == v2ValueFingerprint(credential.Value) {
				before, migratedID = old, id
				if before.DestinationID == "" {
					before.DestinationID = before.localID(id)
					if _, ok := byID[before.DestinationID]; !ok {
						before.DestinationID = id
					}
				}
			}
		}
		target := v2CredentialTarget(credential, before, byID, time.Now())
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
				syncErr = errors.Join(syncErr, fmt.Errorf("import OpenCode %s account: %w", credential.IntegrationID, err))
				continue
			}
			byID[target.ID] = target
		}
		if migratedID != "" {
			delete(next, migratedID)
		}
		next[credential.ID] = v2SyncFingerprint{
			Source: v2ValueFingerprint(credential.Value), Destination: v2ValueFingerprint(target.Value), DestinationID: target.ID,
		}
		knownIDs[target.ID] = true
		selected := active[credential.IntegrationID]
		managed, existed := knownIDs[selected.ID]
		pinned := selected.ID != "" && !managed && !mirrored[selected.ID] && (!existed || selected.Label == "AO")
		if credential.Active && !pinned && selected.ID != target.ID {
			if err := projectCommand("switch", credential.IntegrationID, target.ID).Run(); err != nil {
				syncErr = errors.Join(syncErr, fmt.Errorf("select OpenCode %s account: %w", credential.IntegrationID, err))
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
			return nil, fmt.Errorf("OpenCode credential source home must be absolute")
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
		return nil, fmt.Errorf("inspect OpenCode credential source: %w", err)
	}
	authPath := filepath.Join(store, "auth.json")
	if info == nil {
		if _, err := os.Stat(authPath); errors.Is(err, os.ErrNotExist) {
			return nil, nil
		} else if err != nil {
			return nil, err
		}
	} else if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("OpenCode credential source is not a regular database file")
	} else if isolated, err := os.Stat(filepath.Join(dataHome, "opencode", V2DatabaseName)); err == nil && os.SameFile(info, isolated) {
		// The configured source is already the isolated store.
		return nil, nil
	}

	if err := os.MkdirAll(dataHome, 0o700); err != nil {
		return nil, fmt.Errorf("prepare OpenCode credential snapshot: %w", err)
	}
	snapshotHome, err := os.MkdirTemp(dataHome, ".auth-source-")
	if err != nil {
		return nil, fmt.Errorf("prepare OpenCode credential snapshot: %w", err)
	}
	defer func() { _ = os.RemoveAll(snapshotHome) }()
	snapshotStore := filepath.Join(snapshotHome, "opencode")
	if err := os.Mkdir(snapshotStore, 0o700); err != nil {
		return nil, fmt.Errorf("prepare OpenCode credential snapshot: %w", err)
	}
	var sourceIDs map[string]bool
	if info != nil {
		snapshotDB := filepath.Join(snapshotStore, V2DatabaseName)
		if err := snapshotSQLiteDatabase(ctx, sourceDB, snapshotDB); err != nil {
			return nil, fmt.Errorf("snapshot OpenCode credential source: %w", err)
		}
		sourceIDs, err = v2SnapshotCredentialIDs(ctx, snapshotDB)
		if err != nil {
			return nil, fmt.Errorf("inspect OpenCode credential snapshot: %w", err)
		}
	}
	// Older stores may still hold credentials in auth.json. A migration on the
	// private snapshot can import those without changing the original file.
	if err := copyV2AuthFile(ctx, authPath, filepath.Join(snapshotStore, "auth.json")); err != nil {
		return nil, fmt.Errorf("snapshot OpenCode legacy credentials: %w", err)
	}

	source, err := exportV2Credentials(ctx, binary, snapshotHome)
	if err != nil {
		return nil, fmt.Errorf("export OpenCode credentials: %w", err)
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
		for _, candidate := range byID {
			if candidate.IntegrationID == source.IntegrationID && candidate.Label == source.Label &&
				bytes.Equal(candidate.Value, source.Value) &&
				(local.ID == "" || candidate.Active || (!local.Active && candidate.ID < local.ID)) {
				local = candidate
			}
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
		baseline := before.Destination
		if baseline == "" {
			baseline = before.Source
		}
		sourceOnly := before.Source != "" && before.Source != fingerprint && baseline == localHash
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
		if existing.IntegrationID == source.IntegrationID && bytes.Equal(existing.Value, source.Value) {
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
	sum := sha256.Sum256(value)
	return fmt.Sprintf("%x", sum)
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
			return state, fmt.Errorf("unsupported OpenCode credential sync state version %d", version)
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

func exportV2Credentials(ctx context.Context, binary, home string) ([]v2Credential, error) {
	cmd := v2AuthCommand(ctx, binary, home, "export")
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
	cmd.Env = append(os.Environ(), V2StoreEnv(home)...)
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
		return fmt.Errorf("OpenCode auth.json is not a regular file")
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

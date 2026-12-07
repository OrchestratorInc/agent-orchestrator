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
	"os"
	"path/filepath"

	"github.com/google/uuid"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

type v2Credential struct {
	ID            string          `json:"id"`
	IntegrationID string          `json:"integrationID"`
	Label         string          `json:"label"`
	Active        bool            `json:"active"`
	Value         json.RawMessage `json:"value"`
}

type v2SyncFingerprint struct {
	Source        string `json:"source"`
	Destination   string `json:"destination"`
	DestinationID string `json:"destinationID,omitempty"`
}

var v2AuthSyncLock = make(chan struct{}, 1)

// SyncV2Credentials copies source credentials and selections into OpenCode 2's
// isolated home. OpenCode's auth commands must never open the live source
// database: starting their standalone server can migrate it.
func SyncV2Credentials(ctx context.Context, binary, dataHome string) error {
	select {
	case v2AuthSyncLock <- struct{}{}:
		defer func() { <-v2AuthSyncLock }()
	case <-ctx.Done():
		return ctx.Err()
	}
	sourceHome := filepath.Dir(dataHome)
	if override := os.Getenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME"); override != "" {
		if !filepath.IsAbs(override) {
			return fmt.Errorf("OpenCode credential source home must be absolute")
		}
		sourceHome = override
	}
	sourceDB := filepath.Join(sourceHome, "opencode", "opencode.db")
	if _, err := os.Stat(sourceDB); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return fmt.Errorf("inspect OpenCode credential source: %w", err)
	}

	if err := os.MkdirAll(dataHome, 0o700); err != nil {
		return fmt.Errorf("prepare OpenCode credential snapshot: %w", err)
	}
	snapshotHome, err := os.MkdirTemp(dataHome, ".auth-source-")
	if err != nil {
		return fmt.Errorf("prepare OpenCode credential snapshot: %w", err)
	}
	defer func() { _ = os.RemoveAll(snapshotHome) }()
	snapshotStore := filepath.Join(snapshotHome, "opencode")
	if err := os.Mkdir(snapshotStore, 0o700); err != nil {
		return fmt.Errorf("prepare OpenCode credential snapshot: %w", err)
	}
	snapshotDB := filepath.Join(snapshotStore, "opencode.db")
	if err := snapshotSQLiteDatabase(ctx, sourceDB, snapshotDB); err != nil {
		return fmt.Errorf("snapshot OpenCode credential source: %w", err)
	}
	sourceIDs, err := v2SnapshotCredentialIDs(ctx, snapshotDB)
	if err != nil {
		return fmt.Errorf("inspect OpenCode credential snapshot: %w", err)
	}
	// Older stores may still hold credentials in auth.json. A migration on the
	// private snapshot can import those without changing the original file.
	if err := copyV2AuthFile(filepath.Join(sourceHome, "opencode", "auth.json"), filepath.Join(snapshotStore, "auth.json")); err != nil {
		return fmt.Errorf("snapshot OpenCode legacy credentials: %w", err)
	}

	source, err := exportV2Credentials(ctx, binary, snapshotHome)
	if err != nil {
		return fmt.Errorf("export OpenCode credentials: %w", err)
	}
	if len(source) == 0 {
		return nil
	}
	// A pending auth.json migration invents a new ID on every snapshot.
	// Credentials absent before the snapshot's migrations ran get an identity
	// based on their legacy integration, which has only one credential.
	for index := range source {
		if _, exists := sourceIDs[source[index].ID]; !exists {
			source[index].ID = uuid.NewSHA1(uuid.NameSpaceOID, []byte("ao-opencode-v2-legacy\x00"+source[index].IntegrationID)).String()
		}
	}
	statePath := filepath.Join(dataHome, ".opencode-auth-sync.json")
	previous, err := readV2SyncState(statePath)
	if err != nil {
		return fmt.Errorf("read OpenCode credential sync state: %w", err)
	}
	next := make(map[string]v2SyncFingerprint, len(previous)+len(source))
	for id, fingerprint := range previous {
		next[id] = fingerprint
	}
	destination, err := exportV2Credentials(ctx, binary, dataHome)
	if err != nil {
		return fmt.Errorf("inspect isolated OpenCode credentials: %w", err)
	}
	byID := make(map[string]v2Credential, len(destination))
	active := make(map[string]v2Credential)
	for _, credential := range destination {
		byID[credential.ID] = credential
		if credential.Active {
			active[credential.IntegrationID] = credential
		}
	}
	for _, credential := range source {
		if credential.ID == "" || credential.IntegrationID == "" {
			continue
		}
		target := credential
		fingerprint := v2ValueFingerprint(credential.Value)
		if existing, ok := byID[credential.ID]; ok && !bytes.Equal(existing.Value, credential.Value) {
			before := previous[credential.ID]
			local := existing
			associatedID := before.DestinationID
			if associatedID == "" && before.Destination != "" {
				// The earlier object-state format recorded the last source
				// fingerprint but not its deterministic replacement ID.
				associatedID = v2ReplacementID(credential.ID, before.Source)
			}
			if associated, ok := byID[associatedID]; ok && associated.IntegrationID == credential.IntegrationID {
				local = associated
			}
			if bytes.Equal(local.Value, credential.Value) {
				target = local
			} else {
				replacementID := v2ReplacementID(credential.ID, fingerprint)
				replacement, hasReplacement := byID[replacementID]
				localChanged := before.DestinationID != "" && before.Destination != "" &&
					before.Destination != v2ValueFingerprint(local.Value)
				if !localChanged && hasReplacement && replacement.IntegrationID == credential.IntegrationID &&
					(bytes.Equal(replacement.Value, credential.Value) ||
						(before.DestinationID == "" && before.Source == fingerprint)) {
					// A previous sync already imported this value. It may
					// have refreshed locally or need selecting again after
					// a source account switch.
					target = replacement
				} else if before.Source != "" && before.Source != fingerprint &&
					before.Destination != "" && before.Destination == v2ValueFingerprint(local.Value) {
					// Import skips existing IDs. Import a stable replacement
					// first; never remove a working credential on failure.
					target.ID = replacementID
				} else {
					// No baseline, unchanged source, or an independent local
					// refresh: keep the isolated credential.
					target = local
				}
			}
		}
		if _, ok := byID[target.ID]; !ok {
			payload, err := json.Marshal([]v2Credential{target})
			if err != nil {
				return fmt.Errorf("encode OpenCode credential import: %w", err)
			}
			if err := runV2Auth(ctx, binary, dataHome, payload, "import"); err != nil {
				return fmt.Errorf("import OpenCode credentials: %w", err)
			}
			byID[target.ID] = target
		}
		if !credential.Active {
			next[credential.ID] = v2SyncFingerprint{Source: fingerprint, Destination: v2ValueFingerprint(target.Value), DestinationID: target.ID}
			continue
		}
		// AO sign-in creates a credential labelled AO in the isolated home.
		// Keep importing newer source credentials, but never undo that
		// explicit selection with a stale source selection.
		if selected, ok := active[credential.IntegrationID]; ok && selected.Label == "AO" {
			next[credential.ID] = v2SyncFingerprint{Source: fingerprint, Destination: v2ValueFingerprint(target.Value), DestinationID: target.ID}
			continue
		}
		if selected, ok := active[credential.IntegrationID]; ok && selected.ID == target.ID {
			next[credential.ID] = v2SyncFingerprint{Source: fingerprint, Destination: v2ValueFingerprint(target.Value), DestinationID: target.ID}
			continue
		}
		if err := runV2Auth(ctx, binary, dataHome, nil, "switch", credential.IntegrationID, target.ID); err != nil {
			return fmt.Errorf("select OpenCode %s account: %w", credential.IntegrationID, err)
		}
		active[credential.IntegrationID] = target
		next[credential.ID] = v2SyncFingerprint{Source: fingerprint, Destination: v2ValueFingerprint(target.Value), DestinationID: target.ID}
	}
	return writeV2SyncState(statePath, next)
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

func readV2SyncState(path string) (map[string]v2SyncFingerprint, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return make(map[string]v2SyncFingerprint), nil
	}
	if err != nil {
		return nil, err
	}
	var entries map[string]json.RawMessage
	if err := json.Unmarshal(data, &entries); err != nil {
		return nil, err
	}
	state := make(map[string]v2SyncFingerprint, len(entries))
	for id, entry := range entries {
		var fingerprint v2SyncFingerprint
		if len(entry) > 0 && entry[0] == '"' {
			// Earlier versions recorded only the source value. With no local
			// baseline, preserve the isolated credential on the next sync.
			if err := json.Unmarshal(entry, &fingerprint.Source); err != nil {
				return nil, err
			}
		} else if err := json.Unmarshal(entry, &fingerprint); err != nil {
			return nil, err
		}
		state[id] = fingerprint
	}
	return state, nil
}

func writeV2SyncState(path string, state map[string]v2SyncFingerprint) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".auth-sync-")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(file.Name()) }()
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return err
	}
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func exportV2Credentials(ctx context.Context, binary, home string) ([]v2Credential, error) {
	cmd := aoprocess.CommandContext(ctx, binary, "auth", "export", "--standalone")
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Env = append(os.Environ(), "XDG_DATA_HOME="+home, "OPENCODE_DATA_DIR=")
	cmd.Stderr = io.Discard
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

func runV2Auth(ctx context.Context, binary, home string, input []byte, args ...string) error {
	cmd := aoprocess.CommandContext(ctx, binary, append([]string{"auth"}, append(args, "--standalone")...)...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Env = append(os.Environ(), "XDG_DATA_HOME="+home, "OPENCODE_DATA_DIR=")
	cmd.Stdin = bytes.NewReader(input)
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	return cmd.Run()
}

func copyV2AuthFile(source, destination string) error {
	input, err := os.Open(source)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = input.Close() }()
	output, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(output, input)
	return errors.Join(copyErr, output.Close())
}

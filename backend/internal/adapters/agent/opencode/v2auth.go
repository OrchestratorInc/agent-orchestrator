package opencode

import (
	"bytes"
	"context"
	"crypto/sha256"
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

// SyncV2Credentials copies source credentials and selections into OpenCode 2's
// isolated home. OpenCode's auth commands must never open the live source
// database: starting their standalone server can migrate it.
func SyncV2Credentials(ctx context.Context, binary, dataHome string) error {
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
	if err := snapshotSQLiteDatabase(ctx, sourceDB, filepath.Join(snapshotStore, "opencode.db")); err != nil {
		return fmt.Errorf("snapshot OpenCode credential source: %w", err)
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
		if existing, ok := byID[credential.ID]; ok && !bytes.Equal(existing.Value, credential.Value) {
			// Import skips existing IDs. Use a stable ID for the new value
			// instead of logging out the old credential: a failed import must
			// leave the currently selected account usable.
			digest := sha256.Sum256(credential.Value)
			target.ID = uuid.NewSHA1(uuid.NameSpaceOID, append([]byte("ao-opencode-v2\x00"+credential.ID+"\x00"), digest[:]...)).String()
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
			continue
		}
		// AO sign-in creates a credential labelled AO in the isolated home.
		// Keep importing newer source credentials, but never undo that
		// explicit selection with a stale source selection.
		if selected, ok := active[credential.IntegrationID]; ok && selected.Label == "AO" {
			continue
		}
		if selected, ok := active[credential.IntegrationID]; ok && selected.ID == target.ID {
			continue
		}
		if err := runV2Auth(ctx, binary, dataHome, nil, "switch", credential.IntegrationID, target.ID); err != nil {
			return fmt.Errorf("select OpenCode %s account: %w", credential.IntegrationID, err)
		}
		active[credential.IntegrationID] = target
	}
	return nil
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

package opencode

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// SyncV2Credentials copies newly connected integrations and their active
// account selection into OpenCode 2's isolated home. The initial data-home
// snapshot is intentionally one-time, but provider logins can change later.
// Use OpenCode's own auth commands instead of writing its private database.
func SyncV2Credentials(ctx context.Context, binary, dataHome string) error {
	sourceHome := filepath.Dir(dataHome)
	// A test desktop may isolate its entire XDG home while exporting credentials
	// from the user's normal OpenCode installation. Import and switch only in
	// the isolated destination.
	if override := os.Getenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME"); override != "" {
		if !filepath.IsAbs(override) {
			return fmt.Errorf("OpenCode credential source home must be absolute")
		}
		sourceHome = override
	}
	if _, err := os.Stat(filepath.Join(sourceHome, "opencode", "opencode.db")); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return fmt.Errorf("inspect OpenCode credential source: %w", err)
	}

	export := aoprocess.CommandContext(ctx, binary, "auth", "export", "--standalone")
	export.Env = append(os.Environ(), "XDG_DATA_HOME="+sourceHome, "OPENCODE_DATA_DIR=")
	export.Stderr = io.Discard // Auth commands may include secrets in diagnostics.
	credentials, err := export.Output()
	if err != nil {
		return fmt.Errorf("export OpenCode credentials: %w", err)
	}
	var accounts []struct {
		ID            string `json:"id"`
		IntegrationID string `json:"integrationID"`
		Active        bool   `json:"active"`
	}
	if err := json.Unmarshal(credentials, &accounts); err != nil {
		return fmt.Errorf("decode OpenCode credential selections: %w", err)
	}
	if len(accounts) == 0 {
		return nil
	}

	importCmd := aoprocess.CommandContext(ctx, binary, "auth", "import", "--standalone")
	importCmd.Env = append(os.Environ(), "XDG_DATA_HOME="+dataHome, "OPENCODE_DATA_DIR=")
	importCmd.Stdin = bytes.NewReader(credentials)
	importCmd.Stdout = io.Discard
	importCmd.Stderr = io.Discard
	if err := importCmd.Run(); err != nil {
		return fmt.Errorf("import OpenCode credentials: %w", err)
	}
	for _, account := range accounts {
		if !account.Active || account.ID == "" || account.IntegrationID == "" {
			continue
		}
		switchCmd := aoprocess.CommandContext(ctx, binary, "auth", "switch", account.IntegrationID, account.ID, "--standalone")
		switchCmd.Env = append(os.Environ(), "XDG_DATA_HOME="+dataHome, "OPENCODE_DATA_DIR=")
		switchCmd.Stdout = io.Discard
		switchCmd.Stderr = io.Discard
		if err := switchCmd.Run(); err != nil {
			return fmt.Errorf("select OpenCode %s account: %w", account.IntegrationID, err)
		}
	}
	return nil
}

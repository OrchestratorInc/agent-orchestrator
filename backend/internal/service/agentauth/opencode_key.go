package agentauth

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/providerkeys"
)

// saveOpenCodeAPIKey writes OpenCode 1's native auth.json format. OpenCode 2
// owns a separate SQLite credential store that only its own
// `auth import --standalone` writes (see saveOpenCodeV2ProviderKey).
func saveOpenCodeAPIKey(ctx context.Context, method, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	provider := strings.TrimSuffix(method, "_key") // method was checked by loginArgs
	root := strings.TrimSpace(os.Getenv("OPENCODE_DATA_DIR"))
	if root == "" {
		if dataHome := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); dataHome != "" {
			root = filepath.Join(dataHome, "opencode")
		} else {
			home, err := os.UserHomeDir()
			if err != nil {
				return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "OpenCode's credential home is unavailable.")
			}
			root = filepath.Join(home, ".local", "share", "opencode")
		}
	}
	return saveModelsDevAuth(ctx, root, "OpenCode", provider, key)
}

// saveModelsDevAuth writes {"type":"api","key"} under provider in root's
// auth.json, the format OpenCode and its forks (Kilo Code, MiMo Code) share.
func saveModelsDevAuth(ctx context.Context, root, harness, provider, key string) error {
	if !filepath.IsAbs(root) {
		return apierr.Invalid("AGENT_AUTH_STORE_UNSAFE", harness+"'s credential home must be absolute.", nil)
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", harness+"'s credential home could not be prepared.")
	}
	path := filepath.Join(root, "auth.json")
	entries := make(map[string]json.RawMessage)
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() || info.Size() > 1024*1024 {
			return apierr.Invalid("AGENT_AUTH_STORE_UNSAFE", harness+"'s credential file is not a safe regular file.", nil)
		}
		file, err := os.Open(path)
		if err != nil {
			return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", harness+"'s credential file could not be read.")
		}
		opened, err := file.Stat()
		if err != nil || !os.SameFile(info, opened) {
			_ = file.Close()
			return apierr.Invalid("AGENT_AUTH_STORE_UNSAFE", harness+"'s credential file changed while opening it.", nil)
		}
		data, readErr := io.ReadAll(io.LimitReader(file, 1024*1024+1))
		_ = file.Close()
		if readErr != nil || len(data) > 1024*1024 || json.Unmarshal(data, &entries) != nil || entries == nil {
			return apierr.Invalid("AGENT_AUTH_STORE_INVALID", harness+"'s credential file is invalid; use its native login to repair it.", nil)
		}
	} else if !os.IsNotExist(err) {
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", harness+"'s credential file could not be inspected.")
	}
	value, _ := json.Marshal(struct {
		Type string `json:"type"`
		Key  string `json:"key"`
	}{Type: "api", Key: key})
	entries[provider] = value
	data, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return apierr.Internal("AGENT_AUTH_STORE_UNAVAILABLE", harness+"'s credential could not be encoded.")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(root, ".ao-auth-*")
	if err != nil {
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", harness+"'s credential file could not be prepared.")
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", harness+"'s credential file could not be secured.")
	}
	_, writeErr := tmp.Write(append(data, '\n'))
	if writeErr == nil {
		writeErr = tmp.Sync()
	}
	closeErr := tmp.Close()
	if writeErr != nil || closeErr != nil {
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", harness+"'s credential file could not be written.")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", harness+"'s credential file could not be replaced.")
	}
	return nil
}

// openCodeV2Credential is the one-entry credential list `opencode auth import
// --standalone` reads on stdin into OpenCode 2's own store, and its new ID.
func openCodeV2Credential(provider, key string) (payload []byte, id string) {
	type value struct {
		Type string `json:"type"`
		Key  string `json:"key"`
	}
	id = uuid.NewString()
	credential, _ := json.Marshal([]struct {
		ID            string `json:"id"`
		IntegrationID string `json:"integrationID"`
		Label         string `json:"label"`
		Active        bool   `json:"active"`
		Value         value  `json:"value"`
	}{{ID: id, IntegrationID: provider, Label: "AO", Active: true, Value: value{Type: "key", Key: key}}})
	return append(credential, '\n'), id
}

// saveOpenCodeV2ProviderKey saves a provider's key through OpenCode 2's own
// CLI, in the isolated data home its sessions run with. `auth import` keeps a
// provider's existing credential selected, so the new one is then selected
// with `auth switch`; if that fails, the earlier credential stays in use and
// the save reports failure.
func saveOpenCodeV2ProviderKey(ctx context.Context, harness catalogHarness, providerID, key string) error {
	if harness.binary == "" || harness.command == nil {
		return apierr.Unavailable("AGENT_AUTH_UNAVAILABLE", "opencode was not found on PATH.")
	}
	dataHome, err := opencodev2.DataHome(ctx)
	if err != nil {
		return apierr.Unavailable("AGENT_AUTH_DATA_HOME_UNAVAILABLE", "OpenCode 2's credential home is unavailable.")
	}
	unlock, err := opencode.LockV2Credentials(ctx, dataHome)
	if err != nil {
		return err
	}
	defer unlock()
	payload, id := openCodeV2Credential(providerID, key)
	if reason, err := runOpenCodeV2Auth(ctx, harness, dataHome, key, payload, "import", "--standalone"); err != nil {
		return apierr.Unavailable("AGENT_AUTH_IMPORT_FAILED", withReason("OpenCode 2 could not save the key.", reason))
	}
	if reason, err := runOpenCodeV2Auth(ctx, harness, dataHome, key, nil, "switch", providerID, id, "--standalone"); err != nil {
		return apierr.Unavailable("AGENT_AUTH_IMPORT_FAILED", withReason("OpenCode 2 saved the key but could not switch to it.", reason))
	}
	return nil
}

// runOpenCodeV2Auth runs one `opencode auth` command and, when it fails,
// returns the first line it printed with key redacted.
func runOpenCodeV2Auth(ctx context.Context, harness catalogHarness, dataHome, key string, stdin []byte, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := harness.command(ctx, harness.binary, append([]string{"auth"}, args...)...)
	process.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = 3 * time.Second
	cmd.Dir = harness.workDir
	// AO's copy of a key that would override this one stays out of the CLI.
	overrides := providerkeys.WithheldForSignIn("opencode-v2")
	opencodev2.SetDataHome(overrides, dataHome)
	cmd.Env = providerkeys.EnvList(append(os.Environ(), "NO_COLOR=1", "TERM=dumb"), overrides)
	cmd.Stdin = bytes.NewReader(stdin)
	var output bytes.Buffer
	cmd.Stdout = io.Discard
	cmd.Stderr = &limitedWriter{buf: &output, limit: 2048}
	if err := cmd.Run(); err != nil {
		reason := strings.TrimSpace(strings.ReplaceAll(output.String(), key, "[redacted]"))
		reason, _, _ = strings.Cut(reason, "\n")
		return reason, err
	}
	return "", nil
}

func withReason(message, reason string) string {
	if reason == "" {
		return message
	}
	return message + " " + reason
}

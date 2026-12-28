package modelcatalog

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/copilot"
)

// copilotAuthFingerprint names the login Copilot's ACP model list belongs to:
// which token and provider variables are set, the GitHub CLI account Copilot can
// fall back to, and the accounts recorded in config.json. Copilot rewrites the
// rest of that file as it runs, so only the account entries count. The
// variables' values never enter the digest.
func copilotAuthFingerprint(ctx context.Context, env map[string]string) string {
	hash := sha256.New()
	for _, name := range []string{"COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_PROVIDER_BASE_URL"} {
		if envValue(env, name) != "" {
			_, _ = hash.Write([]byte(name + ";"))
		}
	}
	_, _ = hash.Write([]byte("gh=" + copilot.GitHubCLIUser(ctx) + ";"))
	_, _ = hash.Write(copilotLoginIdentity(env))
	return hex.EncodeToString(hash.Sum(nil)[:8])
}

func copilotLoginIdentity(env map[string]string) []byte {
	root := envValue(env, "COPILOT_HOME")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return nil
		}
		root = filepath.Join(home, ".copilot")
	}
	data, err := os.ReadFile(filepath.Join(root, "config.json")) //nolint:gosec // user-selected Copilot config path
	if err != nil {
		return nil
	}
	var login struct {
		LoggedInUsers    any `json:"loggedInUsers"`
		LastLoggedInUser any `json:"lastLoggedInUser"`
	}
	if json.Unmarshal(stripJSONC(data), &login) != nil {
		return nil
	}
	encoded, err := json.Marshal(login)
	if err != nil {
		return nil
	}
	return encoded
}

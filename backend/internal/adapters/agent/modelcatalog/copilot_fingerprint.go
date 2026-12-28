package modelcatalog

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
)

// copilotAuthFingerprint names the login Copilot's ACP model list belongs to:
// the token variables Copilot reads first, a custom provider, and the accounts
// recorded in config.json. Copilot rewrites the rest of that file as it runs,
// so only the account entries count. Only a digest is returned.
func copilotAuthFingerprint(env map[string]string) string {
	hash := sha256.New()
	for _, name := range []string{"COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_PROVIDER_BASE_URL"} {
		digest := sha256.Sum256([]byte(envValue(env, name)))
		_, _ = hash.Write(digest[:])
	}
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

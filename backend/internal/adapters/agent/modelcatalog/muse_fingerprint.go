package modelcatalog

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// museAuthFingerprint names the login Muse's ACP model list belongs to. The
// list is account-scoped, so signing in to another account, switching between
// OAuth and an API key, or changing META_API_KEY must invalidate the cached
// catalog. Token and expiry fields are left out so a routine token refresh
// does not force rediscovery. Only a digest is returned, never a credential.
func museAuthFingerprint(env map[string]string) string {
	hash := sha256.New()
	path := museAuthPath(env)
	_, _ = hash.Write([]byte(path))
	_, _ = hash.Write([]byte{0})
	if login := museLoginIdentity(path); login != nil {
		_, _ = hash.Write(login)
	}
	_, _ = hash.Write([]byte{0})
	// The key itself names the account, so two keys must not share a catalog.
	// It only enters the hash, like Codex's endpoint key.
	if key := envValue(env, "META_API_KEY"); key != "" {
		keyDigest := sha256.Sum256([]byte(key))
		_, _ = hash.Write(keyDigest[:])
	}
	return hex.EncodeToString(hash.Sum(nil)[:8])
}

// museAuthPath mirrors the official launcher: MUSE_AUTH_PATH wins, then the
// XDG config root, then ~/.config/muse/auth.json.
func museAuthPath(env map[string]string) string {
	if path := envValue(env, "MUSE_AUTH_PATH"); path != "" {
		return path
	}
	if root := envValue(env, "XDG_CONFIG_HOME"); root != "" {
		return filepath.Join(root, "muse", "auth.json")
	}
	home := envValue(env, "HOME")
	if home == "" {
		var err error
		if home, err = os.UserHomeDir(); err != nil || home == "" {
			return ""
		}
	}
	return filepath.Join(home, ".config", "muse", "auth.json")
}

// museLoginIdentity returns the Meta provider entry of auth.json, without its
// token and expiry fields, as canonical JSON. A missing or unreadable file
// yields nil, which still fingerprints as "no stored login".
func museLoginIdentity(path string) []byte {
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path) //nolint:gosec // user-selected Muse config path
	if err != nil {
		return nil
	}
	var auth struct {
		Providers struct {
			Meta map[string]any `json:"meta"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(data, &auth); err != nil || len(auth.Providers.Meta) == 0 {
		return nil
	}
	login := make(map[string]any, len(auth.Providers.Meta))
	for key, value := range auth.Providers.Meta {
		lower := strings.ToLower(key)
		if strings.Contains(lower, "token") || strings.Contains(lower, "expir") {
			continue
		}
		login[key] = value
	}
	// encoding/json sorts map keys, so equal logins encode identically.
	encoded, err := json.Marshal(login)
	if err != nil {
		return nil
	}
	return encoded
}

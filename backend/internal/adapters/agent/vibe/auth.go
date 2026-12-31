package vibe

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// AuthStatus returns the plugin's local authentication status.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	_, err := p.ResolveBinary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if status, ok, err := vibeLocalAuthStatus(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	} else if ok {
		return status, nil
	}
	return ports.AgentAuthStatusUnknown, nil
}

const (
	// This names the default env var Vibe reads; it is not a credential value.
	vibeDefaultAPIKeyEnvVar = "MISTRAL_API_KEY" //nolint:gosec // env var name, not a credential value

	vibeKeyringService     = "ai.mistral.vibe"
	vibeOIDCKeyringService = "ai.mistral.vibe.oidc"
	vibeOIDCKeyringEntry   = "cli-oidc:v1:tokens"
	vibeOIDCSealedEntry    = "cli-oidc:v1:sealed-tokens"
	vibeKeyringTimeout     = 3 * time.Second

	secretServiceDefaultCollection = "/org/freedesktop/secrets/aliases/default"
)

var (
	vibeGOOS         = runtime.GOOS
	vibeKeyringFound = secretServiceItemExists
)

func vibeLocalAuthStatus(ctx context.Context) (ports.AgentAuthStatus, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	if home == "" {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	vibeHome := os.Getenv("VIBE_HOME")
	if strings.TrimSpace(vibeHome) == "" {
		vibeHome = filepath.Join(home, ".vibe")
	}

	// AuthStatus is a catalog-level probe and has no session workspace. Do not
	// inspect a project .vibe/config.toml from the daemon's current directory:
	// it could belong to an unrelated checkout and report its credentials for
	// every session. The global Vibe config remains valid evidence here.
	envVars, err := vibeAPIKeyEnvVars(filepath.Join(vibeHome, "config.toml"))
	if err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	// Vibe's own ~/.vibe/.env decides first; the same variables in the
	// process environment are the fallback.
	envFile := filepath.Join(vibeHome, ".env")
	fileStatus, fileOK := ports.AgentAuthStatusUnknown, false
	var fileErr error
	for _, envVar := range envVars {
		status, ok, err := vibeEnvFileAuthStatus(envFile, envVar)
		if err != nil {
			fileErr = err
			break
		}
		if ok {
			if status == ports.AgentAuthStatusAuthorized {
				ports.RecordAuthEvidence(ctx, authprobe.FileSource(envFile).WithMethod(domain.AgentAccountMethodAPIKey))
				return status, true, nil
			}
			fileStatus, fileOK = status, true
			break
		}
	}
	if authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, envVars...) != "" {
		return ports.AgentAuthStatusAuthorized, true, nil
	}
	if fileErr != nil || fileOK {
		return fileStatus, fileOK, fileErr
	}
	if method, ok := vibeKeyringCredentialMethod(ctx, envVars, envFile); ok {
		ports.RecordAuthEvidence(ctx, domain.AgentAccountIdentity{SourceKind: domain.AgentCredentialSourceKeychain, Method: method})
		return ports.AgentAuthStatusAuthorized, true, nil
	}
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	return ports.AgentAuthStatusUnknown, false, nil
}

// Probes the Secret Service by attributes only: never reads a secret or unlocks.
func vibeKeyringCredentialMethod(ctx context.Context, envVars []string, envFile string) (domain.AgentAccountMethod, bool) {
	if vibeGOOS == "windows" {
		if vibeOIDCKeyringSelected(envFile) && vibeSealedSessionSaved(filepath.Dir(envFile)) {
			return domain.AgentAccountMethodAccount, true
		}
		return "", false
	}
	if vibeGOOS != "linux" {
		return "", false
	}
	ctx, cancel := context.WithTimeout(ctx, vibeKeyringTimeout)
	defer cancel()
	// Vibe's keyring library reads one collection, never the others.
	collection := vibeSetting(envFile, "KEYRING_PROPERTY_PREFERRED_COLLECTION")
	if collection == "" {
		collection = secretServiceDefaultCollection
	}
	for _, envVar := range envVars {
		if ctx.Err() != nil {
			return "", false
		}
		if vibeKeyringFound(ctx, collection, vibeKeyringService, envVar) {
			return domain.AgentAccountMethodAPIKey, true
		}
	}
	if vibeOIDCKeyringSelected(envFile) && ctx.Err() == nil && vibeKeyringFound(ctx, collection, vibeOIDCKeyringService, vibeOIDCKeyringEntry) {
		return domain.AgentAccountMethodAccount, true
	}
	return "", false
}

func vibeOIDCKeyringSelected(envFile string) bool {
	if strings.EqualFold(vibeSetting(envFile, "VIBE_AUTH_MECHANISM"), "api_key") || vibeSavedAuthMechanism(filepath.Dir(envFile)) == "api_key" {
		return false
	}
	switch strings.ToLower(vibeSetting(envFile, "VIBE_TOKEN_STORE")) {
	case "", "keyring":
		return true
	}
	return false
}

// Windows Vibe seals its browser sign-in into this file and keeps only the key
// in Credential Manager; sign-out deletes the entry.
func vibeSealedSessionSaved(vibeHome string) bool {
	data, err := os.ReadFile(filepath.Join(vibeHome, "oidc_tokens.sealed.json"))
	if err != nil {
		return false
	}
	var saved struct {
		Entries map[string]string `json:"entries"`
	}
	return json.Unmarshal(data, &saved) == nil && strings.TrimSpace(saved.Entries[vibeOIDCSealedEntry]) != ""
}

// vibeSavedAuthMechanism returns the sign-in choice Vibe saved at setup. Like
// Vibe, it treats an unreadable or malformed file as no choice.
func vibeSavedAuthMechanism(vibeHome string) string {
	data, err := os.ReadFile(filepath.Join(vibeHome, "auth_mechanism.json"))
	if err != nil {
		return ""
	}
	var saved struct {
		Mechanism string `json:"mechanism"`
	}
	if json.Unmarshal(data, &saved) != nil {
		return ""
	}
	return saved.Mechanism
}

// vibeSetting reads name as Vibe does: the process value, then VIBE_HOME/.env.
func vibeSetting(envFile, name string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	data, err := os.ReadFile(envFile)
	if err != nil {
		return ""
	}
	setting := ""
	for _, line := range strings.Split(string(data), "\n") {
		key, value, ok := strings.Cut(line, "=")
		fields := strings.Fields(key)
		if len(fields) == 2 && fields[0] == "export" {
			fields = fields[1:]
		}
		if ok && len(fields) == 1 && fields[0] == name {
			setting = dotenvValue(value)
		}
	}
	return setting
}

func dotenvValue(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw != "" && (raw[0] == '"' || raw[0] == '\'') {
		if end := strings.IndexByte(raw[1:], raw[0]); end >= 0 {
			return strings.TrimSpace(raw[1 : 1+end])
		}
	}
	if i := strings.Index(raw, " #"); i >= 0 {
		raw = raw[:i]
	}
	if i := strings.Index(raw, "\t#"); i >= 0 {
		raw = raw[:i]
	}
	return strings.TrimSpace(raw)
}

func secretServiceItemExists(ctx context.Context, collection, service, username string) bool {
	cmd := aoprocess.CommandContext(ctx, "busctl", "--user", "--", "call", "org.freedesktop.secrets", collection, "org.freedesktop.Secret.Collection", "SearchItems", "a{ss}", "2", "service", service, "username", username) //nolint:gosec // no shell; values are constants, config env var names and Vibe's own collection setting.
	out, err := cmd.Output()
	return err == nil && searchItemsReplyHasItems(string(out))
}

func searchItemsReplyHasItems(out string) bool {
	fields := strings.Fields(out)
	return len(fields) >= 2 && fields[0] == "ao" && fields[1] != "0"
}

func vibeAPIKeyEnvVars(configPath string) ([]string, error) {
	vars := []string{vibeDefaultAPIKeyEnvVar, "VIBE_CODE_API_KEY"}
	data, err := os.ReadFile(configPath)
	if os.IsNotExist(err) {
		return vars, nil
	}
	if err != nil {
		return nil, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || strings.TrimSpace(key) != "api_key_env_var" {
			continue
		}
		envVar := strings.Trim(strings.TrimSpace(value), `"',`)
		if envVar != "" && !strings.EqualFold(envVar, "null") && !containsString(vars, envVar) {
			vars = append(vars, envVar)
		}
	}
	return vars, nil
}

func vibeEnvFileAuthStatus(path, envVar string) (ports.AgentAuthStatus, bool, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok || strings.TrimSpace(key) != envVar {
			continue
		}
		if strings.Trim(strings.TrimSpace(value), `"'`) != "" {
			return ports.AgentAuthStatusAuthorized, true, nil
		}
		return ports.AgentAuthStatusUnknown, false, nil
	}
	return ports.AgentAuthStatusUnknown, false, nil
}

func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

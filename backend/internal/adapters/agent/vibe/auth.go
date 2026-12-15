package vibe

import (
	"context"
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
	vibeKeyringTimeout     = 3 * time.Second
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

// vibeKeyringCredentialMethod reports whether Vibe's OS keyring holds an API
// key or its browser sign-in tokens, and which. Only the Linux Secret Service
// is probed, by attributes through SearchItems, which never reads a secret or
// unlocks a collection, so passive readiness cannot raise an unlock prompt.
// All lookups share one timeout and stop once ctx is done.
func vibeKeyringCredentialMethod(ctx context.Context, envVars []string, envFile string) (domain.AgentAccountMethod, bool) {
	if vibeGOOS != "linux" {
		return "", false
	}
	ctx, cancel := context.WithTimeout(ctx, vibeKeyringTimeout)
	defer cancel()
	for _, envVar := range envVars {
		if ctx.Err() != nil {
			return "", false
		}
		if vibeKeyringFound(ctx, vibeKeyringService, envVar) {
			return domain.AgentAccountMethodAPIKey, true
		}
	}
	switch strings.ToLower(vibeTokenStore(envFile)) {
	case "", "keyring":
		if ctx.Err() == nil && vibeKeyringFound(ctx, vibeOIDCKeyringService, vibeOIDCKeyringEntry) {
			return domain.AgentAccountMethodAccount, true
		}
	}
	return "", false
}

// vibeTokenStore returns VIBE_TOKEN_STORE the way Vibe resolves it: a nonempty
// process value wins, otherwise the one in VIBE_HOME/.env.
func vibeTokenStore(envFile string) string {
	if value := strings.TrimSpace(os.Getenv("VIBE_TOKEN_STORE")); value != "" {
		return value
	}
	data, err := os.ReadFile(envFile)
	if err != nil {
		return ""
	}
	store := ""
	for _, line := range strings.Split(string(data), "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
		if ok && strings.TrimSpace(key) == "VIBE_TOKEN_STORE" {
			store = dotenvValue(value)
		}
	}
	return store
}

func dotenvValue(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw != "" && (raw[0] == '"' || raw[0] == '\'') {
		if end := strings.IndexByte(raw[1:], raw[0]); end >= 0 {
			return raw[1 : 1+end]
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

func secretServiceItemExists(ctx context.Context, service, username string) bool {
	cmd := aoprocess.CommandContext(ctx, "busctl", "--user", "call", "org.freedesktop.secrets", "/org/freedesktop/secrets", "org.freedesktop.Secret.Service", "SearchItems", "a{ss}", "2", "service", service, "username", username) //nolint:gosec // fixed argv; values are package constants or config env var names.
	out, err := cmd.Output()
	return err == nil && searchItemsReplyHasItems(string(out))
}

// searchItemsReplyHasItems parses busctl's `aoao <n> <paths...> <m> <paths...>`
// reply: unlocked matches first, then locked ones.
func searchItemsReplyHasItems(out string) bool {
	fields := strings.Fields(out)
	if len(fields) < 3 || fields[0] != "aoao" {
		return false
	}
	if fields[1] != "0" {
		return true
	}
	return fields[2] != "0"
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

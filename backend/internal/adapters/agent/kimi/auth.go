package kimi

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/pelletier/go-toml/v2"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// AuthStatus returns the plugin's local authentication status.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	_, err := p.ResolveBinary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if status, ok, err := kimiLocalAuthStatus(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	} else if ok {
		return status, nil
	}
	return ports.AgentAuthStatusUnknown, nil
}

var kimiAPIKeyEnvVars = []string{
	"KIMI_API_KEY",
	"OPENAI_API_KEY",
	// Legacy Kimi Code distributions also accepted these names.
	"KIMI_CODE_API_KEY",
	"MOONSHOT_API_KEY",
}

// kimiLocalAuthStatus checks Kimi's own config and stored logins first; a key
// in the environment is the fallback when they hold no usable credential.
func kimiLocalAuthStatus(ctx context.Context) (ports.AgentAuthStatus, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	status, found, err := kimiStoredAuthStatus(ctx)
	if err == nil && found && status.HasCredential() {
		return status, true, nil
	}
	if authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, kimiAPIKeyEnvVars...) != "" {
		return ports.AgentAuthStatusAuthorized, true, nil
	}
	return status, found, err
}

// kimiSavedKeyModel is the model a saved key runs, since Kimi has no default
// model until a provider is configured.
const kimiSavedKeyModel = "kimi-k3"

// EnvModelAlias is the name Kimi gives a model set through KIMI_MODEL_*. A
// session keeps it, although it exists only while those variables are set.
const EnvModelAlias = "__kimi_env_model__"

// DefaultModel is the default model in the config of a Kimi home, or "".
func DefaultModel(home string) string {
	var config struct {
		DefaultModel string `toml:"default_model"`
	}
	data, err := os.ReadFile(filepath.Join(home, "config.toml")) //nolint:gosec // AO's own Kimi home.
	if err != nil || toml.Unmarshal(data, &config) != nil {
		return ""
	}
	return config.DefaultModel
}

// useSavedKimiAPIKey hands a launch's Kimi or Moonshot key to Kimi Code, which
// reads only KIMI_MODEL_* without a configured provider. Kimi's own sign-in or
// provider, and a model the user set through the environment, stay in charge.
func useSavedKimiAPIKey(env map[string]string) {
	for _, name := range []string{"KIMI_MODEL_NAME", "KIMI_MODEL_API_KEY"} {
		value, launched := env[name]
		if !launched {
			value = os.Getenv(name)
		}
		if strings.TrimSpace(value) != "" {
			return
		}
	}
	key := savedKimiAPIKey(env)
	if key == "" || kimiLaunchHasProvider(env[kimiCodeHomeEnv]) {
		return
	}
	env["KIMI_MODEL_API_KEY"] = key
	env["KIMI_MODEL_NAME"] = kimiSavedKeyModel
}

// dropSavedKimiAPIKey undoes useSavedKimiAPIKey for an imported conversation,
// which runs its own provider. The session manager selects the imported home
// only after the first augmentation, so the key may already be in env. Empty
// values, not missing ones, keep the app's own from coming back.
func dropSavedKimiAPIKey(env map[string]string) {
	if key := savedKimiAPIKey(env); key != "" && env["KIMI_MODEL_API_KEY"] == key && env["KIMI_MODEL_NAME"] == kimiSavedKeyModel {
		env["KIMI_MODEL_API_KEY"], env["KIMI_MODEL_NAME"] = "", ""
	}
}

// savedKimiAPIKey skips a Moonshot key that comes with its own address: Kimi
// does not read that address and would send the key to Moonshot.
func savedKimiAPIKey(env map[string]string) string {
	if key := strings.TrimSpace(env["KIMI_API_KEY"]); key != "" {
		return key
	}
	if strings.TrimSpace(env["MOONSHOT_BASE_URL"]) != "" {
		return ""
	}
	return strings.TrimSpace(env["MOONSHOT_API_KEY"])
}

// kimiLaunchHasProvider reports whether a launch from AO's Kimi home has a
// provider of the user's: one already configured there, or the config the launch
// hooks are about to copy in. A signed-out OAuth provider does not count. A
// config that cannot be read does, so a saved key never overrides it.
func kimiLaunchHasProvider(home string) bool {
	path := filepath.Join(home, "config.toml")
	data, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return true
	}
	seeded, seeds, err := kimiSeedConfig(path, data)
	if err != nil {
		return true
	}
	if seeds {
		data = seeded
	}
	var config kimiAuthConfig
	if toml.Unmarshal(data, &config) != nil {
		return true
	}
	homes := []string{home}
	if source, ok := kimiCodeHome(); ok {
		homes = append(homes, source)
	}
	for _, provider := range config.Providers {
		if provider.OAuth == nil || strings.TrimSpace(provider.APIKey) != "" {
			return true
		}
		for _, dir := range homes {
			if _, found, err := kimiCredentialsAuthStatus(kimiOAuthCredentialPath(dir, provider.OAuth.Key)); err != nil || found {
				return true
			}
		}
	}
	return false
}

func kimiStoredAuthStatus(ctx context.Context) (ports.AgentAuthStatus, bool, error) {
	homes, ok := kimiAuthHomes()
	if !ok {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	for _, home := range homes {
		for _, configName := range []string{"config.toml", "config.json"} {
			status, evidence, found, err := kimiConfigAuth(filepath.Join(home, configName))
			if err != nil || found {
				if status == ports.AgentAuthStatusAuthorized {
					ports.RecordAuthEvidence(ctx, evidence)
				}
				return status, found, err
			}
		}
		// Legacy Kimi Code stored its hosted OAuth token at this fixed path.
		legacyPath := filepath.Join(home, "credentials", "kimi-code.json")
		status, found, err := kimiCredentialsAuthStatus(legacyPath)
		if err != nil || found {
			if status == ports.AgentAuthStatusAuthorized {
				ports.RecordAuthEvidence(ctx, authprobe.FileSource(legacyPath).WithMethod(domain.AgentAccountMethodAccount))
			}
			return status, found, err
		}
	}
	return ports.AgentAuthStatusUnknown, false, nil
}

func kimiAuthHomes() ([]string, bool) {
	userHome, err := os.UserHomeDir()
	if err != nil && strings.TrimSpace(os.Getenv("KIMI_SHARE_DIR")) == "" &&
		strings.TrimSpace(os.Getenv(kimiCodeHomeEnv)) == "" {
		return nil, false
	}

	candidates := []string{
		strings.TrimSpace(os.Getenv("KIMI_SHARE_DIR")),
		strings.TrimSpace(os.Getenv(kimiCodeHomeEnv)),
	}
	if candidates[0] == "" && userHome != "" {
		candidates[0] = filepath.Join(userHome, ".kimi")
	}
	if candidates[1] == "" && userHome != "" {
		candidates[1] = filepath.Join(userHome, ".kimi-code")
	}

	homes := make([]string, 0, len(candidates))
	seen := make(map[string]struct{}, len(candidates))
	for _, candidate := range candidates {
		if candidate == "" {
			continue
		}
		clean := filepath.Clean(candidate)
		if _, exists := seen[clean]; exists {
			continue
		}
		seen[clean] = struct{}{}
		homes = append(homes, clean)
	}
	return homes, len(homes) > 0
}

// kimiCodeHome retains the legacy KIMI_CODE_HOME lookup used by runtime hook
// isolation. Auth detection additionally checks the current KIMI_SHARE_DIR.
func kimiCodeHome() (string, bool) {
	if home := strings.TrimSpace(os.Getenv(kimiCodeHomeEnv)); home != "" {
		return home, true
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "", false
	}
	return filepath.Join(home, ".kimi-code"), true
}

type kimiOAuthRef struct {
	Storage string `json:"storage" toml:"storage"`
	Key     string `json:"key" toml:"key"`
}

type kimiCredentialSource struct {
	APIKey string            `json:"api_key" toml:"api_key"`
	Env    map[string]string `json:"env" toml:"env"`
	OAuth  *kimiOAuthRef     `json:"oauth" toml:"oauth"`
}

type kimiAuthConfig struct {
	Providers map[string]kimiCredentialSource `json:"providers" toml:"providers"`
}

func kimiConfigOAuthCredentialPaths(path string) ([]string, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(data)) == "" {
		return nil, nil
	}
	var config kimiAuthConfig
	if strings.EqualFold(filepath.Ext(path), ".json") {
		err = json.Unmarshal(data, &config)
	} else {
		err = toml.Unmarshal(data, &config)
	}
	if err != nil {
		return nil, err
	}

	paths := make([]string, 0, len(config.Providers))
	seen := make(map[string]struct{}, len(config.Providers))
	for _, provider := range config.Providers {
		if provider.OAuth == nil {
			continue
		}
		credentialPath := kimiOAuthCredentialPath(filepath.Dir(path), provider.OAuth.Key)
		if credentialPath == "" {
			continue
		}
		clean := filepath.Clean(credentialPath)
		if _, ok := seen[clean]; ok {
			continue
		}
		seen[clean] = struct{}{}
		paths = append(paths, clean)
	}
	return paths, nil
}

func kimiConfigAuthStatus(path string) (ports.AgentAuthStatus, bool, error) {
	status, _, found, err := kimiConfigAuth(path)
	return status, found, err
}

// kimiConfigAuth also names the file that holds the deciding credential.
func kimiConfigAuth(path string) (ports.AgentAuthStatus, domain.AgentAccountIdentity, bool, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, false, nil
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, false, err
	}
	if strings.TrimSpace(string(data)) == "" {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, false, nil
	}
	var config kimiAuthConfig
	var decodeErr error
	if strings.EqualFold(filepath.Ext(path), ".json") {
		decodeErr = json.Unmarshal(data, &config)
	} else {
		decodeErr = toml.Unmarshal(data, &config)
	}
	if decodeErr != nil {
		return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, false, decodeErr
	}
	for _, provider := range config.Providers {
		if strings.TrimSpace(provider.APIKey) != "" || kimiProviderEnvHasCredential(provider.Env) {
			return ports.AgentAuthStatusAuthorized, authprobe.FileSource(path).WithMethod(domain.AgentAccountMethodAPIKey), true, nil
		}
		if provider.OAuth == nil || strings.TrimSpace(provider.OAuth.Key) == "" {
			continue
		}
		credentialPath := kimiOAuthCredentialPath(filepath.Dir(path), provider.OAuth.Key)
		status, found, err := kimiCredentialsAuthStatus(credentialPath)
		if err != nil || found {
			return status, authprobe.FileSource(credentialPath).WithMethod(domain.AgentAccountMethodAccount), found, err
		}
	}
	return ports.AgentAuthStatusUnknown, domain.AgentAccountIdentity{}, false, nil
}

func kimiProviderEnvHasCredential(env map[string]string) bool {
	for name, value := range env {
		normalized := strings.ToUpper(strings.TrimSpace(name))
		if strings.TrimSpace(value) != "" &&
			(strings.HasSuffix(normalized, "_API_KEY") || strings.HasSuffix(normalized, "_TOKEN")) {
			return true
		}
	}
	return false
}

func kimiOAuthCredentialPath(home, key string) string {
	name := strings.TrimPrefix(strings.TrimSpace(key), "oauth/")
	name = filepath.Base(filepath.FromSlash(name))
	if name == "" || name == "." {
		return ""
	}
	return filepath.Join(home, "credentials", name+".json")
}

func kimiCredentialsAuthStatus(path string) (ports.AgentAuthStatus, bool, error) {
	if strings.TrimSpace(path) == "" {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	if strings.TrimSpace(string(data)) == "" {
		return ports.AgentAuthStatusUnknown, false, nil
	}

	var credentials struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
	}
	if err := json.Unmarshal(data, &credentials); err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	if strings.TrimSpace(credentials.AccessToken) != "" ||
		strings.TrimSpace(credentials.RefreshToken) != "" {
		return ports.AgentAuthStatusAuthorized, true, nil
	}
	return ports.AgentAuthStatusUnknown, false, nil
}

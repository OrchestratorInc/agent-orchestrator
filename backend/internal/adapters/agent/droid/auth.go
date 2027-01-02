package droid

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// AuthStatus returns the plugin's local authentication status.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	if _, err := p.ResolveBinary(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	status, ok, err := droidLocalAuthStatus(ctx)
	if err != nil || ok {
		return status, err
	}
	return ports.AgentAuthStatusUnknown, nil
}

// droidLocalAuthStatus checks Droid's own Factory settings first;
// FACTORY_API_KEY is the fallback when they hold no usable credential.
func droidLocalAuthStatus(ctx context.Context) (ports.AgentAuthStatus, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	status, ok, err := droidStoredAuthStatus(ctx)
	if err == nil && ok && status.HasCredential() {
		return status, true, nil
	}
	if authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, "FACTORY_API_KEY") != "" {
		return ports.AgentAuthStatusAuthorized, true, nil
	}
	return status, ok, err
}

func droidStoredAuthStatus(ctx context.Context) (ports.AgentAuthStatus, bool, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	if home == "" {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	factoryDir := filepath.Join(home, ".factory")
	status, ok, err := droidFactoryAuthStatus(factoryDir)
	if status == ports.AgentAuthStatusAuthorized {
		ports.RecordAuthEvidence(ctx, authprobe.FileSource(filepath.Join(factoryDir, "settings.json")).WithMethod(domain.AgentAccountMethodAPIKey))
	}
	return status, ok, err
}

func droidFactoryAuthStatus(factoryDir string) (ports.AgentAuthStatus, bool, error) {
	if factoryDir == "" {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	return droidSettingsAuthStatus(filepath.Join(factoryDir, "settings.json"))
}

func droidSettingsAuthStatus(path string) (ports.AgentAuthStatus, bool, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	var settings struct {
		CustomModels []struct {
			Model   string `json:"model"`
			BaseURL string `json:"baseUrl"`
			APIKey  string `json:"apiKey"`
		} `json:"customModels"`
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		return ports.AgentAuthStatusUnknown, false, err
	}
	for _, model := range settings.CustomModels {
		if strings.TrimSpace(model.Model) != "" &&
			strings.TrimSpace(model.BaseURL) != "" &&
			droidConfiguredSecret(model.APIKey) {
			return ports.AgentAuthStatusAuthorized, true, nil
		}
	}
	if len(settings.CustomModels) > 0 {
		return ports.AgentAuthStatusUnknown, false, nil
	}
	return ports.AgentAuthStatusUnknown, false, nil
}

// droidConfiguredSecret recognizes literal keys and the documented
// ${ENV_VAR} interpolation used by Droid's custom model settings. An
// unresolved placeholder is not evidence that the user is authenticated.
func droidConfiguredSecret(value string) bool {
	value = strings.TrimSpace(value)
	if value == "" {
		return false
	}
	if strings.HasPrefix(value, "${") && strings.HasSuffix(value, "}") {
		name := strings.TrimSpace(value[2 : len(value)-1])
		return name != "" && strings.TrimSpace(os.Getenv(name)) != ""
	}
	return !strings.HasPrefix(value, "$")
}

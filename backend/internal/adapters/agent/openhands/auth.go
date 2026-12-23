package openhands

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

// AuthStatus reports whether OpenHands has a usable LLM configuration.
//
// A complete process environment (LLM_API_KEY and LLM_MODEL) can create the
// native agent without saved settings when --override-with-envs is enabled.
// Otherwise a saved model is required; local models need no API key.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	if _, err := p.ResolveBinary(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if strings.TrimSpace(authprobe.Getenv(ctx, "LLM_MODEL")) != "" && strings.TrimSpace(authprobe.Getenv(ctx, "LLM_API_KEY")) != "" {
		authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, "LLM_API_KEY")
		return ports.AgentAuthStatusAuthorized, nil
	}
	path := settingsPath()
	status, err := settingsAuthStatus(path)
	if status == ports.AgentAuthStatusAuthorized {
		ports.RecordAuthEvidence(ctx, authprobe.FileSource(path))
		return status, nil
	}
	cloudPath := cloudAPIKeyPath()
	cloudStatus, cloudErr := cloudAPIKeyAuthStatus(cloudPath)
	if cloudStatus == ports.AgentAuthStatusConfigured {
		ports.RecordAuthEvidence(ctx, authprobe.FileSource(cloudPath))
		return cloudStatus, nil
	}
	if status == ports.AgentAuthStatusUnknown {
		return status, err
	}
	return cloudStatus, cloudErr
}

func persistenceDir() string {
	dir := strings.TrimSpace(os.Getenv("OPENHANDS_PERSISTENCE_DIR"))
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return ""
		}
		dir = filepath.Join(home, ".openhands")
	}
	return dir
}

// settingsPath mirrors OpenHands' persistence dir: OPENHANDS_PERSISTENCE_DIR,
// else ~/.openhands.
func settingsPath() string {
	dir := persistenceDir()
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "agent_settings.json")
}

func cloudAPIKeyPath() string {
	dir := persistenceDir()
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "cloud", "api_key.txt")
}

func cloudAPIKeyAuthStatus(path string) (ports.AgentAuthStatus, error) {
	if path == "" {
		return ports.AgentAuthStatusUnknown, nil
	}
	data, err := os.ReadFile(path) //nolint:gosec // fixed OpenHands cloud token location
	if errors.Is(err, os.ErrNotExist) {
		return ports.AgentAuthStatusUnauthorized, nil
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if strings.TrimSpace(string(data)) == "" {
		return ports.AgentAuthStatusUnauthorized, nil
	}
	return ports.AgentAuthStatusConfigured, nil
}

func settingsAuthStatus(path string) (ports.AgentAuthStatus, error) {
	if path == "" {
		return ports.AgentAuthStatusUnknown, nil
	}
	data, err := os.ReadFile(path) //nolint:gosec // fixed OpenHands settings location
	if errors.Is(err, os.ErrNotExist) {
		return ports.AgentAuthStatusUnauthorized, nil
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	var settings struct {
		LLM struct {
			Model string `json:"model"`
		} `json:"llm"`
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		// OpenHands treats a corrupt file as needing setup too, but the user
		// may be mid-edit; do not claim a definite state.
		return ports.AgentAuthStatusUnknown, nil //nolint:nilerr // malformed settings → can't determine auth status
	}
	if strings.TrimSpace(settings.LLM.Model) == "" {
		return ports.AgentAuthStatusUnauthorized, nil
	}
	return ports.AgentAuthStatusAuthorized, nil
}

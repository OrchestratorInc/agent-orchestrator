package minimaxcode

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// savedKeyEnv carries the MiniMax key saved in AO. MiniMax Code reads no
// provider key from the environment by itself, only one its config refers to.
const savedKeyEnv = "MINIMAX_API_KEY"

// savedKeyChatVersion is the first release whose `mcode acp` takes --config.
const savedKeyChatVersion = "0.9.0"

// CheckSavedKeyChat reports an installed MiniMax Code too old for a Chat that
// uses SavedKeyConfig.
func CheckSavedKeyChat(ctx context.Context, binary string) error {
	probe, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	version, err := runVersionProbe(probe, binary)
	if err != nil {
		return errors.Errorf("MiniMax Code version probe failed: %w", err)
	}
	if installed := strings.TrimSpace(string(version)); !versionAtLeast(installed, savedKeyChatVersion) {
		return errors.WithStack(&ports.ChatAgentVersionError{
			Harness: domain.HarnessMiniMaxCode, Product: "MiniMax Code", Installed: installed, Minimum: savedKeyChatVersion,
		})
	}
	return nil
}

// SavedKeyConfig returns the user's MiniMax config with its API-key source
// pointed at the launch's MINIMAX_API_KEY, as a reference that never holds the
// key. It reports false when the launch has no key, or the user's profile has a
// credential of its own. The user's profile is never edited.
func SavedKeyConfig(env map[string]string) ([]byte, bool, error) {
	key, launched := env[savedKeyEnv]
	if !launched {
		key = os.Getenv(savedKeyEnv)
	}
	if strings.TrimSpace(key) == "" {
		return nil, false, nil
	}
	dataDir, err := sourceProfile(env)
	if err != nil || !savedKeyApplies(dataDir) {
		return nil, false, err
	}
	data, err := readPrivateConfig(filepath.Join(dataDir, "config.yaml"))
	if err != nil {
		return nil, false, err
	}
	var config map[string]any
	if err := yaml.Unmarshal(data, &config); err != nil {
		return nil, false, errors.New("MiniMax provider config is not valid YAML")
	}
	if config == nil {
		config = map[string]any{}
	}
	api, _ := config["minimax_api"].(map[string]any)
	if api == nil {
		api = map[string]any{}
	}
	api["apiKey"] = "${" + savedKeyEnv + "}"
	config["minimax_api"] = api
	config["minimaxModelSource"] = "minimax_api_key"
	data, err = yaml.Marshal(config)
	return data, err == nil, err
}

// savedKeyApplies reports whether the user's profile has no account sign-in,
// API key or custom provider that a saved key would override. State it cannot
// read counts as one.
func savedKeyApplies(dataDir string) bool {
	if oauthAuthStatus(dataDir) != ports.AgentAuthStatusUnauthorized {
		return false
	}
	for _, name := range []string{"codex-auth.json", "local-runtime.auth.json"} {
		if _, err := os.Lstat(filepath.Join(dataDir, name)); !os.IsNotExist(err) {
			return false
		}
	}
	data, err := readPrivateConfig(filepath.Join(dataDir, "config.yaml"))
	if err != nil {
		return false
	}
	var config struct {
		API struct {
			APIKey string `yaml:"apiKey"`
		} `yaml:"minimax_api"`
		CustomProvider map[string]any `yaml:"custom_provider"`
		Provider       map[string]any `yaml:"provider"`
		DefaultModel   string         `yaml:"defaultModel"`
	}
	if yaml.Unmarshal(data, &config) != nil || strings.TrimSpace(config.API.APIKey) != "" || len(config.CustomProvider) > 0 {
		return false
	}
	// MiniMax Code writes its own "minimax" entry here on first use.
	for id := range config.Provider {
		if id != "minimax" {
			return false
		}
	}
	return config.DefaultModel == "" || strings.HasPrefix(config.DefaultModel, "minimax/")
}

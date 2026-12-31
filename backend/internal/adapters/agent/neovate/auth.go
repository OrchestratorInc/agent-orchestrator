package neovate

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

// credentialEnv lists every provider key variable read by the built-in provider
// registry of the pinned @neovate/code 0.28.5 (see modelcatalog's
// neovateBuiltInProviders). Keep the two lists in step when the pin changes.
var credentialEnv = []string{
	"OPENAI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY",
	"ANTHROPIC_API_KEY", "AIHUBMIX_API_KEY", "OPENROUTER_API_KEY", "OPEN_ROUTER_API_KEY", "MOONSHOT_API_KEY",
	"GROQ_API_KEY", "SILICONFLOW_API_KEY", "MODELSCOPE_API_KEY", "VOLCENGINE_API_KEY", "ZHIPU_API_KEY",
	"ZENMUX_API_KEY", "MINIMAX_API_KEY", "MIMO_API_KEY", "CEREBRAS_API_KEY", "HUGGINGFACE_API_KEY",
	"POE_API_KEY", "NVIDIA_API_KEY", "CANOPYWAVE_API_KEY", "MODELWATCH_API_KEY", "OPENCODE_API_KEY",
	"KILO_API_KEY", "BAILIAN_CODING_API_KEY", "KIMI_CODING_API_KEY",
}

// verifiableProvider is a built-in provider whose key AO can check for free at its official endpoint.
type verifiableProvider struct {
	id        string
	checkName string
	keyEnv    []string
	baseEnv   []string
}

var verifiableProviders = []verifiableProvider{
	{"openai", "OPENAI_API_KEY", []string{"OPENAI_API_KEY"}, []string{"OPENAI_API_BASE", "OPENAI_BASE_URL"}},
	{"anthropic", "ANTHROPIC_API_KEY", []string{"ANTHROPIC_API_KEY"}, []string{"ANTHROPIC_API_BASE", "ANTHROPIC_BASE_URL"}},
	{"google", "GEMINI_API_KEY", []string{"GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"}, []string{"GOOGLE_GENERATIVE_AI_API_BASE"}},
	{"openrouter", "OPENROUTER_API_KEY", []string{"OPENROUTER_API_KEY", "OPEN_ROUTER_API_KEY"}, nil},
	{"deepseek", "DEEPSEEK_API_KEY", []string{"DEEPSEEK_API_KEY"}, []string{"DEEPSEEK_API_BASE"}},
	{"groq", "GROQ_API_KEY", []string{"GROQ_API_KEY"}, nil},
	{"xai", "XAI_API_KEY", []string{"XAI_API_KEY"}, []string{"XAI_BASE_URL"}},
	{"moonshotai", "MOONSHOT_API_KEY", []string{"MOONSHOT_API_KEY"}, nil},
}

type nativeProviderConfig struct {
	Options struct {
		APIKey  string `json:"apiKey"`
		BaseURL string `json:"baseURL"`
	} `json:"options"`
}

type nativeConfig struct {
	Model    string                          `json:"model"`
	Provider map[string]nativeProviderConfig `json:"provider"`
}

// AuthStatus reports a key its provider accepted as authorized, and any other local credential as configured.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	config, err := readNativeConfig()
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	env := func(name string) string {
		if value, ok := ports.AuthEnvironmentOverride(ctx, name); ok {
			return strings.TrimSpace(value)
		}
		return strings.TrimSpace(os.Getenv(name))
	}
	configured := map[string]bool{}
	for _, name := range credentialEnv {
		if env(name) != "" {
			configured[providerOfKeyEnv(name)] = true
		}
	}
	for id, provider := range config.Provider {
		if strings.TrimSpace(provider.Options.APIKey) != "" {
			configured[id] = true
		}
	}
	if len(configured) == 0 {
		return ports.AgentAuthStatusUnknown, nil
	}
	if selected, _, ok := strings.Cut(config.Model, "/"); ok {
		switch {
		case configured[selected]:
			configured = map[string]bool{selected: true}
		case slices.ContainsFunc(verifiableProviders, func(provider verifiableProvider) bool { return provider.id == selected }):
			return ports.AgentAuthStatusUnknown, nil
		default:
			for _, provider := range verifiableProviders {
				delete(configured, provider.id)
			}
			if len(configured) == 0 {
				return ports.AgentAuthStatusUnknown, nil
			}
		}
	}
	rejected := 0
	for _, provider := range verifiableProviders {
		if !configured[provider.id] {
			continue
		}
		options := config.Provider[provider.id].Options
		if options.BaseURL != "" || slices.ContainsFunc(provider.baseEnv, func(name string) bool { return env(name) != "" }) {
			continue
		}
		key := strings.TrimSpace(options.APIKey)
		for _, name := range provider.keyEnv {
			if key == "" {
				key = env(name)
			}
		}
		check := p.checkKey
		if check == nil {
			check = providerkeys.Check
		}
		result, err := check(ctx, provider.checkName, key)
		if ctx.Err() != nil {
			return ports.AgentAuthStatusUnknown, ctx.Err()
		}
		switch {
		case err != nil:
		case result.Status == providerkeys.CheckValid:
			return ports.AgentAuthStatusAuthorized, nil
		case result.Status == providerkeys.CheckInvalid:
			rejected++
		}
	}
	if rejected == len(configured) {
		return ports.AgentAuthStatusUnauthorized, nil
	}
	return ports.AgentAuthStatusConfigured, nil
}

func providerOfKeyEnv(name string) string {
	for _, provider := range verifiableProviders {
		if slices.Contains(provider.keyEnv, name) {
			return provider.id
		}
	}
	return name
}

// modelConfigured reads the files Neovate takes its model from.
func modelConfigured(workspace string) (bool, error) {
	config, err := readNativeConfig()
	for _, name := range []string{"config.json", "config.local.json"} {
		if err != nil || config.Model != "" {
			break
		}
		config, err = readConfigFile(filepath.Join(workspace, ".neovate", name))
	}
	return config.Model != "", err
}

func readNativeConfig() (nativeConfig, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nativeConfig{}, err
	}
	return readConfigFile(filepath.Join(home, ".neovate", "config.json"))
}

func readConfigFile(path string) (nativeConfig, error) {
	var config nativeConfig
	data, err := os.ReadFile(path) //nolint:gosec // official local provider config
	if errors.Is(err, os.ErrNotExist) {
		return config, nil
	}
	if err != nil {
		return config, err
	}
	if json.Unmarshal(data, &config) != nil {
		return nativeConfig{}, nil //nolint:nilerr // malformed local config does not establish provider authorization
	}
	return config, nil
}

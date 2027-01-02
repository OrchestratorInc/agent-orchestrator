package modelcatalog

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// qwenDefaultKeyEnv is the credential variable Qwen reads for a protocol when
// a model entry names no envKey of its own.
var qwenDefaultKeyEnv = map[string]string{
	"openai": "OPENAI_API_KEY", "openai-responses": "OPENAI_API_KEY",
	"anthropic": "ANTHROPIC_API_KEY", "gemini": "GEMINI_API_KEY", "vertex-ai": "GOOGLE_API_KEY",
}

func init() { browseProviderCredentials["qwen"] = qwenConfiguredProviders }

type qwenSettings struct {
	Env   map[string]any `json:"env"`
	Model struct {
		Name string `json:"name"`
	} `json:"model"`
	ModelProviders map[string][]struct {
		EnvKey string `json:"envKey"`
		APIKey string `json:"apiKey"`
	} `json:"modelProviders"`
	Security struct {
		Auth struct {
			SelectedType string `json:"selectedType"`
			APIKey       string `json:"apiKey"`
		} `json:"auth"`
	} `json:"security"`
}

// qwenConfiguredProviders reports the protocols Qwen holds a credential for:
// a stored Qwen OAuth login, an inline key, or the variable a protocol's model
// entries (or Qwen's default for it) read, set in the environment,
// settings.json's env map or Qwen's global .env files. It checks presence
// only; whether the provider accepts the key is not proven.
func qwenConfiguredProviders(workingDir string, env map[string]string) []string {
	home := credentialPresence(env["HOME"])
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	qwenHome := qwenConfigHome(home, env)
	found := map[string]bool{}
	if qwenHome != "" {
		if info, err := os.Stat(filepath.Join(qwenHome, "oauth_creds.json")); err == nil && info.Mode().IsRegular() && info.Size() > 0 {
			found["qwen-oauth"] = true
		}
	}
	keyNames := map[string][]string{}
	for provider, name := range qwenDefaultKeyEnv {
		keyNames[provider] = append(keyNames[provider], name)
	}
	settingsEnv := map[string]string{}
	for _, path := range modelConfigPaths("qwen", workingDir, env) {
		raw, err := readModelConfig(path)
		if err != nil {
			continue
		}
		var settings qwenSettings
		if json.Unmarshal(stripJSONC(raw), &settings) != nil {
			continue
		}
		for name, value := range settings.Env {
			if text, ok := value.(string); ok && credentialPresence(text) != "" {
				settingsEnv[name] = text
			}
		}
		for provider, entries := range settings.ModelProviders {
			for _, entry := range entries {
				if strings.TrimSpace(entry.APIKey) != "" {
					found[provider] = true
				}
				if name := strings.TrimSpace(entry.EnvKey); name != "" {
					keyNames[provider] = append(keyNames[provider], name)
				}
			}
		}
		if auth := settings.Security.Auth; strings.TrimSpace(auth.SelectedType) != "" && strings.TrimSpace(auth.APIKey) != "" {
			found[strings.TrimSpace(auth.SelectedType)] = true
		}
	}
	var envFiles []string
	if qwenHome != "" {
		envFiles = append(envFiles, filepath.Join(qwenHome, ".env"))
	}
	if home != "" {
		envFiles = append(envFiles, filepath.Join(home, ".env"))
	}
	present := func(name string) bool {
		if value, ok := env[name]; ok {
			return credentialPresence(value) != ""
		}
		if credentialPresence(os.Getenv(name)) != "" || settingsEnv[name] != "" {
			return true
		}
		for _, path := range envFiles {
			if credentialPresence(readQwenDotenv(path)[name]) != "" {
				return true
			}
		}
		return false
	}
	for provider, names := range keyNames {
		for _, name := range names {
			if present(name) {
				found[provider] = true
				break
			}
		}
	}
	providers := make([]string, 0, len(found))
	for provider := range found {
		providers = append(providers, provider)
	}
	sort.Strings(providers)
	return providers
}

func withQwenSelectedModel(models []ports.AgentModelInfo, workingDir string, env map[string]string) []ports.AgentModelInfo {
	provider, selected := qwenSelectedModel(workingDir, env)
	if selected == "" {
		return models
	}
	listed := false
	for i := range models {
		models[i].IsDefault = strings.EqualFold(models[i].ID, selected)
		listed = listed || models[i].IsDefault
	}
	if !listed {
		models = append(models, ports.AgentModelInfo{ID: selected, Label: selected, Provider: provider, IsDefault: true})
	}
	return models
}

// qwenSelectedModel mirrors Qwen's own order: model.name, then the model variables of the selected or env-detected protocol.
func qwenSelectedModel(workingDir string, env map[string]string) (provider, model string) {
	settingsEnv := map[string]string{}
	for _, path := range modelConfigPaths("qwen", workingDir, env) {
		raw, err := readModelConfig(path)
		if err != nil {
			continue
		}
		var settings qwenSettings
		if json.Unmarshal(stripJSONC(raw), &settings) != nil {
			continue
		}
		for name, value := range settings.Env {
			if text, ok := value.(string); ok {
				settingsEnv[name] = text
			}
		}
		if selected := strings.TrimSpace(settings.Security.Auth.SelectedType); selected != "" {
			provider = selected
		}
		if name := strings.TrimSpace(settings.Model.Name); name != "" {
			model = name
		}
	}
	if model != "" {
		return provider, model
	}
	lookup := qwenEnvLookup(env, settingsEnv)
	first := func(names ...string) string {
		for _, name := range names {
			if value := lookup(name); value != "" {
				return value
			}
		}
		return ""
	}
	openAI := first("OPENAI_MODEL", "QWEN_MODEL")
	gemini, vertex, anthropic := first("GEMINI_MODEL"), first("GOOGLE_MODEL"), first("ANTHROPIC_MODEL")
	switch provider {
	case "openai", "openai-responses":
		return provider, openAI
	case "gemini":
		return provider, gemini
	case "vertex-ai":
		return provider, vertex
	case "anthropic":
		return provider, anthropic
	case "":
	default:
		return provider, ""
	}
	responses := strings.EqualFold(lookup("OPENAI_WIRE_API"), "responses")
	switch {
	case lookup("QWEN_OAUTH") != "":
		return "qwen-oauth", ""
	case openAI != "" && lookup("OPENAI_API_KEY") != "" && (responses || lookup("OPENAI_BASE_URL") != ""):
		return "openai", openAI
	case gemini != "" && lookup("GEMINI_API_KEY") != "":
		return "gemini", gemini
	case vertex != "" && first("GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT") != "":
		return "vertex-ai", vertex
	case anthropic != "" && lookup("ANTHROPIC_API_KEY") != "" && lookup("ANTHROPIC_BASE_URL") != "":
		return "anthropic", anthropic
	}
	return "", ""
}

func qwenEnvLookup(env, settingsEnv map[string]string) func(string) string {
	home := credentialPresence(env["HOME"])
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	var dotenvs []map[string]string
	for _, dir := range []string{qwenConfigHome(home, env), home} {
		if dir == "" {
			continue
		}
		dotenvs = append(dotenvs, readQwenDotenv(filepath.Join(dir, ".env")))
	}
	return func(name string) string {
		if value := credentialPresence(envValue(env, name)); value != "" {
			return value
		}
		for _, values := range dotenvs {
			if value := credentialPresence(values[name]); value != "" {
				return value
			}
		}
		return credentialPresence(settingsEnv[name])
	}
}

// readQwenDotenv skips non-regular files: opening a FIFO with no writer blocks forever.
func readQwenDotenv(path string) map[string]string {
	if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
		return nil
	}
	raw, err := readModelConfig(path)
	if err != nil {
		return nil
	}
	return parseDotenv(raw)
}

// uniqueProviders drops repeated provider IDs, keeping first-seen order.
func uniqueProviders(providers []string) []string {
	if len(providers) == 0 {
		return providers
	}
	seen := make(map[string]bool, len(providers))
	out := providers[:0]
	for _, provider := range providers {
		if !seen[provider] {
			seen[provider] = true
			out = append(out, provider)
		}
	}
	return out
}

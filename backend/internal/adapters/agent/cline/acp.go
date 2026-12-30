package cline

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// acpSignInProviders are the providers `cline --acp` can authenticate by
// itself: the auth methods its initialize response advertises (Cline account,
// ClinePass, ChatGPT subscription). For every other provider Cline's ACP server
// ignores the API key saved in providers.json and authenticates only with
// CLINE_API_KEY, falling back to a restored sign-in token, which it then sends
// to the selected provider.
var acpSignInProviders = map[string]bool{
	"cline":        true,
	"cline-pass":   true,
	"openai-codex": true,
}

// ACPSelection is the provider and saved model `cline --acp` should launch with.
type ACPSelection struct {
	Provider string
	// Model is the model saved for Provider in Cline's settings. ACP ignores it
	// and picks the provider default unless CLINE_MODEL carries it.
	Model string
}

// ResolveACPProvider preserves an explicit provider override, otherwise reading
// Cline's saved selection. ACP restores the first available OAuth login rather
// than lastUsedProvider, which can silently select a different billing account.
// Credentials remain owned by Cline; AO only passes the selected provider ID.
func ResolveACPProvider(ctx context.Context, workspacePath string, env map[string]string) (string, error) {
	selection, err := ResolveACPSelection(ctx, workspacePath, env)
	return selection.Provider, err
}

// ResolveACPSelection is ResolveACPProvider plus the model saved for that
// provider. An explicit CLINE_PROVIDER never fails on an unreadable settings
// file; it only loses the saved model.
func ResolveACPSelection(ctx context.Context, workspacePath string, env map[string]string) (ACPSelection, error) {
	if err := ctx.Err(); err != nil {
		return ACPSelection{}, err
	}
	getenv := launchEnv(env)
	explicit := getenv("CLINE_PROVIDER")
	path, err := providerSettingsPath(workspacePath, getenv)
	if err != nil {
		if explicit != "" {
			return ACPSelection{Provider: explicit}, nil
		}
		return ACPSelection{}, err
	}
	file, found, err := readProvidersFile(path)
	if err := ctx.Err(); err != nil {
		return ACPSelection{}, err
	}
	if explicit != "" {
		selection := ACPSelection{Provider: explicit}
		if err == nil && found {
			selection.Model = strings.TrimSpace(file.Providers[explicit].Settings.Model)
		}
		return selection, nil
	}
	if err != nil {
		return ACPSelection{}, err
	}
	if !found {
		return ACPSelection{}, nil
	}
	selected := strings.TrimSpace(file.LastUsedProvider)
	if selected == "" {
		return ACPSelection{}, nil // No saved choice: leave Cline's own fallback in charge.
	}
	provider, ok := file.Providers[selected]
	if !ok {
		return ACPSelection{}, errors.Errorf("cline: saved provider %q is missing; reconfigure with cline auth", selected)
	}
	return ACPSelection{Provider: selected, Model: strings.TrimSpace(provider.Settings.Model)}, nil
}

// CheckACPCredential refuses a Chat launch that `cline --acp` cannot
// authenticate correctly: a provider other than Cline's own sign-ins, selected
// without CLINE_API_KEY. ACP would either refuse session/new or send a Cline
// sign-in token to that provider, so AO fails the launch up front instead.
// AO does not read or forward the saved key; the user supplies CLINE_API_KEY.
func CheckACPCredential(provider string, env map[string]string) error {
	provider = strings.TrimSpace(provider)
	if provider == "" || acpSignInProviders[provider] || launchEnv(env)("CLINE_API_KEY") != "" {
		return nil
	}
	return errors.Errorf("%w: cline: Chat cannot use the API key saved for provider %q: "+
		"`cline --acp` authenticates only with a Cline, ClinePass or ChatGPT sign-in, or with CLINE_API_KEY; "+
		"set CLINE_API_KEY to that provider's key in Orchestrator's environment, "+
		"select a sign-in provider with `cline auth`, or run Cline as a terminal session",
		ports.ErrChatAuthRequired, provider)
}

// launchEnv reads a launch overlay first, then the daemon environment.
func launchEnv(env map[string]string) func(string) string {
	return func(key string) string {
		if value, ok := env[key]; ok {
			return strings.TrimSpace(value)
		}
		return strings.TrimSpace(os.Getenv(key))
	}
}

// providerSettingsPath matches Cline's provider-settings path precedence,
// including isolated CLI profiles. Relative overrides resolve against the
// provider's working dir when one is known.
func providerSettingsPath(workspacePath string, getenv func(string) string) (string, error) {
	return settingsPath(workspacePath, getenv, "CLINE_PROVIDER_SETTINGS_PATH", "providers.json")
}

func settingsPath(workspacePath string, getenv func(string) string, override, filename string) (string, error) {
	path := getenv(override)
	if path == "" {
		dataDir := getenv("CLINE_DATA_DIR")
		if dataDir == "" {
			root := getenv("CLINE_DIR")
			if root == "" {
				homeKey := "HOME"
				if runtime.GOOS == "windows" {
					homeKey = "USERPROFILE"
				}
				home := getenv(homeKey)
				if home == "" {
					var err error
					home, err = os.UserHomeDir()
					if err != nil {
						return "", errors.Errorf("cline: resolve provider settings home: %w", err)
					}
				}
				root = filepath.Join(home, ".cline")
			}
			dataDir = filepath.Join(root, "data")
		}
		path = filepath.Join(dataDir, "settings", filename)
	}
	if !filepath.IsAbs(path) && workspacePath != "" {
		path = filepath.Join(workspacePath, path)
	}
	return path, nil
}

// readProvidersFile reports found=false for a missing file.
func readProvidersFile(path string) (clineProvidersFile, bool, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return clineProvidersFile{}, false, nil
	}
	if err != nil {
		return clineProvidersFile{}, false, errors.Errorf("cline: read provider selection: %w", err)
	}
	var file clineProvidersFile
	if err := json.Unmarshal(data, &file); err != nil {
		return clineProvidersFile{}, false, errors.Errorf("cline: decode provider selection; reconfigure with cline auth: %w", err)
	}
	return file, true, nil
}

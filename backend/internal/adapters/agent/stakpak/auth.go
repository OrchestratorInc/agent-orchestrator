package stakpak

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/pelletier/go-toml/v2"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// AuthStatus verifies Stakpak's credentials with a provider round-trip.
//
// `stakpak auth status` checks a Stakpak API key against the Stakpak API
// itself ("API check: ✓ reachable as …"). With bring-your-own-key profiles it
// skips that check, so AO reads the active profile's providers from
// ~/.stakpak/config.toml and asks each one whether it accepts its key, without
// spending tokens: a model list for OpenAI-compatible endpoints, and an empty
// Messages request (rejected as invalid only after the key is accepted) for
// Anthropic-compatible ones.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		if errors.Is(err, ports.ErrAgentBinaryNotFound) {
			return ports.AgentAuthStatusUnknown, nil
		}
		return ports.AgentAuthStatusUnknown, err
	}
	statusCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	// Run the check in the environment Stakpak sessions receive, so a key AO
	// withholds from this harness cannot make it read as signed in.
	cmd := process.CommandContext(statusCtx, binary, "auth", "status")
	cmd.Env = authprobe.Environ(ctx, os.Environ())
	out, runErr := cmd.CombinedOutput()
	switch apiCheck(string(out)) {
	case apiCheckPassed:
		ports.RecordAuthEvidence(ctx, authprobe.FileSource(configPath()).WithMethod(domain.AgentAccountMethodAPIKey))
		return ports.AgentAuthStatusAuthorized, nil
	case apiCheckFailed:
		return ports.AgentAuthStatusUnauthorized, nil
	case apiCheckSkipped, apiCheckNoCredentials:
		// `auth status` reads stored credentials only, so "No credentials
		// configured." still allows the environment keys Stakpak runs on.
		status, err := probeProviders(ctx, http.DefaultClient)
		return withEnvironmentKey(ctx, status, err)
	}
	if runErr != nil {
		return ports.AgentAuthStatusUnknown, errors.Errorf("stakpak auth status: %w", runErr)
	}
	return ports.AgentAuthStatusUnknown, nil
}

// withEnvironmentKey keeps a STAKPAK_API_KEY, which Stakpak runs on but
// `auth status` never reads, from reading as signed out. AO cannot verify it without the Stakpak API, so it is only configured.
func withEnvironmentKey(ctx context.Context, status ports.AgentAuthStatus, err error) (ports.AgentAuthStatus, error) {
	if status == ports.AgentAuthStatusUnauthorized && strings.TrimSpace(authprobe.Getenv(ctx, "STAKPAK_API_KEY")) != "" {
		ports.RecordAuthEvidence(ctx, domain.EnvironmentSource("STAKPAK_API_KEY").WithMethod(domain.AgentAccountMethodAPIKey))
		return ports.AgentAuthStatusConfigured, nil
	}
	return status, err
}

type apiCheckResult int

const (
	apiCheckUnknown apiCheckResult = iota
	apiCheckPassed
	apiCheckFailed
	apiCheckSkipped
	apiCheckNoCredentials
)

// apiCheck reads the "API check:" row of `stakpak auth status`. With no
// credentials at all it prints "No credentials configured." instead.
func apiCheck(out string) apiCheckResult {
	for _, line := range strings.Split(out, "\n") {
		if strings.TrimSpace(line) == "No credentials configured." {
			return apiCheckNoCredentials
		}
		rest, ok := strings.CutPrefix(strings.TrimSpace(line), "API check:")
		if !ok {
			continue
		}
		rest = strings.TrimSpace(rest)
		switch {
		case strings.HasPrefix(rest, "✓"):
			return apiCheckPassed
		case strings.HasPrefix(rest, "✗"):
			return apiCheckFailed
		case strings.HasPrefix(rest, "skipped"):
			return apiCheckSkipped
		}
	}
	return apiCheckUnknown
}

// configPath is Stakpak's fixed config location; it has no override variable.
func configPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".stakpak", "config.toml")
}

// provider is one configured LLM provider of the active profile. Stakpak's
// own login (`stakpak auth login` and TUI onboarding) saves the credential as
// `auth = { type = "api", key = "..." }` or `{ type = "oauth", access = ... }`
// and clears `api_key`, the older form.
type provider struct {
	Name     string
	Type     string       `toml:"type"`
	Endpoint string       `toml:"api_endpoint"`
	APIKey   string       `toml:"api_key"`
	Auth     providerAuth `toml:"auth"`
	// OAuth marks a subscription login, which AO cannot check without
	// spending a request on the provider's own terms.
	OAuth bool `toml:"-"`
}

type providerAuth struct {
	Type   string `toml:"type"`
	Key    string `toml:"key"`
	Access string `toml:"access"`
}

type stakpakConfig struct {
	Profiles map[string]struct {
		Providers map[string]provider `toml:"providers"`
	} `toml:"profiles"`
}

// activeProviders merges the special "all" profile's providers under the
// active profile's (STAKPAK_PROFILE, else "default"), as Stakpak does.
// getenv reads the environment Stakpak sessions receive.
func activeProviders(data []byte, profile string, getenv func(string) string) ([]provider, error) {
	var config stakpakConfig
	if err := toml.Unmarshal(data, &config); err != nil {
		return nil, errors.Errorf("parse stakpak config: %w", err)
	}
	merged := map[string]provider{}
	for _, name := range []string{"all", profile} {
		for key, value := range config.Profiles[name].Providers {
			value.Name = key
			merged[key] = value
		}
	}
	out := make([]provider, 0, len(merged))
	for _, value := range merged {
		if value.Type == "" {
			value.Type = value.Name
		}
		switch {
		case value.APIKey != "":
		case value.Auth.Type == "api" && value.Auth.Key != "":
			value.APIKey = value.Auth.Key
		case value.Auth.Type == "oauth" && value.Auth.Access != "":
			value.OAuth = true
		default:
			if name := providerKeyEnv[value.Type]; name != "" {
				value.APIKey = getenv(name)
			}
		}
		out = append(out, value)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// providerKeyEnv is Stakpak's environment fallback for built-in providers.
var providerKeyEnv = map[string]string{
	"anthropic": "ANTHROPIC_API_KEY",
	"openai":    "OPENAI_API_KEY",
	"gemini":    "GEMINI_API_KEY",
}

// environmentProviders are the built-in providers Stakpak runs on when no provider is configured.
func environmentProviders(getenv func(string) string) []provider {
	var out []provider
	for name, variable := range providerKeyEnv {
		if key := strings.TrimSpace(getenv(variable)); key != "" {
			out = append(out, provider{Name: name, Type: name, APIKey: key})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

type probeVerdict int

const (
	probeInconclusive probeVerdict = iota
	probeAccepted
	probeRejected
)

func probeProviders(ctx context.Context, client *http.Client) (ports.AgentAuthStatus, error) {
	path := configPath()
	data, err := os.ReadFile(path) //nolint:gosec // Stakpak's own config file
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return ports.AgentAuthStatusUnknown, err
	}
	getenv := func(name string) string { return authprobe.Getenv(ctx, name) }
	profile := strings.TrimSpace(getenv("STAKPAK_PROFILE"))
	if profile == "" {
		profile = "default"
	}
	providers, err := activeProviders(data, profile, getenv)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	fromEnvironment := len(providers) == 0
	if fromEnvironment {
		providers = environmentProviders(getenv)
	}
	if len(providers) == 0 {
		return ports.AgentAuthStatusUnauthorized, nil
	}
	var accepted []string
	rejected := 0
	for _, p := range providers {
		switch probeProvider(ctx, client, p) {
		case probeAccepted:
			accepted = append(accepted, p.Name)
		case probeRejected:
			rejected++
		}
	}
	if len(accepted) > 0 {
		source := authprobe.FileSource(path)
		if fromEnvironment {
			accepted = accepted[:1]
			source = domain.EnvironmentSource(providerKeyEnv[accepted[0]])
		}
		evidence := source.WithMethod(domain.AgentAccountMethodAPIKey)
		evidence.Provider = strings.Join(accepted, ", ")
		ports.RecordAuthEvidence(ctx, evidence)
		return ports.AgentAuthStatusAuthorized, nil
	}
	if rejected == len(providers) {
		return ports.AgentAuthStatusUnauthorized, nil
	}
	return ports.AgentAuthStatusConfigured, nil
}

// probeProvider asks one provider whether it accepts its key. Anything other
// than a clear accept or an auth rejection (a timeout, a 5xx, an unknown
// provider type) is inconclusive.
func probeProvider(ctx context.Context, client *http.Client, p provider) probeVerdict {
	if p.OAuth {
		return probeInconclusive
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var req *http.Request
	var err error
	accept := http.StatusOK
	switch p.Type {
	case "openai", "custom":
		endpoint := p.Endpoint
		if endpoint == "" && p.Type == "openai" {
			endpoint = "https://api.openai.com/v1"
		}
		if endpoint == "" || (p.APIKey != "" && !credentialEndpointAllowed(endpoint)) {
			return probeInconclusive
		}
		req, err = http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(endpoint, "/")+"/models", http.NoBody)
		if err == nil && p.APIKey != "" {
			req.Header.Set("Authorization", "Bearer "+p.APIKey)
		}
	case "anthropic":
		if p.APIKey == "" {
			return probeRejected
		}
		if !credentialEndpointAllowed(anthropicBaseURL(p.Endpoint)) {
			return probeInconclusive
		}
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, anthropicBaseURL(p.Endpoint)+"messages",
			bytes.NewReader([]byte(`{"model":"claude-haiku-4-5","max_tokens":1,"messages":[]}`)))
		if err == nil {
			req.Header.Set("x-api-key", p.APIKey)
			req.Header.Set("anthropic-version", "2023-06-01")
			req.Header.Set("content-type", "application/json")
		}
		// An empty conversation is invalid, and providers only say so to a
		// caller whose key they accepted.
		accept = http.StatusBadRequest
	case "gemini":
		if p.APIKey == "" {
			return probeRejected
		}
		req, err = http.NewRequestWithContext(ctx, http.MethodGet, "https://generativelanguage.googleapis.com/v1beta/models", http.NoBody)
		if err == nil {
			req.Header.Set("x-goog-api-key", p.APIKey)
		}
	default:
		return probeInconclusive
	}
	if err != nil {
		return probeInconclusive
	}
	// Never follow a redirect with a key: Go strips Authorization on a
	// cross-origin redirect but not x-api-key. A redirect stays inconclusive.
	probeClient := *client
	probeClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := probeClient.Do(req)
	if err != nil {
		return probeInconclusive
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	switch {
	case resp.StatusCode == accept:
		return probeAccepted
	case resp.StatusCode == http.StatusUnauthorized, resp.StatusCode == http.StatusForbidden:
		return probeRejected
	// Google answers an invalid API key with 400, not 401.
	case p.Type == "gemini" && resp.StatusCode == http.StatusBadRequest && bytes.Contains(body, []byte("API_KEY_INVALID")):
		return probeRejected
	}
	return probeInconclusive
}

// credentialEndpointAllowed reports whether a probe may send an API key to
// endpoint: HTTPS, or plain HTTP to a loopback host only, as authprobe's
// connection check allows.
func credentialEndpointAllowed(endpoint string) bool {
	u, err := url.Parse(strings.TrimSpace(endpoint))
	if err != nil || u.Host == "" || u.User != nil {
		return false
	}
	switch u.Scheme {
	case "https":
		return true
	case "http":
		switch u.Hostname() {
		case "127.0.0.1", "localhost", "::1":
			return true
		}
	}
	return false
}

// anthropicBaseURL normalizes an endpoint the way Stakpak does: a trailing
// "/messages" is dropped and the base ends in "/".
func anthropicBaseURL(endpoint string) string {
	endpoint = strings.TrimSpace(endpoint)
	if endpoint == "" {
		return "https://api.anthropic.com/v1/"
	}
	endpoint = strings.TrimSuffix(strings.TrimSuffix(endpoint, "/"), "/messages")
	return endpoint + "/"
}

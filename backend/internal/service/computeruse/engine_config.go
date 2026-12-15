package computeruse

import (
	"context"
	"encoding/json"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

type PlannerMode string

const (
	PlannerStreaming PlannerMode = "streaming"
	PlannerBaseline  PlannerMode = "baseline"
	PlannerFreefall  PlannerMode = "freefall"
)

type VisionProviderKind string

const (
	ProviderOpenAI           VisionProviderKind = "openai"
	ProviderAnthropic        VisionProviderKind = "anthropic"
	ProviderOpenAICompatible VisionProviderKind = "openai_compatible"
)

type SafetyPolicy struct {
	BlockSending         bool `json:"blockSending"`
	BlockPurchases       bool `json:"blockPurchases"`
	BlockDeletion        bool `json:"blockDeletion"`
	BlockCredentialEntry bool `json:"blockCredentialEntry"`
}

type EngineConfig struct {
	PlannerMode    PlannerMode        `json:"plannerMode" enum:"streaming,baseline,freefall"`
	Provider       VisionProviderKind `json:"provider" enum:"openai,anthropic,openai_compatible"`
	Model          string             `json:"model"`
	BaseURL        string             `json:"baseUrl,omitempty"`
	FreefallURL    string             `json:"freefallUrl,omitempty"`
	LocalShortcuts bool               `json:"localShortcuts"`
	DryRun         bool               `json:"dryRun"`
	MaxSteps       int                `json:"maxSteps"`
	MaxTokens      int                `json:"maxTokens"`
	Safety         SafetyPolicy       `json:"safety"`
}

type EngineConfigView struct {
	EngineConfig
	HasAPIKey   bool   `json:"hasApiKey"`
	APIKeyEnv   string `json:"apiKeyEnv"`
	DefaultURL  string `json:"defaultUrl"`
	ActiveRuns  int    `json:"activeRuns"`
}

type UpdateEngineConfigRequest struct {
	PlannerMode    *PlannerMode        `json:"plannerMode,omitempty" enum:"streaming,baseline,freefall"`
	Provider       *VisionProviderKind `json:"provider,omitempty" enum:"openai,anthropic,openai_compatible"`
	Model          *string             `json:"model,omitempty"`
	BaseURL        *string             `json:"baseUrl,omitempty"`
	FreefallURL    *string             `json:"freefallUrl,omitempty"`
	LocalShortcuts *bool               `json:"localShortcuts,omitempty"`
	DryRun         *bool               `json:"dryRun,omitempty"`
	MaxSteps       *int                `json:"maxSteps,omitempty"`
	MaxTokens      *int                `json:"maxTokens,omitempty"`
	Safety         *SafetyPolicy       `json:"safety,omitempty"`
}

const (
	engineConfigFile   = "engine-config.json"
	defaultFreefallURL = "ws://127.0.0.1:8765/v1/session"
	defaultOpenAIURL   = "https://api.openai.com/v1"
	defaultAnthropicURL = "https://api.anthropic.com/v1"
	defaultMaxSteps    = 15
	maxAllowedSteps    = 50
	defaultMaxTokens   = 800
	maxAllowedTokens   = 4096
)

func DefaultEngineConfig() EngineConfig {
	return EngineConfig{
		PlannerMode:    PlannerStreaming,
		Provider:       ProviderOpenAI,
		Model:          defaultModelFor(ProviderOpenAI),
		FreefallURL:    defaultFreefallURL,
		LocalShortcuts: true,
		DryRun:         false,
		MaxSteps:       defaultMaxSteps,
		MaxTokens:      defaultMaxTokens,
		Safety: SafetyPolicy{
			BlockSending:         true,
			BlockPurchases:       true,
			BlockDeletion:        true,
			BlockCredentialEntry: true,
		},
	}
}

func defaultModelFor(provider VisionProviderKind) string {
	switch provider {
	case ProviderAnthropic:
		return "claude-sonnet-4-5"
	case ProviderOpenAICompatible:
		return "gpt-4o-mini"
	default:
		return "gpt-4.1-mini"
	}
}

func defaultBaseURLFor(provider VisionProviderKind) string {
	switch provider {
	case ProviderAnthropic:
		return defaultAnthropicURL
	default:
		return defaultOpenAIURL
	}
}

func apiKeyEnvFor(provider VisionProviderKind) string {
	switch provider {
	case ProviderAnthropic:
		return "ANTHROPIC_API_KEY"
	case ProviderOpenAICompatible:
		return "COMPUTER_USE_API_KEY"
	default:
		return "OPENAI_API_KEY"
	}
}

func (c EngineConfig) normalized() (EngineConfig, error) {
	if c.PlannerMode == "" {
		c.PlannerMode = PlannerStreaming
	}
	switch c.PlannerMode {
	case PlannerStreaming, PlannerBaseline, PlannerFreefall:
	default:
		return EngineConfig{}, apierr.Invalid("COMPUTER_USE_CONFIG_INVALID", "plannerMode must be streaming, baseline, or freefall", nil)
	}
	if c.Provider == "" {
		c.Provider = ProviderOpenAI
	}
	switch c.Provider {
	case ProviderOpenAI, ProviderAnthropic, ProviderOpenAICompatible:
	default:
		return EngineConfig{}, apierr.Invalid("COMPUTER_USE_CONFIG_INVALID", "provider must be openai, anthropic, or openai_compatible", nil)
	}
	c.Model = strings.TrimSpace(c.Model)
	if c.Model == "" {
		c.Model = defaultModelFor(c.Provider)
	}
	c.BaseURL = strings.TrimRight(strings.TrimSpace(c.BaseURL), "/")
	if c.BaseURL != "" {
		if err := validateProviderBaseURL(c.BaseURL); err != nil {
			return EngineConfig{}, err
		}
	}
	c.FreefallURL = strings.TrimSpace(c.FreefallURL)
	if c.FreefallURL == "" {
		c.FreefallURL = defaultFreefallURL
	}
	if err := validateLoopbackWSURL(c.FreefallURL); err != nil {
		return EngineConfig{}, err
	}
	if c.MaxSteps <= 0 {
		c.MaxSteps = defaultMaxSteps
	}
	if c.MaxSteps > maxAllowedSteps {
		c.MaxSteps = maxAllowedSteps
	}
	if c.MaxTokens <= 0 {
		c.MaxTokens = defaultMaxTokens
	}
	if c.MaxTokens > maxAllowedTokens {
		c.MaxTokens = maxAllowedTokens
	}
	return c, nil
}

func validateProviderBaseURL(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return apierr.Invalid("COMPUTER_USE_CONFIG_INVALID", "baseUrl must be a valid URL", nil)
	}
	switch parsed.Scheme {
	case "https":
		return nil
	case "http":
		if isLoopbackHost(parsed.Hostname()) {
			return nil
		}
		return apierr.Invalid("COMPUTER_USE_CONFIG_INVALID", "plain http baseUrl is only allowed for loopback hosts", nil)
	default:
		return apierr.Invalid("COMPUTER_USE_CONFIG_INVALID", "baseUrl must use https (or http on loopback)", nil)
	}
}

func validateLoopbackWSURL(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return apierr.Invalid("COMPUTER_USE_CONFIG_INVALID", "freefallUrl must be a valid WebSocket URL", nil)
	}
	if parsed.Scheme != "ws" && parsed.Scheme != "wss" {
		return apierr.Invalid("COMPUTER_USE_CONFIG_INVALID", "freefallUrl must use ws or wss", nil)
	}
	if !isLoopbackHost(parsed.Hostname()) {
		return apierr.Invalid("COMPUTER_USE_CONFIG_INVALID", "freefallUrl must stay on loopback (127.0.0.1, ::1, or localhost)", nil)
	}
	return nil
}

func isLoopbackHost(host string) bool {
	host = strings.TrimSpace(strings.ToLower(host))
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

type engineConfigStore struct {
	dataDir string
}

func newEngineConfigStore(dataDir string) engineConfigStore {
	return engineConfigStore{dataDir: dataDir}
}

func (st engineConfigStore) path() string {
	return filepath.Join(st.dataDir, "computer-use", engineConfigFile)
}

func (st engineConfigStore) load() EngineConfig {
	cfg := DefaultEngineConfig()
	if st.dataDir == "" {
		return cfg
	}
	data, err := os.ReadFile(st.path())
	if err != nil {
		return cfg
	}
	var stored EngineConfig
	if json.Unmarshal(data, &stored) != nil {
		return cfg
	}
	normalized, err := stored.normalized()
	if err != nil {
		return cfg
	}
	return normalized
}

func (st engineConfigStore) save(cfg EngineConfig) error {
	if st.dataDir == "" {
		return nil
	}
	dir := filepath.Dir(st.path())
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return errors.Errorf("computeruse: create config dir: %w", err)
	}
	encoded, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := st.path() + ".tmp"
	if err := os.WriteFile(tmp, append(encoded, '\n'), 0o600); err != nil {
		return errors.Errorf("computeruse: write engine config: %w", err)
	}
	if err := os.Rename(tmp, st.path()); err != nil {
		_ = os.Remove(tmp)
		return errors.Errorf("computeruse: save engine config: %w", err)
	}
	return nil
}

func (s *Service) resolveAPIKey(provider VisionProviderKind) string {
	candidates := []string{apiKeyEnvFor(provider)}
	if provider == ProviderOpenAICompatible {
		candidates = append(candidates, "OPENAI_API_KEY")
	}
	if s.dataDir != "" {
		if keys, err := providerkeys.Load(s.dataDir); err == nil {
			for _, name := range candidates {
				if val := strings.TrimSpace(keys[name]); val != "" {
					return val
				}
			}
		}
	}
	for _, name := range candidates {
		if val := strings.TrimSpace(os.Getenv(name)); val != "" {
			return val
		}
	}
	return ""
}

func (s *Service) EngineConfig(_ context.Context) (EngineConfigView, error) {
	s.mu.Lock()
	cfg := s.engineCfg
	s.mu.Unlock()
	return s.engineConfigView(cfg), nil
}

func (s *Service) UpdateEngineConfig(_ context.Context, patch UpdateEngineConfigRequest) (EngineConfigView, error) {
	s.mu.Lock()
	next := s.engineCfg
	s.mu.Unlock()

	prevProvider := next.Provider
	if patch.PlannerMode != nil {
		next.PlannerMode = *patch.PlannerMode
	}
	if patch.Provider != nil {
		next.Provider = *patch.Provider
		if patch.Model == nil && next.Provider != prevProvider && next.Model == defaultModelFor(prevProvider) {
			next.Model = defaultModelFor(next.Provider)
		}
	}
	if patch.Model != nil {
		next.Model = *patch.Model
	}
	if patch.BaseURL != nil {
		next.BaseURL = *patch.BaseURL
	}
	if patch.FreefallURL != nil {
		next.FreefallURL = *patch.FreefallURL
	}
	if patch.LocalShortcuts != nil {
		next.LocalShortcuts = *patch.LocalShortcuts
	}
	if patch.DryRun != nil {
		next.DryRun = *patch.DryRun
	}
	if patch.MaxSteps != nil {
		next.MaxSteps = *patch.MaxSteps
	}
	if patch.MaxTokens != nil {
		next.MaxTokens = *patch.MaxTokens
	}
	if patch.Safety != nil {
		next.Safety = *patch.Safety
	}

	normalized, err := next.normalized()
	if err != nil {
		return EngineConfigView{}, err
	}
	if err := s.engineStore.save(normalized); err != nil {
		return EngineConfigView{}, err
	}
	s.mu.Lock()
	s.engineCfg = normalized
	s.mu.Unlock()
	return s.engineConfigView(normalized), nil
}

func (s *Service) engineConfigView(cfg EngineConfig) EngineConfigView {
	hasKey := s.resolveAPIKey(cfg.Provider) != ""
	if cfg.Provider == ProviderOpenAICompatible && cfg.BaseURL != "" {
		if parsed, err := url.Parse(cfg.BaseURL); err == nil && isLoopbackHost(parsed.Hostname()) {
			hasKey = true
		}
	}
	if cfg.PlannerMode == PlannerFreefall {
		hasKey = true
	}
	return EngineConfigView{
		EngineConfig: cfg,
		HasAPIKey:    hasKey,
		APIKeyEnv:    apiKeyEnvFor(cfg.Provider),
		DefaultURL:   defaultBaseURLFor(cfg.Provider),
		ActiveRuns:   s.gateway.ActiveCount(),
	}
}

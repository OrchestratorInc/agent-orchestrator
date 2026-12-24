package sessionmanager

import (
	"cmp"
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// SavedModelDefaults is the Settings reader for default models. The settings
// service implements it; a SessionModeDefaults without it applies none.
type SavedModelDefaults interface {
	HarnessDefault(ctx context.Context, agent domain.AgentHarness) domain.HarnessDefault
	StandaloneDefault(ctx context.Context) domain.StandaloneDefault
}

// withSavedModelDefault gives a new session the model and effort saved in
// Settings when nothing closer names them. Precedence, highest first: the
// request's own model or effort, the project's role or base config, the
// standalone default (a session without a project on that agent), the agent's
// default. A project that names a model owns the effort that goes with it. A
// restored, forked, or moved session keeps what it had. A saved model the
// saved catalog shows as unavailable is skipped with its effort, so the
// session starts on the agent's own default instead of failing. Each value
// taken from Settings is marked, so one the launch check refuses is dropped
// while a refused value the request named still fails.
func (m *Manager) withSavedModelDefault(ctx context.Context, cfg ports.SpawnConfig, project domain.ProjectConfig) ports.SpawnConfig {
	reader, ok := m.defaults.(SavedModelDefaults)
	// A spawn that names no agent runs the project role's.
	harness := effectiveHarness(cfg.Harness, cfg.Kind, project)
	if !ok || harness == "" || cfg.AgentConfigResolved || cfg.Fork != nil || cfg.Transfer != nil ||
		strings.TrimSpace(cfg.AgentConfig.Model) != "" || cfg.AgentConfig.DefaultModel || strings.TrimSpace(cfg.AgentConfig.Mode) != "" {
		return cfg
	}
	base := effectiveAgentConfig(harness, cfg.Kind, project)
	if base.Model != "" || base.DefaultModel || base.Mode != "" {
		return cfg
	}
	// Each field falls through on its own: a standalone default that names
	// only an effort still starts on the agent's default model.
	saved := reader.HarnessDefault(ctx, harness)
	model, effort := saved.DefaultModel, saved.DefaultEffort
	if standalone := reader.StandaloneDefault(ctx); cfg.ProjectID == "" && standalone.Agent == harness {
		model, effort = cmp.Or(standalone.Model, model), cmp.Or(standalone.Effort, effort)
	}
	if model != "" {
		probe := cfg
		probe.Harness = harness
		if !m.savedDefaultModelAvailable(ctx, probe, model) {
			m.logger.Warn("spawn: default model from Settings is unavailable; using the agent's default",
				"harness", harness, "model", model)
			return cfg
		}
		cfg.AgentConfig.Model = model
		cfg.ModelFromSettings = true
	}
	if effort != "" && !cfg.EffortOverride && strings.TrimSpace(cfg.AgentConfig.Effort) == "" && base.Effort == "" {
		cfg.AgentConfig.Effort = effort
		cfg.EffortFromSettings = true
	}
	return cfg
}

func (m *Manager) withCatalogDefaultModel(ctx context.Context, cfg ports.SpawnConfig, project domain.ProjectConfig) ports.SpawnConfig {
	if cfg.AgentConfigResolved || cfg.Fork != nil || cfg.Transfer != nil ||
		strings.TrimSpace(cfg.AgentConfig.Model) != "" || cfg.AgentConfig.DefaultModel || strings.TrimSpace(cfg.AgentConfig.Mode) != "" {
		return cfg
	}
	harness := effectiveHarness(cfg.Harness, cfg.Kind, project)
	if harness != domain.HarnessOpenCodeV2 {
		return cfg
	}
	base := effectiveAgentConfig(harness, cfg.Kind, project)
	if base.Model != "" || base.DefaultModel || base.Mode != "" {
		return cfg
	}
	cfg.AgentConfig.Model = m.OpenCodeDefaultModel(ctx, cfg.ProjectID)
	return cfg
}

// OpenCodeDefaultModel returns the OpenCode 2 catalog default offered in Project Settings.
func (m *Manager) OpenCodeDefaultModel(ctx context.Context, projectID domain.ProjectID) string {
	if m.modelCatalog == nil {
		return ""
	}
	harness := domain.HarnessOpenCodeV2
	catalog, err := m.modelCatalog.Models(ctx, string(harness), string(projectID), false)
	if err != nil || catalog.Stale || catalog.RefreshRecommended {
		return ""
	}
	var disabled []string
	if reader, ok := m.defaults.(SavedModelDefaults); ok {
		disabled = reader.HarnessDefault(ctx, harness).DisabledModels
	}
	for _, item := range catalog.Models {
		id := strings.TrimSpace(item.ID)
		if item.IsDefault && id != "" && item.UnavailableReason == "" && !containsString(disabled, id) {
			return id
		}
	}
	return ""
}

// savedDefaultModelAvailable reports whether a saved default model may be
// launched. Only proof counts against it: a model the harness rejects outright,
// one a fresh saved catalog leaves out (even one that takes custom IDs), or one
// it marks unavailable. Without a usable catalog the agent CLI decides, as for
// any other model.
func (m *Manager) savedDefaultModelAvailable(ctx context.Context, cfg ports.SpawnConfig, model string) bool {
	if validateSpawnModel(cfg.Harness, model) != nil {
		return false
	}
	if m.modelCatalog == nil {
		return true
	}
	catalog, err := m.modelCatalog.Models(ctx, string(cfg.Harness), string(cfg.ProjectID), false)
	// A catalog that takes custom IDs still proves a saved default gone when it
	// is fresh and does not list it: custom entry is a pick made in the moment,
	// never an automatic default.
	if err != nil || catalog.Stale || len(catalog.Models) == 0 {
		return true
	}
	if cfg.Harness == domain.HarnessClaudeCode && containsString(claudeFamilyAliases, strings.ToLower(strings.TrimSuffix(model, "[1m]"))) {
		return true
	}
	for _, item := range catalog.Models {
		if item.ID == model {
			return item.UnavailableReason == ""
		}
	}
	return false
}

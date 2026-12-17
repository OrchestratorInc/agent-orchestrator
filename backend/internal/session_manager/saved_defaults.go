package sessionmanager

import (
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

// withSavedModelDefault gives a new session the model (and effort) saved in
// Settings when nothing closer names one. Precedence, highest first: the
// request's own model, the project's role or base model, the standalone
// default (a session without a project on that agent), the agent's default
// model. A restored, forked, or moved session keeps the model it had. A saved
// model the saved catalog shows as unavailable is skipped, so the session
// starts on the agent's own default instead of failing.
func (m *Manager) withSavedModelDefault(ctx context.Context, cfg ports.SpawnConfig, project domain.ProjectConfig) ports.SpawnConfig {
	reader, ok := m.defaults.(SavedModelDefaults)
	if !ok || cfg.Harness == "" || cfg.AgentConfigResolved || cfg.Fork != nil || cfg.Transfer != nil ||
		strings.TrimSpace(cfg.AgentConfig.Model) != "" || strings.TrimSpace(cfg.AgentConfig.Mode) != "" {
		return cfg
	}
	base := effectiveAgentConfig(cfg.Harness, cfg.Kind, project)
	if base.Model != "" || base.DefaultModel || base.Mode != "" {
		return cfg
	}
	model, effort := "", ""
	if cfg.ProjectID == "" {
		if standalone := reader.StandaloneDefault(ctx); standalone.Agent == cfg.Harness {
			model, effort = standalone.Model, standalone.Effort
		}
	}
	if model == "" {
		saved := reader.HarnessDefault(ctx, cfg.Harness)
		model, effort = saved.DefaultModel, saved.DefaultEffort
	}
	if model == "" {
		return cfg
	}
	if !m.savedDefaultModelAvailable(ctx, cfg, model) {
		m.logger.Warn("spawn: default model from Settings is unavailable; using the agent's default",
			"harness", cfg.Harness, "model", model)
		return cfg
	}
	cfg.AgentConfig.Model = model
	cfg.ModelFromSettings = true
	// The project's effort, or one the request names, still wins.
	if effort != "" && !cfg.EffortOverride && strings.TrimSpace(cfg.AgentConfig.Effort) == "" && base.Effort == "" {
		cfg.AgentConfig.Effort = effort
	}
	return cfg
}

// savedDefaultModelAvailable reports whether a saved default model may be
// launched. Only proof counts against it: a model the harness rejects outright,
// one a fresh saved catalog leaves out, or one it marks unavailable. Without a
// usable catalog the agent CLI decides, as for any other model.
func (m *Manager) savedDefaultModelAvailable(ctx context.Context, cfg ports.SpawnConfig, model string) bool {
	if validateSpawnModel(cfg.Harness, model) != nil {
		return false
	}
	if m.modelCatalog == nil {
		return true
	}
	catalog, err := m.modelCatalog.Models(ctx, string(cfg.Harness), string(cfg.ProjectID), false)
	if err != nil || catalog.Stale || len(catalog.Models) == 0 || catalog.AllowCustom {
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

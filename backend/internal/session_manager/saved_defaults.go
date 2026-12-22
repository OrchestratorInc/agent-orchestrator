package sessionmanager

import (
	"cmp"
	"context"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

// SavedModelDefaults is the Settings reader for default models. The settings
// service implements it; a SessionModeDefaults without it applies none.
type SavedModelDefaults interface {
	HarnessDefault(ctx context.Context, agent domain.AgentHarness) domain.HarnessDefault
	StandaloneDefault(ctx context.Context) domain.StandaloneDefault
}

// withDefaultModel gives a new session a model and effort when neither the
// request nor the project names a model. This is the one place that orders
// them, highest first:
//
//  1. the request's own model or effort
//  2. the project's role or base config
//  3. for a worker an orchestrator starts on its own agent, what that
//     orchestrator runs now
//  4. the person's default in Settings (a session without a project reads the
//     standalone default first)
//  5. AO's own default (modeldefault), when the catalog shows it can run
//  6. the agent's default
//
// A project that names a model owns the effort that goes with it. A restored,
// forked, or moved session keeps what it had. A default that cannot run gives
// way to the next one, so the session starts instead of failing. Values taken
// from a default are marked, so one the launch check refuses is dropped while a
// refused value the request named still fails.
func (m *Manager) withDefaultModel(ctx context.Context, cfg ports.SpawnConfig, project domain.ProjectRecord) (ports.SpawnConfig, error) {
	// A spawn that names no agent runs the project role's.
	harness := effectiveHarness(cfg.Harness, cfg.Kind, project.Config)
	if harness == "" || cfg.AgentConfigResolved || cfg.Fork != nil || cfg.Transfer != nil ||
		strings.TrimSpace(cfg.AgentConfig.Model) != "" || strings.TrimSpace(cfg.AgentConfig.Mode) != "" {
		return cfg, nil
	}
	base := effectiveAgentConfig(harness, cfg.Kind, project.Config)
	if base.Model != "" || base.Mode != "" {
		return cfg, nil
	}
	inherited, ok, err := m.withOrchestratorModel(ctx, cfg, harness)
	if err != nil || ok {
		return inherited, err
	}
	return m.withSavedModelDefault(ctx, cfg, project), nil
}

// withOrchestratorModel gives a worker the model and effort its orchestrator
// runs now. The effort comes along even when the orchestrator has none, over a
// project effort that was chosen without a model.
func (m *Manager) withOrchestratorModel(ctx context.Context, cfg ports.SpawnConfig, harness domain.AgentHarness) (ports.SpawnConfig, bool, error) {
	if cfg.Kind != domain.KindWorker || cfg.ParentSessionID == "" {
		return cfg, false, nil
	}
	parent, found, err := m.store.GetSession(ctx, cfg.ParentSessionID)
	if err != nil {
		return cfg, false, errors.Errorf("load parent session %s: %w", cfg.ParentSessionID, err)
	}
	if !found || parent.Kind != domain.KindOrchestrator || parent.Harness != harness {
		return cfg, false, nil
	}
	running, err := m.parentSettings(ctx, parent)
	if err != nil {
		return cfg, false, err
	}
	model, effort := strings.TrimSpace(running.Model), strings.TrimSpace(running.ReasoningEffort)
	if model == "" || strings.EqualFold(model, "default") {
		return cfg, false, nil
	}
	if !m.inheritedModelRuns(ctx, cfg, harness, model) {
		m.logger.Warn("spawn: the orchestrator's model is unavailable; using the next default",
			"harness", harness, "model", model)
		return cfg, false, nil
	}
	cfg.AgentConfig.Model = model
	cfg.ModelFromSettings, cfg.ModelInherited = true, true
	if !cfg.EffortOverride && strings.TrimSpace(cfg.AgentConfig.Effort) == "" {
		if strings.EqualFold(effort, "default") {
			effort = ""
		}
		cfg.AgentConfig.Effort = effort
		cfg.EffortFromSettings, cfg.EffortOverride = effort != "", effort == ""
	}
	return cfg, true, nil
}

// inheritedModelRuns is false only when the harness rejects the model or the
// catalog marks it unavailable: the orchestrator already runs it, so a catalog
// that does not list it proves nothing.
func (m *Manager) inheritedModelRuns(ctx context.Context, cfg ports.SpawnConfig, harness domain.AgentHarness, model string) bool {
	if validateSpawnModel(harness, model) != nil {
		return false
	}
	if m.modelCatalog == nil {
		return true
	}
	catalog, err := m.modelCatalog.Models(ctx, string(harness), string(cfg.ProjectID), false)
	return err != nil || !slices.ContainsFunc(catalog.Models, func(item ports.AgentModelInfo) bool {
		return item.ID == model && item.UnavailableReason != ""
	})
}

// withSavedModelDefault applies the Settings default, else AO's own.
func (m *Manager) withSavedModelDefault(ctx context.Context, cfg ports.SpawnConfig, project domain.ProjectRecord) ports.SpawnConfig {
	reader, ok := m.defaults.(SavedModelDefaults)
	if !ok {
		return cfg
	}
	harness := effectiveHarness(cfg.Harness, cfg.Kind, project.Config)
	base := effectiveAgentConfig(harness, cfg.Kind, project.Config)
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
			m.logger.Warn("spawn: default model from Settings is unavailable; using the next default",
				"harness", harness, "model", model)
			model, effort = "", ""
		}
	}
	if model == "" {
		if own := m.newSessionDefault(ctx, cfg, harness, project, saved.DisabledModels); own != nil {
			model, effort = own.Model, cmp.Or(effort, own.Effort)
		}
	}
	return applyDefault(cfg, base, model, effort)
}

// withDefaultAfterRefused applies the default that follows one the launch check
// refused: Settings, then AO's own, after an orchestrator's model, and AO's own
// after a Settings one.
func (m *Manager) withDefaultAfterRefused(ctx context.Context, cfg ports.SpawnConfig, config domain.ProjectConfig, refused string, inherited bool) ports.SpawnConfig {
	reader, ok := m.defaults.(SavedModelDefaults)
	if !ok {
		return cfg
	}
	project, err := m.loadProject(ctx, cfg.ProjectID)
	if err != nil {
		m.logger.Warn("spawn: could not load the project for its default model", "projectID", cfg.ProjectID, "error", err)
		return cfg
	}
	project.Config = config
	if inherited {
		return m.withSavedModelDefault(ctx, cfg, project)
	}
	harness := effectiveHarness(cfg.Harness, cfg.Kind, config)
	own := m.newSessionDefault(ctx, cfg, harness, project, reader.HarnessDefault(ctx, harness).DisabledModels)
	if own == nil || own.Model == refused {
		return cfg
	}
	return applyDefault(cfg, effectiveAgentConfig(harness, cfg.Kind, config), own.Model, own.Effort)
}

func applyDefault(cfg ports.SpawnConfig, base ports.AgentConfig, model, effort string) ports.SpawnConfig {
	if model != "" {
		cfg.AgentConfig.Model = model
		cfg.ModelFromSettings = true
	}
	if effort != "" && !cfg.EffortOverride && strings.TrimSpace(cfg.AgentConfig.Effort) == "" && base.Effort == "" {
		cfg.AgentConfig.Effort = effort
		cfg.EffortFromSettings = true
	}
	return cfg
}

// newSessionDefault is AO's own default when the catalog offers it and nothing
// the person or the repository set up says otherwise: the model is not switched
// off in Settings, and the project's own Claude settings or environment name none.
func (m *Manager) newSessionDefault(ctx context.Context, cfg ports.SpawnConfig, harness domain.AgentHarness, project domain.ProjectRecord, disabled []string) *ports.NewSessionModelDefault {
	if m.modelCatalog == nil {
		return nil
	}
	catalog, err := m.modelCatalog.Models(ctx, string(harness), string(cfg.ProjectID), false)
	if err != nil || catalog.NewSessionDefault == nil || slices.Contains(disabled, catalog.NewSessionDefault.Model) {
		return nil
	}
	if harness == domain.HarnessClaudeCode && project.Path != "" &&
		agentcreds.ResolveClaudeSettings(ctx, project.Path, project.Config.Env, agentcreds.ResolveOptions{}).Model != "" {
		return nil
	}
	return catalog.NewSessionDefault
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

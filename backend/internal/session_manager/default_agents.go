package sessionmanager

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// DefaultAgents resolves a project's roles the way a new session or review does.
func (m *Manager) DefaultAgents(ctx context.Context, id domain.ProjectID, cfg domain.ProjectConfig) domain.DefaultAgents {
	return domain.DefaultAgents{
		Worker:       m.defaultRoleAgent(ctx, id, domain.KindWorker, cfg),
		Orchestrator: m.defaultRoleAgent(ctx, id, domain.KindOrchestrator, cfg),
		Reviewer:     m.defaultReviewer(ctx, id, cfg),
	}
}

func (m *Manager) defaultRoleAgent(ctx context.Context, id domain.ProjectID, kind domain.SessionKind, cfg domain.ProjectConfig) domain.DefaultAgent {
	harness := effectiveHarness("", kind, cfg)
	if harness == "" {
		return domain.DefaultAgent{}
	}
	spawn := m.withSavedModelDefault(ctx, ports.SpawnConfig{ProjectID: id, Kind: kind, Harness: harness}, cfg)
	resolved, err := m.resolveDefaultAgent(ctx, spawn, cfg)
	out := domain.DefaultAgent{Agent: string(harness), Model: resolved.Model, Effort: resolved.Effort}
	if err != nil {
		out.Problem = err.Error()
	}
	role := roleOverride(kind, cfg).AgentConfig
	source := func(value, own, project string, fromSettings bool) string {
		switch {
		case value == "":
			return domain.DefaultSourceAgent
		case fromSettings:
			return domain.DefaultSourceSettings
		case value == own:
			return domain.DefaultSourceRole
		case value == project:
			return domain.DefaultSourceProject
		}
		return domain.DefaultSourceAgent
	}
	out.ModelSource = source(out.Model, role.Model, cfg.AgentConfig.Model, spawn.ModelFromSettings)
	out.EffortSource = source(out.Effort, role.Effort, cfg.AgentConfig.Effort, spawn.EffortFromSettings)
	return m.withAgentDefaults(ctx, out)
}

func (m *Manager) defaultReviewer(ctx context.Context, id domain.ProjectID, cfg domain.ProjectConfig) domain.DefaultAgent {
	var harness domain.ReviewerHarness
	var config domain.AgentConfig
	source := domain.DefaultSourceRole
	if len(cfg.Reviewers) > 0 {
		harness, config = cfg.Reviewers[0].Harness, cfg.Reviewers[0].AgentConfig
	} else if harness, config = cfg.DefaultWorkerReviewer(); harness != "" {
		source = domain.DefaultSourceWorker
	} else {
		harness = cfg.ResolveReviewerHarness(cfg.Worker.Harness)
	}
	out := domain.DefaultAgent{
		Agent: string(harness), Model: config.Model, ModelSource: source, Effort: config.Effort, EffortSource: source,
	}
	if err := m.checkReviewer(ctx, id, harness, config); err != nil {
		out.Problem = err.Error()
	}
	return m.withAgentDefaults(ctx, out)
}

// withAgentDefaults names the agent's own default model and effort where the
// saved catalog lists them.
func (m *Manager) withAgentDefaults(ctx context.Context, out domain.DefaultAgent) domain.DefaultAgent {
	if out.Model == "" {
		out.ModelSource = domain.DefaultSourceAgent
	}
	if out.Effort == "" {
		out.EffortSource = domain.DefaultSourceAgent
	}
	if m.modelCatalog == nil || (out.Model != "" && out.Effort != "") {
		return out
	}
	catalog, err := m.modelCatalog.Models(ctx, out.Agent, "", false)
	if err != nil {
		return out
	}
	for _, item := range catalog.Models {
		if item.ID == out.Model || (out.Model == "" && item.IsDefault) {
			out.Model = item.ID
			if out.Effort == "" {
				out.Effort = item.DefaultEffort
			}
			break
		}
	}
	return out
}

func (m *Manager) resolveDefaultAgent(ctx context.Context, spawn ports.SpawnConfig, cfg domain.ProjectConfig) (ports.AgentConfig, error) {
	unvalidated := applySpawnAgentConfig(effectiveAgentConfig(spawn.Harness, spawn.Kind, cfg), spawn.AgentConfig)
	if err := validateSpawnModel(spawn.Harness, unvalidated.Model); err != nil {
		return unvalidated, errors.Errorf("%w: %s", ErrUnsupportedModel, err.Error())
	}
	spawn.RequestedMode = m.resolveSessionMode(ctx, spawn.Kind, spawn.RequestedMode)
	resolved, err := m.resolveAgentConfig(ctx, spawn, cfg)
	if err != nil {
		return unvalidated, err
	}
	return resolved, nil
}

// CheckDefaultAgents refuses a role whose agent, model or effort next changes to
// one a session could not start on, or that the settings page does not offer.
func (m *Manager) CheckDefaultAgents(ctx context.Context, id domain.ProjectID, saved, next domain.ProjectConfig) error {
	type choice struct {
		agent, model, effort string
		agentsOwnModel       bool
	}
	chosen := func(agent string, config domain.AgentConfig) choice {
		return choice{agent, config.Model, config.Effort, config.DefaultModel}
	}
	for _, kind := range []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator} {
		harness := effectiveHarness("", kind, next)
		was := effectiveAgentConfig(effectiveHarness("", kind, saved), kind, saved)
		now := effectiveAgentConfig(harness, kind, next)
		if harness == "" || chosen(string(harness), now) == chosen(string(effectiveHarness("", kind, saved)), was) {
			continue
		}
		spawn := m.withSavedModelDefault(ctx, ports.SpawnConfig{ProjectID: id, Kind: kind, Harness: harness}, next)
		if effort := strings.TrimSpace(roleOverride(kind, next).AgentConfig.Effort); effort != "" {
			spawn.AgentConfig.Effort, spawn.EffortOverride = effort, true
		}
		old := m.oldCatalog(ctx, harness)
		_, err := m.resolveDefaultAgent(ctx, spawn, next)
		if err == nil {
			err = m.checkModelOffered(ctx, string(harness), now.Model)
		}
		if m.refusedDefault(ctx, spawn, now.Model, old, err) {
			return errors.Errorf("%s: %w", roleConfigName(kind), err)
		}
	}
	if len(next.Reviewers) == 0 {
		return nil
	}
	reviewer := next.Reviewers[0]
	if len(saved.Reviewers) > 0 && chosen(string(reviewer.Harness), reviewer.AgentConfig) ==
		chosen(string(saved.Reviewers[0].Harness), saved.Reviewers[0].AgentConfig) {
		return nil
	}
	spawn := reviewerSpawn(id, reviewer.Harness, reviewer.AgentConfig)
	old := m.oldCatalog(ctx, spawn.Harness)
	if err := m.checkReviewer(ctx, id, reviewer.Harness, reviewer.AgentConfig); m.refusedDefault(ctx, spawn, reviewer.AgentConfig.Model, old, err) {
		return errors.Errorf("reviewer: %w", err)
	}
	return nil
}

func reviewerSpawn(id domain.ProjectID, reviewer domain.ReviewerHarness, config domain.AgentConfig) ports.SpawnConfig {
	return ports.SpawnConfig{
		ProjectID: id, Kind: domain.KindWorker, Harness: domain.AgentHarness(reviewer), RequestedMode: domain.SessionModeChat,
		AgentConfig: ports.AgentConfig{Model: config.Model, Effort: config.Effort}, EffortOverride: config.Effort != "",
	}
}

func (m *Manager) checkReviewer(ctx context.Context, id domain.ProjectID, reviewer domain.ReviewerHarness, config domain.AgentConfig) error {
	if _, err := m.resolveDefaultAgent(ctx, reviewerSpawn(id, reviewer, config), domain.ProjectConfig{}); err != nil {
		return err
	}
	return m.checkModelOffered(ctx, string(reviewer), config.Model)
}

// checkModelOffered refuses a model a fresh catalog does not list, for an agent that takes no typed model.
func (m *Manager) checkModelOffered(ctx context.Context, agent, model string) error {
	if m.modelCatalog == nil || model == "" {
		return nil
	}
	catalog, err := m.modelCatalog.Models(ctx, agent, "", false)
	if err != nil || catalog.CustomModelEntry != ports.CustomModelEntryNone || !freshModelCatalog(catalog) {
		return nil //nolint:nilerr // an unreadable catalog proves nothing about the model
	}
	for _, item := range catalog.Models {
		if strings.EqualFold(item.ID, model) {
			return nil
		}
	}
	return errors.Errorf("%w: model %q is not offered by agent %q", ErrUnsupportedModel, model, agent)
}

// oldCatalog reports a saved catalog too old to prove that a choice cannot run.
// Read it before the check: a refresh can finish while the check runs.
func (m *Manager) oldCatalog(ctx context.Context, harness domain.AgentHarness) bool {
	if m.modelCatalog == nil {
		return false
	}
	catalog, err := m.modelCatalog.Models(ctx, string(harness), "", false)
	return err == nil && len(catalog.Models) > 0 && !freshModelCatalog(catalog)
}

// refusedDefault reports proof that a choice cannot run: a rule of the agent
// itself, or a catalog that is not old.
func (m *Manager) refusedDefault(ctx context.Context, spawn ports.SpawnConfig, model string, old bool, err error) bool {
	if !errors.Is(err, ErrUnsupportedModel) && !errors.Is(err, ports.ErrUnsupportedEffort) {
		return false
	}
	return !old || spawn.Harness == domain.HarnessKiro || validateSpawnModel(spawn.Harness, model) != nil ||
		(spawn.EffortOverride && (CheckEffortOffline(spawn.Harness, spawn.AgentConfig.Effort) != nil ||
			!harnessTakesEffortInMode(spawn.Harness, m.resolveSessionMode(ctx, spawn.Kind, spawn.RequestedMode))))
}

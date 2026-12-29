package sessionmanager

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ResolveNamedConfig checks a model or effort someone named for a launch that
// is not a session of its own (a review pass) against the catalog and rules a
// spawn uses, without starting anything. Unlike a spawn it never substitutes:
// a named choice the launch cannot run on is an error. An effort that was not
// named is dropped when the model lacks it.
func (m *Manager) ResolveNamedConfig(ctx context.Context, projectID domain.ProjectID, harness domain.AgentHarness, mode domain.SessionMode, config, named ports.AgentConfig) (ports.AgentConfig, error) {
	if named.Mode != "" {
		if modelcatalog.Base(string(harness)).SelectionMode != ports.ModelSelectionModeList {
			return config, errors.Errorf("%w: %s has no modes; name a model instead", ErrUnsupportedModel, harness)
		}
		if named.Model != "" && !strings.EqualFold(named.Model, named.Mode) {
			return config, errors.Errorf("%w: %s takes one of model %q and mode %q, not both", ErrUnsupportedModel, harness, named.Model, named.Mode)
		}
	}
	model := strings.TrimSpace(config.Model)
	if err := validateSpawnModel(harness, model); err != nil {
		return config, errors.Errorf("%w: %s", ErrUnsupportedModel, err.Error())
	}
	if err := m.refuseUnlistedModel(ctx, projectID, harness, model); err != nil {
		return config, err
	}
	project, err := m.loadProject(ctx, projectID)
	if err != nil {
		return config, err
	}
	// Only the caller's config applies: these are the defaults of sessions.
	project.Config.AgentConfig = domain.AgentConfig{}
	project.Config.Worker.AgentConfig = domain.AgentConfig{}
	spawn := ports.SpawnConfig{
		ProjectID: projectID, Kind: domain.KindWorker, Harness: harness, RequestedMode: mode,
		EffortOverride: true, EffortFromSettings: strings.TrimSpace(named.Effort) == "", AgentConfig: ports.AgentConfig{Model: model, Effort: config.Effort},
	}
	resolved, err := m.resolveAgentConfigOnce(ctx, spawn, project.Config)
	if err != nil && strings.TrimSpace(named.Effort) == "" && errors.Is(err, ports.ErrUnsupportedEffort) {
		spawn.AgentConfig.Effort = ""
		resolved, err = m.resolveAgentConfigOnce(ctx, spawn, project.Config)
	}
	if err != nil {
		return config, err
	}
	config.Model, config.Effort = resolved.Model, resolved.Effort
	return normalizeAgentConfigForHarness(harness, config), nil
}

// refuseUnlistedModel refuses a model a current saved catalog does not list,
// for an agent whose catalog is the whole choice. A stale or missing catalog
// proves nothing, so the agent decides, as it does for a spawn.
func (m *Manager) refuseUnlistedModel(ctx context.Context, projectID domain.ProjectID, harness domain.AgentHarness, model string) error {
	if model == "" || m.modelCatalog == nil {
		return nil
	}
	catalog, err := m.modelCatalog.Models(ctx, string(harness), string(projectID), false)
	if err != nil || catalog.Stale || catalog.CustomModelEntry != ports.CustomModelEntryNone || catalog.AllowCustom ||
		len(catalog.Models) == 0 || (catalog.RefreshState != "" && catalog.RefreshState != "idle") {
		return nil //nolint:nilerr // an unreadable catalog leaves the choice to the agent
	}
	for _, item := range catalog.Models {
		if strings.EqualFold(item.ID, model) {
			return nil
		}
	}
	if ports.ListedModel(catalog, model) != nil {
		return nil
	}
	m.refreshModelCatalogInBackground(harness, projectID)
	return errors.Errorf("%w: model %q is not in %s's model list; run `ao agent models %s` to see it", ErrUnsupportedModel, model, harness, harness)
}

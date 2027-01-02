package project

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// DefaultAgentsResolver is the session manager's view of a project's roles.
type DefaultAgentsResolver interface {
	DefaultAgents(ctx context.Context, id domain.ProjectID, cfg domain.ProjectConfig) domain.DefaultAgents
	CheckDefaultAgents(ctx context.Context, id domain.ProjectID, saved, next domain.ProjectConfig) error
}

// DefaultAgents returns what the project's next worker, orchestrator and review run on.
func (m *Service) DefaultAgents(ctx context.Context, id domain.ProjectID) (domain.DefaultAgents, error) {
	if err := validateProjectID(id); err != nil {
		return domain.DefaultAgents{}, err
	}
	if m.defaultAgents == nil {
		return domain.DefaultAgents{}, apierr.Unavailable("DEFAULT_AGENTS_UNAVAILABLE", "Default agents are unavailable")
	}
	row, ok, err := m.store.GetProject(ctx, string(id))
	if err != nil {
		return domain.DefaultAgents{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return domain.DefaultAgents{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	return m.defaultAgents.DefaultAgents(ctx, id, row.Config), nil
}

func (m *Service) checkDefaultAgents(ctx context.Context, row domain.ProjectRecord, next domain.ProjectConfig) error {
	if m.defaultAgents == nil {
		return nil
	}
	if err := m.defaultAgents.CheckDefaultAgents(ctx, domain.ProjectID(row.ID), row.Config, next); err != nil {
		return apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
	}
	return nil
}

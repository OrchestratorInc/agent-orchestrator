package project

import (
	"context"
	"maps"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// refuseAgentAccessChange keeps an Orchestrator V2 agent from widening its own
// access through the config: permission modes, env, hook commands and whether it
// may approve pull requests are the user's. The rest of the config stays open to it. Callers hold addMu.
func (m *Service) refuseAgentAccessChange(ctx context.Context, id string, next domain.ProjectConfig) error {
	if caller.From(ctx) == "" || m.mode == nil {
		return nil
	}
	mode, err := m.mode(ctx)
	if err != nil {
		return apierr.Internal("ORCHESTRATOR_MODE_UNREADABLE", "Failed to read the orchestrator mode")
	}
	if mode.WithDefault() != domain.OrchestratorModeV2 {
		return nil
	}
	row, ok, err := m.store.GetProject(ctx, id)
	if err != nil {
		return apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if sameAccess(row.Config, next) {
		// Unreal Agent runs only bypassed, so choosing it for workers allows bypass.
		if next.Worker.Harness == domain.HarnessUnreal && row.Config.Worker.Harness != domain.HarnessUnreal {
			return apierr.Forbidden("ORCHESTRATOR_ACCESS_USER_ONLY",
				"Unreal Agent runs with permissions bypassed, so an agent cannot make it the worker agent in Orchestrator V2. Ask the user to change it in the app.")
		}
		return nil
	}
	return apierr.Forbidden("ORCHESTRATOR_ACCESS_USER_ONLY",
		"Permission modes, environment variables, hook commands and pull request approval are not available to agents in Orchestrator V2. Ask the user to change them in the app.")
}

func sameAccess(a, b domain.ProjectConfig) bool {
	return maps.Equal(a.Env, b.Env) &&
		slices.Equal(a.PostCreate, b.PostCreate) &&
		slices.Equal(a.PreRemove, b.PreRemove) &&
		a.OrchestratorMayApprove() == b.OrchestratorMayApprove() &&
		a.AgentConfig.Permissions == b.AgentConfig.Permissions &&
		a.Worker.AgentConfig.Permissions == b.Worker.AgentConfig.Permissions &&
		a.Orchestrator.AgentConfig.Permissions == b.Orchestrator.AgentConfig.Permissions &&
		maps.Equal(reviewerPermissions(a), reviewerPermissions(b))
}

func reviewerPermissions(c domain.ProjectConfig) map[domain.ReviewerHarness]domain.PermissionMode {
	modes := map[domain.ReviewerHarness]domain.PermissionMode{}
	for _, r := range c.Reviewers {
		if r.AgentConfig.Permissions != "" {
			modes[r.Harness] = r.AgentConfig.Permissions
		}
	}
	return modes
}

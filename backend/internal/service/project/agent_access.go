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
// access through the config: permission modes, env and hook commands are the
// user's. The rest of the config stays open to it. Callers hold addMu.
func (m *Service) refuseAgentAccessChange(ctx context.Context, id string, next domain.ProjectConfig) error {
	if caller.From(ctx) == "" {
		return nil
	}
	row, ok, err := m.store.GetProject(ctx, id)
	if err != nil {
		return apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if err := m.refuseDefaultAgentsChange(ctx, row, next); err != nil {
		return err
	}
	if limited, err := m.limitsCaller(ctx); err != nil || !limited {
		return err
	}
	if sameAccess(row.Config, next) {
		// Unreal Agent runs only bypassed, so choosing it for workers allows bypass.
		if next.Worker.Harness == domain.HarnessUnreal && row.Config.Worker.Harness != domain.HarnessUnreal {
			return apierr.Forbidden("ORCHESTRATOR_ACCESS_USER_ONLY",
				"Unreal Agent runs with permissions bypassed, so an agent cannot make it the worker agent in Orchestrator V2. Ask the user to change it in the app.")
		}
		return nil
	}
	return errAccessUserOnly
}

var errAccessUserOnly = apierr.Forbidden("ORCHESTRATOR_ACCESS_USER_ONLY",
	"Permission modes, environment variables and hook commands are not available to agents in Orchestrator V2. Ask the user to change them in the app.")

// limitsCaller reports whether the caller is an Orchestrator V2 agent, which can't change its own access.
func (m *Service) limitsCaller(ctx context.Context) (bool, error) {
	if caller.From(ctx) == "" || m.mode == nil {
		return false, nil
	}
	mode, err := m.mode(ctx)
	if err != nil {
		return false, apierr.Internal("ORCHESTRATOR_MODE_UNREADABLE", "Failed to read the orchestrator mode")
	}
	return mode.WithDefault() == domain.OrchestratorModeV2, nil
}

// refuseAgentReviewerReplacement keeps an Orchestrator V2 agent from dropping a permission mode saved for the reviewer
// of one of the project's workers, which naming one reviewer for all of them does.
func (m *Service) refuseAgentReviewerReplacement(ctx context.Context, id domain.ProjectID, prURLs []string) error {
	if limited, err := m.limitsCaller(ctx); err != nil || !limited {
		return err
	}
	saved, err := m.store.HasWorkerReviewerPermissions(ctx, id, prURLs)
	if err != nil {
		return apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load the project's reviewers")
	}
	if saved {
		return errAccessUserOnly
	}
	return nil
}

// refuseDefaultAgentsChange lets no session but the project's own orchestrator
// change which agent, model or effort its roles start on.
func (m *Service) refuseDefaultAgentsChange(ctx context.Context, row domain.ProjectRecord, next domain.ProjectConfig) error {
	if m.session == nil || slices.Equal(agentChoices(row.Config), agentChoices(next)) {
		return nil
	}
	session, ok, err := m.session(ctx, domain.SessionID(caller.From(ctx)))
	if err != nil {
		return apierr.Internal("SESSION_LOAD_FAILED", "Failed to load the calling session")
	}
	if ok && !session.IsTerminated && session.Kind == domain.KindOrchestrator && string(session.ProjectID) == row.ID {
		return nil
	}
	return apierr.Forbidden("DEFAULT_AGENTS_ORCHESTRATOR_ONLY",
		"Only the project's own orchestrator, or the user, changes its default agents, models and efforts. Ask the user to change them in the app.")
}

type agentChoice struct {
	agent, model, effort, mode string
	defaultModel               bool
}

func agentChoices(c domain.ProjectConfig) []agentChoice {
	choice := func(agent string, config domain.AgentConfig) agentChoice {
		return agentChoice{agent, config.Model, config.Effort, config.Mode, config.DefaultModel}
	}
	choices := make([]agentChoice, 0, 3+len(c.Reviewers))
	choices = append(choices, choice("", c.AgentConfig), choice(string(c.Worker.Harness), c.Worker.AgentConfig), choice(string(c.Orchestrator.Harness), c.Orchestrator.AgentConfig))
	for _, r := range c.Reviewers {
		choices = append(choices, choice(string(r.Harness), r.AgentConfig))
	}
	return choices
}

func sameAccess(a, b domain.ProjectConfig) bool {
	return maps.Equal(a.Env, b.Env) &&
		slices.Equal(a.PostCreate, b.PostCreate) &&
		slices.Equal(a.PreRemove, b.PreRemove) &&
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

package daemon

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/push"
	projectsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/project"
)

type pushOrchestratorSessions interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
}

type pushOrchestratorSettings interface {
	OrchestratorMode(ctx context.Context) domain.OrchestratorMode
}

type pushOrchestratorIdentities interface {
	Identity(ctx context.Context, id domain.ProjectID) (projectsvc.IdentityView, bool, error)
}

type pushOrchestrators struct {
	sessions   pushOrchestratorSessions
	settings   pushOrchestratorSettings
	identities pushOrchestratorIdentities
}

var _ push.Orchestrators = pushOrchestrators{}

func (p pushOrchestrators) OrchestratorMode(ctx context.Context) domain.OrchestratorMode {
	return p.settings.OrchestratorMode(ctx)
}

func (p pushOrchestrators) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	return p.sessions.GetSession(ctx, id)
}

func (p pushOrchestrators) OrchestratorIdentity(ctx context.Context, projectID domain.ProjectID) (push.Orchestrator, bool) {
	view, ok, err := p.identities.Identity(ctx, projectID)
	if err != nil || !ok || view.ChatUnsupported {
		return push.Orchestrator{}, false
	}
	return push.Orchestrator{ID: view.OrchestratorID, Name: view.Name, Look: view.Color}, true
}

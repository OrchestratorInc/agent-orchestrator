package push

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Orchestrator is a project's V2 orchestrator as the phone shows it; Look is its look token.
type Orchestrator struct {
	ID   string
	Name string
	Look string
}

// Orchestrators names the V2 orchestrator a notification belongs to. OrchestratorIdentity is false when V2 shows the project as a project.
type Orchestrators interface {
	OrchestratorMode(ctx context.Context) domain.OrchestratorMode
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	OrchestratorIdentity(ctx context.Context, projectID domain.ProjectID) (Orchestrator, bool)
}

type orchestratorOwner struct {
	Orchestrator
	sessionID domain.SessionID
}

// orchestratorFor is the V2 orchestrator whose session raised the notification or started the worker that did.
func orchestratorFor(ctx context.Context, src Orchestrators, rec domain.NotificationRecord) (orchestratorOwner, bool) {
	if src == nil || rec.SessionID == "" || src.OrchestratorMode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return orchestratorOwner{}, false
	}
	sess, found, err := src.GetSession(ctx, rec.SessionID)
	if err != nil || !found {
		return orchestratorOwner{}, false
	}
	owner := sess
	if sess.Kind != domain.KindOrchestrator {
		if sess.ParentSessionID == "" {
			return orchestratorOwner{}, false
		}
		parent, found, err := src.GetSession(ctx, sess.ParentSessionID)
		if err != nil || !found || parent.Kind != domain.KindOrchestrator || parent.IsTerminated {
			return orchestratorOwner{}, false
		}
		owner = parent
	}
	if owner.ProjectID == "" {
		return orchestratorOwner{}, false
	}
	identity, ok := src.OrchestratorIdentity(ctx, owner.ProjectID)
	if !ok || identity.Name == "" {
		return orchestratorOwner{}, false
	}
	return orchestratorOwner{Orchestrator: identity, sessionID: owner.ID}, true
}

func (o orchestratorOwner) apply(msg *Message) {
	msg.Data["orchestratorName"] = o.Name
	if o.Look != "" {
		msg.Data["orchestratorLook"] = o.Look
	}
	if o.ID != "" {
		msg.Data["orchestratorId"] = o.ID
	}
	msg.Data["ownerSessionId"] = string(o.sessionID)
	msg.MutableContent = true
}

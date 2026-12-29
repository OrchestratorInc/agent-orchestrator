package daemon

import (
	"cmp"
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
)

type orchestratorNotificationStore interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	PendingInteractions(ctx context.Context, id domain.SessionID) ([]domain.PendingInteraction, error)
}

type orchestratorNotificationSettings interface {
	OrchestratorMode(ctx context.Context) domain.OrchestratorMode
	OrchestratorNotifications(ctx context.Context) domain.OrchestratorNotifications
}

// orchestratorNotifications answers, for a V2 orchestrator's session, what its notifications need.
type orchestratorNotifications struct {
	store    orchestratorNotificationStore
	settings orchestratorNotificationSettings
}

func (o orchestratorNotifications) v2(ctx context.Context, rec domain.SessionRecord) bool {
	return rec.Kind == domain.KindOrchestrator && rec.ProjectID != "" && o.settings.OrchestratorMode(ctx).WithDefault() == domain.OrchestratorModeV2
}

func (o orchestratorNotifications) waiting(ctx context.Context, id, source domain.SessionID) (name string, asks domain.PendingInteraction, muted, ok bool) {
	rec, found, err := o.store.GetSession(ctx, id)
	if err != nil || !found {
		return "", domain.PendingInteraction{}, false, false
	}
	own := o.v2(ctx, rec)
	if pending, err := o.store.PendingInteractions(ctx, source); err == nil && len(pending) > 0 {
		asks = pending[len(pending)-1]
		if asks.Kind != domain.ActivityKindUserInput {
			if !own {
				asks.Summary = ""
			}
		} else if own || o.v2Worker(ctx, rec) {
			asks.Summary = orchestratorevent.QuestionLine(asks)
		} else {
			asks.Summary = domain.PlainText(asks.Summary)
		}
	}
	if !own {
		return cmp.Or(rec.DisplayName, string(rec.ID)), asks, false, asks.Summary != ""
	}
	project, _, err := o.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return "", domain.PendingInteraction{}, false, false
	}
	return cmp.Or(project.DisplayName, "Orchestrator"), asks, !o.settings.OrchestratorNotifications(ctx).NeedsYou, true
}

// v2Worker reports a worker whose questions reach its V2 orchestrator before the user.
func (o orchestratorNotifications) v2Worker(ctx context.Context, rec domain.SessionRecord) bool {
	return rec.Kind == domain.KindWorker && rec.ProjectID != "" && !rec.StartedByUser && o.settings.OrchestratorMode(ctx).WithDefault() == domain.OrchestratorModeV2
}

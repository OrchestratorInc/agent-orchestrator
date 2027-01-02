package daemon

import (
	"cmp"
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/orchestratorevent"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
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

func (o orchestratorNotifications) waiting(ctx context.Context, id, source domain.SessionID) (name, question string, muted, ok bool) {
	rec, found, err := o.store.GetSession(ctx, id)
	if err != nil || !found {
		return "", "", false, false
	}
	own := o.v2(ctx, rec)
	if pending, err := o.store.PendingInteractions(ctx, source); err == nil && len(pending) > 0 {
		last := pending[len(pending)-1]
		if last.Kind != domain.ActivityKindUserInput {
			if own {
				question = domain.NameSessionLinks(ctx, last.Summary, o.store.GetSession)
			}
		} else if own || o.v2Worker(ctx, rec) {
			question = orchestratorevent.QuestionLine(ctx, last, o.store.GetSession)
		} else {
			question = orchestratorv2.CleanAndNameSessionLinks(last.Summary, domain.SessionTitles(ctx, o.store.GetSession), domain.PlainText)
		}
	}
	if !own {
		return cmp.Or(rec.DisplayName, string(rec.ID)), question, false, question != ""
	}
	project, _, err := o.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return "", "", false, false
	}
	return cmp.Or(project.DisplayName, "Orchestrator"), question, !o.settings.OrchestratorNotifications(ctx).NeedsYou, true
}

// v2Worker reports a worker whose questions reach its V2 orchestrator before the user.
func (o orchestratorNotifications) v2Worker(ctx context.Context, rec domain.SessionRecord) bool {
	return rec.Kind == domain.KindWorker && rec.ProjectID != "" && !rec.StartedByUser && o.settings.OrchestratorMode(ctx).WithDefault() == domain.OrchestratorModeV2
}

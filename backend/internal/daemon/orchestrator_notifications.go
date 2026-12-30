package daemon

import (
	"cmp"
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/notify"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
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

func (o orchestratorNotifications) waiting(ctx context.Context, id, source domain.SessionID) (name, question string, ask domain.NotificationAsk, muted, ok bool) {
	rec, found, err := o.store.GetSession(ctx, id)
	if err != nil || !found {
		return "", "", domain.NotificationAsk{}, false, false
	}
	own := o.v2(ctx, rec)
	if pending, err := o.store.PendingInteractions(ctx, source); err == nil && len(pending) > 0 {
		last := pending[len(pending)-1]
		plain := func(text string) string {
			return orchestratorv2.CleanAndNameSessionLinks(text, domain.SessionTitles(ctx, o.store.GetSession), domain.PlainText)
		}
		workspace := rec.Metadata.WorkspacePath
		if asking, found, err := o.store.GetSession(ctx, source); err == nil && found {
			workspace = cmp.Or(asking.Metadata.WorkspacePath, workspace)
		}
		ask = notify.AskOf(last, source, workspace, plain)
		if last.Kind != domain.ActivityKindUserInput {
			if own {
				question = domain.NameSessionLinks(ctx, last.Summary, o.store.GetSession)
			}
		} else if own || o.v2Worker(ctx, rec) {
			question = orchestratorevent.QuestionLine(ctx, last, o.store.GetSession)
		} else {
			question = plain(last.Summary)
		}
	}
	if !own {
		return cmp.Or(rec.DisplayName, string(rec.ID)), question, ask, false, question != ""
	}
	project, _, err := o.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return "", "", domain.NotificationAsk{}, false, false
	}
	return cmp.Or(project.DisplayName, "Orchestrator"), question, ask, !o.settings.OrchestratorNotifications(ctx).NeedsYou, true
}

// v2Worker reports a worker whose questions reach its V2 orchestrator before the user.
func (o orchestratorNotifications) v2Worker(ctx context.Context, rec domain.SessionRecord) bool {
	return rec.Kind == domain.KindWorker && rec.ProjectID != "" && !rec.StartedByUser && o.settings.OrchestratorMode(ctx).WithDefault() == domain.OrchestratorModeV2
}

package daemon

import (
	"cmp"
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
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

func (o orchestratorNotifications) reply(ctx context.Context, rec domain.SessionRecord) (name string, muted, ok bool) {
	if rec.Kind != domain.KindOrchestrator || rec.ProjectID == "" || o.settings.OrchestratorMode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return "", false, false
	}
	project, _, err := o.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return "", false, false
	}
	return cmp.Or(project.DisplayName, "Orchestrator"), !o.settings.OrchestratorNotifications(ctx).NeedsYou, true
}

func (o orchestratorNotifications) waiting(ctx context.Context, id, source domain.SessionID) (name, question string, muted, ok bool) {
	rec, found, err := o.store.GetSession(ctx, id)
	if err != nil || !found {
		return "", "", false, false
	}
	name, muted, ok = o.reply(ctx, rec)
	if !ok {
		return "", "", false, false
	}
	if pending, err := o.store.PendingInteractions(ctx, source); err == nil && len(pending) > 0 {
		question = pending[len(pending)-1].Summary
	}
	return name, question, muted, true
}

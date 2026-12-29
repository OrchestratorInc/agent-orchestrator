package daemon

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type orchestratorAlertFake struct {
	kind    domain.SessionKind
	mode    domain.OrchestratorMode
	wants   domain.OrchestratorNotifications
	pending []domain.PendingInteraction
}

func (f orchestratorAlertFake) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	return domain.SessionRecord{ID: id, ProjectID: "storefront", Kind: f.kind}, true, nil
}

func (f orchestratorAlertFake) GetProject(context.Context, string) (domain.ProjectRecord, bool, error) {
	return domain.ProjectRecord{DisplayName: "Storefront"}, true, nil
}

func (f orchestratorAlertFake) PendingInteractions(context.Context, domain.SessionID) ([]domain.PendingInteraction, error) {
	return f.pending, nil
}

func (f orchestratorAlertFake) OrchestratorMode(context.Context) domain.OrchestratorMode {
	return f.mode
}

func (f orchestratorAlertFake) OrchestratorNotifications(context.Context) domain.OrchestratorNotifications {
	return f.wants
}

func TestOrchestratorWaitingNotificationNamesItAndItsQuestion(t *testing.T) {
	asks := []domain.PendingInteraction{{Summary: "Use Postgres?"}}
	on := domain.DefaultOrchestratorNotifications()
	for name, tc := range map[string]struct {
		fake      orchestratorAlertFake
		muted, ok bool
	}{
		"V2 orchestrator":         {orchestratorAlertFake{domain.KindOrchestrator, domain.OrchestratorModeV2, on, asks}, false, true},
		"V2 orchestrator, muted":  {orchestratorAlertFake{domain.KindOrchestrator, domain.OrchestratorModeV2, domain.OrchestratorNotifications{}, asks}, true, true},
		"V1 orchestrator":         {orchestratorAlertFake{domain.KindOrchestrator, domain.OrchestratorModeV1, on, asks}, false, false},
		"another agent's session": {orchestratorAlertFake{domain.KindWorker, domain.OrchestratorModeV2, on, asks}, false, false},
	} {
		name1, question, muted, ok := orchestratorNotifications{store: tc.fake, settings: tc.fake}.waiting(t.Context(), "s-1", "s-1")
		if muted != tc.muted || ok != tc.ok {
			t.Errorf("%s: muted %v ok %v", name, muted, ok)
		}
		if ok && (name1 != "Storefront" || question.Summary != "Use Postgres?") {
			t.Errorf("%s: name %q question %q", name, name1, question)
		}
	}
}

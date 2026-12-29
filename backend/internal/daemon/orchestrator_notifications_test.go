package daemon

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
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

func TestWorkerQuestionNotificationShowsOnlyAShortTitle(t *testing.T) {
	long := "The disk is full. " + strings.Repeat("Old build files take most of it. ", 40)
	for name, tc := range map[string]struct {
		questions []askuser.Question
		want      string
	}{
		"header":    {[]askuser.Question{{Question: long, Header: "Clear old build files?"}}, "Clear old build files?"},
		"no header": {[]askuser.Question{{Question: long, Options: []askuser.Option{{Label: "Delete"}, {Label: "Keep"}}}}, "The disk is full."},
		"several":   {[]askuser.Question{{Question: long, Header: "Disk is full"}, {Question: "Which?"}, {Question: "When?"}}, "Disk is full +2 more"},
	} {
		message, schema := askuser.Form(tc.questions)
		detail, err := json.Marshal(map[string]any{"schema": schema})
		if err != nil {
			t.Fatal(err)
		}
		fake := orchestratorAlertFake{kind: domain.KindWorker, mode: domain.OrchestratorModeV2, pending: []domain.PendingInteraction{{Kind: domain.ActivityKindUserInput, Summary: message, Detail: detail}}}
		if _, got, _, ok := (orchestratorNotifications{store: fake, settings: fake}).waiting(t.Context(), "s-1", "s-1"); !ok || got.Summary != tc.want {
			t.Errorf("%s: %q %v, want %q", name, got.Summary, ok, tc.want)
		}
	}
}

func TestOtherSessionsNotifyWithTheirQuestionButNeverAnApproval(t *testing.T) {
	message, schema := askuser.Form([]askuser.Question{{Question: "Which icon style should I use?\n\nPick **one** below.", Header: "Icon style"}})
	detail, err := json.Marshal(map[string]any{"schema": schema})
	if err != nil {
		t.Fatal(err)
	}
	line := "Which icon style should I use? Pick one below."
	for kind, want := range map[domain.ActivityKind]string{domain.ActivityKindUserInput: line, domain.ActivityKindApproval: ""} {
		fake := orchestratorAlertFake{kind: domain.KindWorker, mode: domain.OrchestratorModeV1, pending: []domain.PendingInteraction{{Kind: kind, Summary: message, Detail: detail}}}
		if _, got, _, ok := (orchestratorNotifications{store: fake, settings: fake}).waiting(t.Context(), "s-1", "s-1"); domain.NotificationLine(got.Summary) != want || ok != (want != "") {
			t.Errorf("%s: %q %v, want %q", kind, got.Summary, ok, want)
		}
	}
}

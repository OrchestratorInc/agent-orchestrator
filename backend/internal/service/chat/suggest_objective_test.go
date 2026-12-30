package chat_test

import (
	"context"
	"fmt"
	"log/slog"
	"sync/atomic"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type fakeSuggestions struct {
	saved     string
	prWatch   bool
	returned  int
	acceptErr error
}

func (f *fakeSuggestions) TakeObjectiveSuggestion(context.Context, domain.ProjectID, string) error {
	return nil
}

func (f *fakeSuggestions) ReturnObjectiveSuggestion(context.Context, domain.ProjectID) error {
	f.returned++
	return nil
}

func (f *fakeSuggestions) AcceptObjectiveSuggestion(_ context.Context, _ domain.ProjectID, objective string, prWatch bool) error {
	if f.acceptErr != nil {
		return f.acceptErr
	}
	f.saved, f.prWatch = objective, prWatch
	return nil
}

// Only the user's yes, or an objective they write themselves, is saved. PR watch comes only with the yes.
func TestSuggestedObjectiveIsSavedOnlyWhenTheUserAgrees(t *testing.T) {
	const objective = "Keep PRs moving to merge."
	for name, tc := range map[string]struct {
		response  ports.ChatInputResponse
		saved     string
		prWatch   bool
		tellAgent string
	}{
		"yes":       {ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0": "Yes, make it your objective"}}, objective, true, "Yes, make it your objective"},
		"no":        {ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0": "No, just focus on today"}}, "", false, "No, just focus on today"},
		"their own": {ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0_custom": " Only my own PRs "}}, "Only my own PRs", false, "Only my own PRs"},
		"skip":      {ports.ChatInputResponse{Action: ports.ChatInputActionCancel}, "", false, ""},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			record, _, err := h.st.GetSession(t.Context(), testSession)
			if err != nil {
				t.Fatal(err)
			}
			record.Kind = domain.KindOrchestrator
			if err := h.st.UpdateSession(t.Context(), record); err != nil {
				t.Fatal(err)
			}
			f := &fakeSuggestions{}
			h.svc.SetObjectiveSuggestions(f)
			if err := h.svc.SuggestObjective(t.Context(), testSession, objective, true); err != nil {
				t.Fatal(err)
			}
			shown := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Activities) == 1 })
			if f.saved != "" {
				t.Fatal("saved before the user answered")
			}
			err = h.ctrl.ResolveInput(t.Context(), shown.Activities[0].RequestID, tc.response)
			var told *ports.ChatInputAnswerMessage
			if errors.As(err, &told); (told != nil) != (tc.tellAgent != "") || (told != nil && told.Text != tc.tellAgent) {
				t.Fatalf("agent told %v (%v), want %q", told, err, tc.tellAgent)
			}
			if f.saved != tc.saved || f.prWatch != tc.prWatch || f.returned != 0 {
				t.Fatalf("suggestions = %+v", f)
			}
			h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
				return s.Activities[0].Status == domain.ActivityStatusResolved
			})
		})
	}
}

// A yes that could not be saved leaves the question open to answer again.
func TestSuggestedObjectiveStaysOpenWhenSavingFails(t *testing.T) {
	h := newHarness(t)
	record, _, err := h.st.GetSession(t.Context(), testSession)
	if err != nil {
		t.Fatal(err)
	}
	record.Kind = domain.KindWorker
	if err := h.st.UpdateSession(t.Context(), record); err != nil {
		t.Fatal(err)
	}
	f := &fakeSuggestions{acceptErr: errors.New("disk full")}
	h.svc.SetObjectiveSuggestions(f)
	if err := h.svc.SuggestObjective(t.Context(), testSession, "Keep CI green.", false); err == nil {
		t.Fatal("a worker suggested an objective")
	}
	record.Kind = domain.KindOrchestrator
	if err := h.st.UpdateSession(t.Context(), record); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.SuggestObjective(t.Context(), testSession, "Keep CI green.", false); err != nil {
		t.Fatal(err)
	}
	id := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Activities) == 1 }).Activities[0].RequestID
	yes := ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0": "Yes, make it your objective"}}
	var told *ports.ChatInputAnswerMessage
	if err := h.ctrl.ResolveInput(t.Context(), id, yes); err == nil || errors.As(err, &told) {
		t.Fatalf("failed save = %v", err)
	}
	f.acceptErr = nil
	if err := h.ctrl.ResolveInput(t.Context(), id, yes); !errors.As(err, &told) || f.saved != "Keep CI green." {
		t.Fatalf("second yes = %v, saved %q", err, f.saved)
	}
}

// A card left open across a daemon restart, as an update of the user's or another computer makes, still saves on yes.
func TestSuggestedObjectiveIsSavedAfterADaemonRestart(t *testing.T) {
	const objective = `Keep "main" green.`
	for _, prWatch := range []bool{false, true} {
		t.Run(fmt.Sprintf("prWatch=%v", prWatch), func(t *testing.T) {
			st := openStore(t)
			ctx := t.Context()
			record, _, err := st.GetSession(ctx, testSession)
			if err != nil {
				t.Fatal(err)
			}
			record.Kind = domain.KindOrchestrator
			if err := st.UpdateSession(ctx, record); err != nil {
				t.Fatal(err)
			}
			f := &fakeSuggestions{}
			var ids atomic.Int32
			start := func(conv ports.ChatConversation, providerConversationID string) (*chatsvc.Service, *chatsvc.Controller) {
				svc := chatsvc.New(chatsvc.Options{
					Store: st, Reader: fullSnapshotReader(st), Sessions: st, Activity: &recordingActivity{}, Drivers: fakeRegistry{driver: fakeDriver{conv: conv}},
					Log: slog.New(slog.DiscardHandler), NewID: func() string { return fmt.Sprintf("objective-%d", ids.Add(1)) },
				})
				svc.SetObjectiveSuggestions(f)
				t.Cleanup(func() { svc.StopAll(context.Background()) })
				controller, err := svc.Start(ctx, chatsvc.StartConfig{
					SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
					WorkspacePath: t.TempDir(), ProviderConversationID: providerConversationID,
				})
				if err != nil {
					t.Fatal(err)
				}
				return svc, controller
			}
			provider := newFakeConversation()
			first, controller := start(provider, "")
			if err := first.SuggestObjective(ctx, testSession, objective, prWatch); err != nil {
				t.Fatal(err)
			}
			card := awaitStoreSnapshot(t, st, controller.ConversationID(), func(s store.ConversationSnapshot) bool { return len(s.Activities) == 1 }).Activities[0]
			first.StopAll(ctx)
			if record, _, err = st.GetSession(ctx, testSession); err != nil {
				t.Fatal(err)
			}
			record.Metadata.ProviderConversationID = provider.ProviderConversationID()
			if err := st.UpdateSession(ctx, record); err != nil {
				t.Fatal(err)
			}

			_, controller = start(&liveReconnectedConversation{&nativeHistoryConversation{fakeConversation: newFakeConversation()}}, provider.ProviderConversationID())
			yes := ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0": "Yes, make it your objective"}}
			var told *ports.ChatInputAnswerMessage
			if err := controller.ResolveInput(ctx, card.RequestID, yes); !errors.As(err, &told) || f.saved != objective || f.prWatch != prWatch {
				t.Fatalf("yes after the restart = %v, suggestions %+v", err, f)
			}
		})
	}
}

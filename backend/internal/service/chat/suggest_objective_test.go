package chat_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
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

// Only the user's yes saves a suggested objective.
func TestSuggestedObjectiveIsSavedOnlyOnYes(t *testing.T) {
	const objective = "Keep PRs moving to merge."
	for name, tc := range map[string]struct {
		response  ports.ChatInputResponse
		saved     string
		tellAgent string
		returned  int
	}{
		"yes":         {ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0": "Yes, make it your objective"}}, objective, "Yes, make it your objective", 0},
		"no":          {ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0": "No, just focus on today"}}, "", "No, just focus on today", 0},
		"other words": {ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"question_0_custom": "Only my own PRs"}}, "", "Only my own PRs", 1},
		"skip":        {ports.ChatInputResponse{Action: ports.ChatInputActionCancel}, "", "", 0},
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
			if f.saved != tc.saved || f.prWatch != (tc.saved != "") || f.returned != tc.returned {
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

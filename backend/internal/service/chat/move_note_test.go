package chat_test

import (
	"context"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// The note runs in the other place as the user's message, so an orchestrator nobody has talked to moves without one.
func TestAnOrchestratorNobodyTalkedToMovesWithoutANote(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	rec, _, err := h.st.GetSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	note := func(kind domain.SessionKind, mode domain.SessionMode) string {
		t.Helper()
		rec.Kind, rec.Mode = kind, mode
		got, err := h.svc.MoveNote(ctx, rec, "Laptop", "", false, 0)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got := note(domain.KindOrchestrator, domain.SessionModeChat); got != "" {
		t.Errorf("an orchestrator nobody talked to has a note:\n%s", got)
	}
	// A worker's task, and what was said in a terminal, may not be among the turns.
	if note(domain.KindWorker, domain.SessionModeChat) == "" || note(domain.KindOrchestrator, domain.SessionModeTUI) == "" {
		t.Error("a worker or an orchestrator in the terminal has no note")
	}

	turn, err := h.ctrl.Send(ctx, ports.ChatUserMessage{Text: "remember the code word heron", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.ProviderTurnID},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderItemID: "answer", ProviderEventID: "answer", Text: "Noted: heron."},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, ProviderEventID: "done", TurnState: domain.TurnStateCompleted},
	)
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	if got := note(domain.KindOrchestrator, domain.SessionModeChat); !strings.Contains(got, "Noted: heron.") {
		t.Errorf("the note leaves out what was said:\n%s", got)
	}
}

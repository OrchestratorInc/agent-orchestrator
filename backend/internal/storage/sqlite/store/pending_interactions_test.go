package store_test

import (
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestPendingInteractionsFindsAnOrchestratorsQuestion(t *testing.T) {
	ctx := t.Context()
	s, session, conversation := seededChatConversation(t)
	project, err := s.CreateConversation(ctx, "conversation-project", domain.ConversationScopeProject, session.ProjectID, session.ID, testNow)
	if err != nil {
		t.Fatal(err)
	}
	for summary, in := range map[string]domain.ConversationRecord{"Session question?": conversation, "Orchestrator question?": project} {
		if err := s.UpsertActivity(ctx, in.ID, "", domain.ConversationActivity{
			ID: "ask-" + in.ID, Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending,
			Summary: summary, RequestID: "request-" + in.ID, ProviderItemID: "item-" + in.ID,
		}, testNow); err != nil {
			t.Fatal(err)
		}
	}
	pending, err := s.PendingInteractions(ctx, session.ID)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, item := range pending {
		got[item.Summary] = true
	}
	awaiting, err := s.ListSessionsAwaitingUser(ctx, []domain.SessionID{session.ID, "other"})
	if err != nil || len(awaiting) != 1 || !awaiting[session.ID] {
		t.Fatalf("awaiting = %v, %v, want only the asking session", awaiting, err)
	}
	events := func() (n int) {
		all, err := s.EventsAfter(ctx, 0, 1000)
		if err != nil {
			t.Fatal(err)
		}
		for _, event := range all {
			if event.SessionID == string(session.ID) && !strings.Contains(string(event.Payload), "conversationId") {
				n++
			}
		}
		return n
	}
	before := events()
	if err := s.ResolveApproval(ctx, project.ID, "request-"+project.ID, `{}`, testNow); err != nil {
		t.Fatal(err)
	}
	if got := events(); got != before+1 {
		t.Fatalf("the settled question emitted %d session changes, want 1", got-before)
	}
	if awaiting, err = s.ListSessionsAwaitingUser(ctx, []domain.SessionID{session.ID}); err != nil || len(awaiting) != 0 {
		t.Fatalf("awaiting after the answer = %v, %v, want none", awaiting, err)
	}
	if len(pending) != 2 || !got["Session question?"] || !got["Orchestrator question?"] {
		t.Fatalf("pending = %+v, want the session's and its project conversation's questions", pending)
	}
}

package store_test

import (
	"encoding/json"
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
	detail := map[string]json.RawMessage{"Orchestrator question?": json.RawMessage(`{"schema":{"secretRequest":{"reason":"To deploy."}}}`)}
	for summary, in := range map[string]domain.ConversationRecord{"Session question?": conversation, "Orchestrator question?": project} {
		if err := s.UpsertActivity(ctx, in.ID, "", domain.ConversationActivity{
			ID: "ask-" + in.ID, Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending,
			Summary: summary, RequestID: "request-" + in.ID, ProviderItemID: "item-" + in.ID, Detail: detail[summary],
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
		if item.Secret != (item.Summary == "Orchestrator question?") {
			t.Errorf("%s: secret = %t", item.Summary, item.Secret)
		}
	}
	if len(pending) != 2 || !got["Session question?"] || !got["Orchestrator question?"] {
		t.Fatalf("pending = %+v, want the session's and its project conversation's questions", pending)
	}
}

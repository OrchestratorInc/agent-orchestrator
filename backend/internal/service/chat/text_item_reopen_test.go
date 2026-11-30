package chat_test

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func assistantByItem(s store.ConversationSnapshot, itemID string) domain.ConversationMessage {
	for _, message := range s.Messages {
		if message.ProviderItemID == itemID {
			return message
		}
	}
	return domain.ConversationMessage{}
}

// The ACP driver completes a message or reasoning item as soon as the agent's
// next item starts, and opens it again when a late chunk reaches it. Each step
// lands on the same row with all of its text and a higher revision, which a
// client that re-reads only the rows that changed relies on.
func TestReopenedItemKeepsItsTextAndRaisesItsRevision(t *testing.T) {
	h := newHarnessForHarness(t, domain.HarnessClaudeCode)
	reasoning := func(kind ports.ChatEventKind, status domain.ActivityStatus, text string) ports.ChatEvent {
		return ports.ChatEvent{Kind: kind, ProviderTurnID: "pt-1", ProviderItemID: "msg_1",
			ActivityKind: domain.ActivityKindReasoning, ActivityStatus: status, Summary: "Reasoning", Text: text}
	}

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "pt-1"},
		reasoning(ports.ChatEventActivityStarted, domain.ActivityStatusRunning, ""),
		ports.ChatEvent{Kind: ports.ChatEventReasoningDelta, ProviderTurnID: "pt-1", ProviderItemID: "msg_1", Delta: "a"},
		reasoning(ports.ChatEventActivityCompleted, domain.ActivityStatusCompleted, "a"),
		ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: "pt-1", ProviderItemID: "msg_1", Delta: "b"},
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "pt-1", ProviderItemID: "msg_1", Text: "b"},
	)
	ended := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		message := assistantByItem(s, "msg_1")
		return message.Text == "b" && !message.Streaming
	})
	if activity := activityByItem(ended, "msg_1"); activity.Status != domain.ActivityStatusCompleted || activity.StreamedText != "a" {
		t.Fatalf("ended reasoning = %q %q, want completed \"a\"", activity.Status, activity.StreamedText)
	}

	// Late chunks, in the driver's order: the delta reaches the completed row
	// first, then reasoning reports running again; both rows stream on.
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventReasoningDelta, ProviderTurnID: "pt-1", ProviderItemID: "msg_1", Delta: "c"},
		reasoning(ports.ChatEventActivityStarted, domain.ActivityStatusRunning, ""),
		ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: "pt-1", ProviderItemID: "msg_1", Delta: "d"},
	)
	reopened := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return assistantByItem(s, "msg_1").Text == "bd" && activityByItem(s, "msg_1").StreamedText == "ac"
	})
	if message := assistantByItem(reopened, "msg_1"); !message.Streaming ||
		message.Revision <= assistantByItem(ended, "msg_1").Revision {
		t.Fatalf("reopened message streaming=%v revision %d, want streaming above %d",
			message.Streaming, message.Revision, assistantByItem(ended, "msg_1").Revision)
	}
	if activity := activityByItem(reopened, "msg_1"); activity.Status != domain.ActivityStatusRunning ||
		activity.Revision <= activityByItem(ended, "msg_1").Revision {
		t.Fatalf("reopened reasoning %q revision %d, want running above %d",
			activity.Status, activity.Revision, activityByItem(ended, "msg_1").Revision)
	}

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: "pt-1", ProviderItemID: "msg_1", Text: "bd"},
		reasoning(ports.ChatEventActivityCompleted, domain.ActivityStatusCompleted, "ac"),
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "pt-1", TurnState: domain.TurnStateCompleted},
	)
	settled := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return !assistantByItem(s, "msg_1").Streaming && activityByItem(s, "msg_1").Status == domain.ActivityStatusCompleted
	})
	message, activity := assistantByItem(settled, "msg_1"), activityByItem(settled, "msg_1")
	if message.Text != "bd" || activity.StreamedText != "ac" {
		t.Fatalf("settled text = %q and %q, want \"bd\" and \"ac\"", message.Text, activity.StreamedText)
	}
	if message.Revision <= assistantByItem(reopened, "msg_1").Revision ||
		activity.Revision <= activityByItem(reopened, "msg_1").Revision {
		t.Fatalf("settling did not raise the revisions: message %d, reasoning %d", message.Revision, activity.Revision)
	}
	if n := countActivities(settled, domain.ActivityKindReasoning); n != 1 {
		t.Fatalf("reasoning rows = %d, want 1", n)
	}
	assistants := 0
	for _, row := range settled.Messages {
		if row.Role == domain.MessageRoleAssistant {
			assistants++
		}
	}
	if assistants != 1 {
		t.Fatalf("assistant messages = %d, want 1", assistants)
	}
}

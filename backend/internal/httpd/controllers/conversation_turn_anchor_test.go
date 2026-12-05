package controllers

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Messages a switch released from a held queue sort just after its "Switched" row,
// in queue order and before whatever came after that row; other turns keep their place.
func TestReleasedTurnAnchorsPlaceHeldMessagesAfterTheirSwitchRow(t *testing.T) {
	turns := []domain.ConversationTurn{
		{ID: "done"},
		{ID: "limited", State: domain.TurnStateFailed},
		{ID: "held-1", ReleasedAfterSequence: 6},
		{ID: "held-2", ReleasedAfterSequence: 6},
		{ID: "sent-with-switch"},
	}
	anchors := releasedTurnAnchors(turns)
	if len(anchors) != 2 {
		t.Fatalf("anchors = %v, want only the two held messages", anchors)
	}
	first, second := anchors["held-1"], anchors["held-2"]
	if first == nil || second == nil {
		t.Fatalf("anchors = %v, want both held messages placed", anchors)
	}
	if !(6 < *first && *first < *second && *second < 7) {
		t.Fatalf("anchors = %v, %v; want 6 < held-1 < held-2 < 7", *first, *second)
	}
	again := releasedTurnAnchors(turns)
	if *again["held-1"] != *first || *again["held-2"] != *second {
		t.Fatalf("anchors moved between reads: %v, %v then %v, %v", *first, *second, *again["held-1"], *again["held-2"])
	}
}

func TestReleasedTurnAnchorsLeaveAnOrdinaryChatAlone(t *testing.T) {
	if anchors := releasedTurnAnchors([]domain.ConversationTurn{{ID: "a"}, {ID: "b"}}); anchors != nil {
		t.Fatalf("anchors = %v, want none", anchors)
	}
}

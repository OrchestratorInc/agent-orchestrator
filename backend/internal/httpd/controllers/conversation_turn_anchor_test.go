package controllers

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

// Messages a switch released from a held queue sort just after its "Switched" row, in
// queue order and before whatever came after that row; other turns keep their place.
func TestReleasedTurnAnchorPlacesHeldMessagesAfterTheirSwitchRow(t *testing.T) {
	a := domain.ConversationTurn{ID: "a", ReleasedAfterSequence: 6, ReleasedRank: 1}
	b := domain.ConversationTurn{ID: "b", ReleasedAfterSequence: 6, ReleasedRank: 2}
	c := domain.ConversationTurn{ID: "c", ReleasedAfterSequence: 6, ReleasedRank: 3}
	anchors := []*float64{releasedTurnAnchor(a), releasedTurnAnchor(b), releasedTurnAnchor(c)}
	for i, anchor := range anchors {
		if anchor == nil {
			t.Fatalf("released turn %d has no anchor", i)
		}
	}
	if !(6 < *anchors[0] && *anchors[0] < *anchors[1] && *anchors[1] < *anchors[2] && *anchors[2] < 7) {
		t.Fatalf("anchors = %v, %v, %v; want 6 < a < b < c < 7", *anchors[0], *anchors[1], *anchors[2])
	}
}

// A history page carries only the turns with rows in it, so a page may hold one turn
// of a released queue without the others. Its anchor must not depend on them: the
// older page holding only a, and the newer holding b and c, still merge as a, b, c.
func TestReleasedTurnAnchorIsTheSameOnEveryPage(t *testing.T) {
	a := domain.ConversationTurn{ID: "a", ReleasedAfterSequence: 6, ReleasedRank: 1}
	b := domain.ConversationTurn{ID: "b", ReleasedAfterSequence: 6, ReleasedRank: 2}
	c := domain.ConversationTurn{ID: "c", ReleasedAfterSequence: 6, ReleasedRank: 3}
	full := conversationSnapshotResponse(snapshotOfTurns(a, b, c))
	older := conversationSnapshotResponse(snapshotOfTurns(a))
	newer := conversationSnapshotResponse(snapshotOfTurns(b, c))
	paged := map[string]*float64{}
	for _, turn := range append(older.Turns, newer.Turns...) {
		paged[turn.ID] = turn.AnchorSequence
	}
	for _, turn := range full.Turns {
		if turn.AnchorSequence == nil || paged[turn.ID] == nil || *turn.AnchorSequence != *paged[turn.ID] {
			t.Fatalf("turn %s anchored at %v on the full read but %v on its page", turn.ID, turn.AnchorSequence, paged[turn.ID])
		}
	}
	if !(*paged["a"] < *paged["b"] && *paged["b"] < *paged["c"]) {
		t.Fatalf("merged pages order a=%v b=%v c=%v, want a < b < c", *paged["a"], *paged["b"], *paged["c"])
	}
}

func TestReleasedTurnAnchorLeavesAnOrdinaryTurnAlone(t *testing.T) {
	for _, turn := range []domain.ConversationTurn{
		{ID: "ordinary"},
		{ID: "no-rank", ReleasedAfterSequence: 6},
	} {
		if anchor := releasedTurnAnchor(turn); anchor != nil {
			t.Fatalf("turn %s anchored at %v, want none", turn.ID, *anchor)
		}
	}
}

func TestSnapshotNeverSendsAskToOlderClients(t *testing.T) {
	marker := domain.ConversationActivity{
		ID: "switch", Kind: domain.ActivityKindSystem,
		Detail: []byte(`{"event":"provider_switch","targetHarness":"claude-code","permissionMode":"default","chatPermissionMode":"ask"}`),
	}
	response := conversationSnapshotResponse(chatsvc.Snapshot{
		Conversation: domain.ConversationRecord{Settings: domain.ConversationSettings{ApprovalMode: domain.PermissionModeAsk}},
		Activities:   []domain.ConversationActivity{marker},
	})
	if response.Settings.ApprovalMode != "" || !response.Settings.ReadOnly {
		t.Fatalf("settings = %+v, want no approval mode and readOnly", response.Settings)
	}
	if got := response.Activities[0].Detail["chatPermissionMode"]; got != "default" {
		t.Fatalf("switch marker's chat mode = %v, want default", got)
	}
}

func snapshotOfTurns(turns ...domain.ConversationTurn) chatsvc.Snapshot {
	return chatsvc.Snapshot{Turns: turns}
}

// An answer recorded before its reaction is told apart only by when it began, often within the same second.
func TestSnapshotItemTimesKeepMillisecondsAndSortAsText(t *testing.T) {
	at := time.Date(2027, 1, 1, 9, 0, 0, 0, time.UTC)
	got := conversationSnapshotResponse(chatsvc.Snapshot{
		Messages: []domain.ConversationMessage{{ID: "answer", Sequence: 1, CreatedAt: at.Add(700 * time.Millisecond)}},
		Activities: []domain.ConversationActivity{{ID: "reaction", Sequence: 2, Kind: domain.ActivityKindSystem, CreatedAt: at,
			Detail: []byte(`{"event":"steer","sentAt":"2027-01-01T09:00:00.5Z"}`)}},
	})
	if answer, reaction := got.Messages[0].CreatedAt, got.Activities[0].CreatedAt; answer != "2027-01-01T09:00:00.700Z" || reaction != "2027-01-01T09:00:00.000Z" {
		t.Fatalf("createdAt = %q and %q", answer, reaction)
	}
	if sent := got.Activities[0].Detail["sentAt"]; sent != "2027-01-01T09:00:00.5Z" {
		t.Fatalf("sentAt = %v", sent)
	}
}

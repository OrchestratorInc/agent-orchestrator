package store_test

import (
	"context"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// The snapshot names the user's newest typed message even when it is far older
// than the page, skipping automation, other sessions' messages and queued prompts.
func TestConversationSnapshotCarriesTheLastUserRequest(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	at := histClock
	prompt := func(turnID, text string, origin domain.MessageOrigin, sender string, settle bool) {
		t.Helper()
		at = at.Add(time.Second)
		if _, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
			ID: turnID + "-prompt", Text: text, Origin: origin, SenderSessionID: sender, Continuation: turnID == "turn-continue",
		}, turnID, at); err != nil {
			t.Fatalf("append %s: %v", turnID, err)
		}
		if !settle {
			return
		}
		if err := s.BindTurnToProvider(ctx, turnID, "provider-"+turnID, at); err != nil {
			t.Fatalf("bind %s: %v", turnID, err)
		}
		if err := s.SettleTurn(ctx, conversation, "provider-"+turnID, domain.TurnStateCompleted, "", at); err != nil {
			t.Fatalf("settle %s: %v", turnID, err)
		}
	}
	lastRequest := func() *domain.ConversationLastRequest {
		t.Helper()
		page, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 2)
		if err != nil {
			t.Fatal(err)
		}
		return page.LastRequest
	}

	prompt("turn-brief", "Build the pinned header", domain.MessageOriginHuman, "", true)
	for i, turnID := range []string{"turn-ci-1", "turn-ci-2", "turn-ci-3"} {
		seedToolTurn(t, s, conversation, session, turnID, 1, at.Add(time.Duration(i+1)*time.Second))
	}
	at = at.Add(10 * time.Second)
	prompt("turn-peer", "From another session", domain.MessageOriginHuman, "peer-session", true)
	if got := lastRequest(); got == nil || got.ID != "turn-brief-prompt" || got.Kind != "message" || !got.Opening {
		t.Fatalf("last request = %+v, want the opening brief", got)
	}

	prompt("turn-user", "Now make it collapsible", domain.MessageOriginHuman, "", true)
	prompt("turn-continue", "Continue", domain.MessageOriginHuman, "", true)
	prompt("turn-queued", "Still waiting in the queue", domain.MessageOriginHuman, "", false)
	got := lastRequest()
	if got == nil || got.ID != "turn-user-prompt" || got.Text != "Now make it collapsible" || got.Opening {
		t.Fatalf("last request = %+v, want the newest typed message", got)
	}

	at = at.Add(time.Second)
	if _, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "turn-steered-prompt", Text: "Fix the e2e flake", Origin: domain.MessageOriginAutomation,
	}, "turn-steered", at); err != nil {
		t.Fatal(err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-steered", "provider-turn-steered", at); err != nil {
		t.Fatal(err)
	}
	for _, steer := range []struct{ id, detail string }{
		{"steer-mine", `{"event":"steer","text":"Also run the full suite","origin":"human"}`},
		{"steer-peer", `{"event":"steer","text":"Peer guidance","origin":"human","senderSessionId":"peer-session"}`},
		{"system-plain", "not json"},
		{"steer-continue-flag", `{"event":"steer","text":"Continue from where you stopped.","origin":"human","continuation":true}`},
		{"steer-continue-source", `{"event":"steer","text":"Continue from where you stopped.","origin":"human","sourceTurnId":"turn-continue"}`},
	} {
		at = at.Add(time.Second)
		if err := s.UpsertActivity(ctx, conversation, "provider-turn-steered", domain.ConversationActivity{
			ID: steer.id, Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted, Summary: "steer",
			Detail: []byte(steer.detail), ProviderItemID: "steer:" + steer.id,
		}, at); err != nil {
			t.Fatalf("steer %s: %v", steer.id, err)
		}
	}
	if err := s.SettleTurn(ctx, conversation, "provider-turn-steered", domain.TurnStateCompleted, "", at); err != nil {
		t.Fatal(err)
	}
	seedToolTurn(t, s, conversation, session, "turn-ci-4", 1, at.Add(time.Second))
	got = lastRequest()
	if got == nil || got.ID != "steer-mine" || got.Kind != "steer" || got.Text != "Also run the full suite" || got.Opening {
		t.Fatalf("last request = %+v, want the user's own steer", got)
	}

	typed := strings.Repeat("x", 3990)
	prompt("turn-attached", typed+"\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-a1.png", domain.MessageOriginHuman, "", true)
	prompt("turn-attachment-only", "Attached files (read these files in the workspace):\n- .ao/attachments/attachment-b2.png", domain.MessageOriginHuman, "", true)
	got = lastRequest()
	if got == nil || got.ID != "turn-attached-prompt" || got.Text != typed || got.Truncated {
		t.Fatalf("last request = %+v, want the typed words without the attachment block or an attachment-only send", got)
	}
}

// A client that holds the history reads only the rows after its floor.
func TestConversationSnapshotRangeReadsOnlyTheTail(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	for i, turnID := range []string{"turn-1", "turn-2", "turn-3"} {
		seedToolTurn(t, s, conversation, session, turnID, 2, histClock.Add(time.Duration(i)*time.Second))
	}
	whole, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if whole.AfterSequence != 0 {
		t.Fatalf("whole page echoes afterSequence %d", whole.AfterSequence)
	}
	floor := whole.Messages[4].Sequence - 1 // turn-3 prompt

	tail, err := s.LoadConversationSnapshotRange(ctx, conversation, 0, floor, 10)
	if err != nil {
		t.Fatal(err)
	}
	if got := texts(tail.Messages); !reflect.DeepEqual(got, []string{"turn-3 prompt", "turn-3 reply"}) {
		t.Fatalf("tail messages = %v", got)
	}
	if len(tail.Activities) != 2 || tail.HasMoreBefore || tail.AfterSequence != floor ||
		!reflect.DeepEqual(turnIDs(tail.Turns), []string{"turn-3"}) {
		t.Fatalf("tail activities=%d hasMore=%v after=%d turns=%v", len(tail.Activities), tail.HasMoreBefore, tail.AfterSequence, turnIDs(tail.Turns))
	}

	// More rows than the limit after the floor: hasMoreBefore reports the gap.
	gap, err := s.LoadConversationSnapshotRange(ctx, conversation, 0, whole.Messages[0].Sequence, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !gap.HasMoreBefore || gap.OldestSequence <= whole.Messages[0].Sequence {
		t.Fatalf("gap cursor = (%d, %v), want a gap above %d", gap.OldestSequence, gap.HasMoreBefore, whole.Messages[0].Sequence)
	}

	// One row: what a client reads to show the whole output of one activity.
	activity := tail.Activities[0]
	one, err := s.LoadConversationSnapshotRange(ctx, conversation, activity.Sequence+1, activity.Sequence-1, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(one.Activities) != 1 || one.Activities[0].ID != activity.ID || len(one.Messages) != 0 {
		t.Fatalf("one-row read = %d activities, %d messages", len(one.Activities), len(one.Messages))
	}
	if len(one.Turns) != 1 || !one.Turns[0].HasEventPrompt || one.Turns[0].HasHumanPrompt {
		t.Fatalf("activity-only page lost its off-page automation prompt: %+v", one.Turns)
	}
}

// A page that stops short of an open question still carries it, so a client
// reading a short tail knows what the chat waits on; an answered one stays out.
func TestConversationSnapshotPageCarriesOlderOpenQuestions(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	at := histClock
	created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1", domain.ConversationMessage{
		ID: "ask-prompt", Text: "ask prompt", Origin: domain.MessageOriginAutomation,
	}, "turn-ask", at)
	if err != nil || !created {
		t.Fatalf("append prompt: created=%v err=%v", created, err)
	}
	if err := s.BindTurnToProvider(ctx, "turn-ask", "provider-turn-ask", at); err != nil {
		t.Fatal(err)
	}
	for _, question := range []domain.ConversationActivity{
		{ID: "answered", Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusCompleted, Summary: "Which one?", RequestID: "ao-ask-1"},
		{ID: "open", Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending, Summary: "Which library?", RequestID: "ao-ask-2"},
	} {
		if err := s.UpsertActivity(ctx, conversation, "provider-turn-ask", question, at); err != nil {
			t.Fatalf("question %s: %v", question.ID, err)
		}
	}
	if err := s.SettleTurn(ctx, conversation, "provider-turn-ask", domain.TurnStateCompleted, "", at); err != nil {
		t.Fatal(err)
	}
	for i, turnID := range []string{"turn-1", "turn-2", "turn-3"} {
		seedToolTurn(t, s, conversation, session, turnID, 1, at.Add(time.Duration(i+1)*time.Second))
	}

	tail, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !tail.HasMoreBefore || len(tail.OpenQuestions) != 1 || tail.OpenQuestions[0].ID != "open" || tail.OpenQuestions[0].Summary != "Which library?" {
		t.Fatalf("tail hasMore=%v openQuestions=%+v, want the open question", tail.HasMoreBefore, tail.OpenQuestions)
	}

	whole, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 50)
	if err != nil {
		t.Fatal(err)
	}
	if whole.HasMoreBefore || len(whole.OpenQuestions) != 0 {
		t.Fatalf("whole page hasMore=%v openQuestions=%d, want the question on the page itself", whole.HasMoreBefore, len(whole.OpenQuestions))
	}

	if _, err := s.RollbackTurns(ctx, conversation, "turn-ask", at.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	for i, turnID := range []string{"turn-4", "turn-5", "turn-6"} {
		seedToolTurn(t, s, conversation, session, turnID, 1, at.Add(time.Duration(i+2)*time.Minute))
	}
	rolledBack, err := s.LoadConversationSnapshotPage(ctx, conversation, 0, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !rolledBack.HasMoreBefore || len(rolledBack.OpenQuestions) != 0 {
		t.Fatalf("after rollback hasMore=%v openQuestions=%+v, want no rolled-back question", rolledBack.HasMoreBefore, rolledBack.OpenQuestions)
	}
}

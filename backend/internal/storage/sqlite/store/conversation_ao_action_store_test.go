package store_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestUpsertActivityPersistsAOActionOnMigratedStore(t *testing.T) {
	s, _, conversation := conversationFixture(t)
	ctx := context.Background()

	if err := s.UpsertActivity(ctx, conversation, "", domain.ConversationActivity{
		ID:             "act-command",
		Kind:           domain.ActivityKindCommand,
		Status:         domain.ActivityStatusCompleted,
		Summary:        "git status",
		ProviderItemID: "exec-1",
	}, histClock); err != nil {
		t.Fatalf("upsert command: %v", err)
	}
	activity := domain.ConversationActivity{
		ID:             "act-ao",
		Kind:           domain.ActivityKindAOAction,
		Status:         domain.ActivityStatusCompleted,
		Summary:        "Terminated an agent",
		Detail:         []byte(`{"action":"session.terminated"}`),
		ProviderItemID: "ao-action:session.terminated:mer-1:3",
	}
	if err := s.UpsertActivity(ctx, conversation, "", activity, histClock); err != nil {
		t.Fatalf("upsert ao_action: %v", err)
	}
	activity.Status = domain.ActivityStatusFailed
	activity.Summary = "Terminated an agent failed"
	if err := s.UpsertActivity(ctx, conversation, "", activity, histClock.Add(1)); err != nil {
		t.Fatalf("settle ao_action: %v", err)
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	var command, action int
	for _, item := range snapshot.Activities {
		switch item.Kind {
		case domain.ActivityKindCommand:
			command++
		case domain.ActivityKindAOAction:
			action++
			if item.Status != domain.ActivityStatusFailed || item.ProviderItemID != activity.ProviderItemID {
				t.Fatalf("settled activity = %+v", item)
			}
		}
	}
	if command != 1 || action != 1 {
		t.Fatalf("activities = %+v, want one command and one settled ao_action", snapshot.Activities)
	}
}

// A pull request claimed from the desktop belongs to no turn until the turn
// that opened it is known. A turn already set is never moved.
func TestAOActionJoinsATurnOnce(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	for _, turn := range []string{"a", "b"} {
		appendBranchPrompt(t, s, session, conversation, "generation-root", turn, "open a PR")
		if err := s.BindTurnToProvider(ctx, "turn-"+turn, "provider-turn-"+turn, testNow); err != nil {
			t.Fatalf("BindTurnToProvider: %v", err)
		}
	}
	activity := domain.ConversationActivity{
		ID: "act-pr", Kind: domain.ActivityKindAOAction, Status: domain.ActivityStatusCompleted,
		Summary: "Claimed a pull request", Detail: []byte(`{"action":"pull_request.claimed"}`), ProviderItemID: "ao-action:pull_request.claimed:7",
	}
	for _, step := range []struct{ providerTurn, want string }{{"", ""}, {"provider-turn-a", "turn-a"}, {"provider-turn-b", "turn-a"}} {
		if err := s.UpsertActivity(ctx, conversation.ID, step.providerTurn, activity, testNow); err != nil {
			t.Fatalf("upsert in %q: %v", step.providerTurn, err)
		}
		snapshot, err := s.LoadConversationSnapshot(ctx, conversation.ID)
		if err != nil {
			t.Fatalf("load snapshot: %v", err)
		}
		if len(snapshot.Activities) != 1 || snapshot.Activities[0].TurnID != step.want {
			t.Fatalf("after %q: activities = %+v, want one in turn %q", step.providerTurn, snapshot.Activities, step.want)
		}
	}
}

// The turn can be on a branch made by editing a message from before the action.
func TestAOActionMovesToItsTurnsBranch(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	seedBranchTurns(t, s, session, conversation)
	activity := domain.ConversationActivity{
		ID: "act-pr", Kind: domain.ActivityKindAOAction, Status: domain.ActivityStatusCompleted,
		Summary: "Claimed a pull request", Detail: []byte(`{"action":"pull_request.claimed"}`), ProviderItemID: "ao-action:pull_request.claimed:7",
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "", activity, testNow); err != nil {
		t.Fatalf("upsert outside a turn: %v", err)
	}
	child := domain.ConversationBranch{
		ID: "branch-edit", ConversationID: conversation.ID, SessionID: session.ID,
		ProviderConversationID: "thread-edit", ParentBranchID: conversation.ActiveBranchID,
		ForkAfterTurnID: "turn-1", ReplacedTurnID: "turn-2", ForkAfterSequence: 2,
	}
	if err := s.CreateConversationBranch(ctx, child, testNow); err != nil {
		t.Fatalf("CreateConversationBranch: %v", err)
	}
	activateTestBranch(t, s, session, conversation, child.ID, child.ProviderConversationID, "generation-edit")
	appendBranchPrompt(t, s, session, conversation, "generation-edit", "edited", "open a PR")
	if err := s.BindTurnToProvider(ctx, "turn-edited", "provider-turn-edited", testNow); err != nil {
		t.Fatalf("BindTurnToProvider: %v", err)
	}
	if err := s.UpsertActivity(ctx, conversation.ID, "provider-turn-edited", activity, testNow); err != nil {
		t.Fatalf("upsert in the edited turn: %v", err)
	}
	snapshot, err := s.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		t.Fatalf("load snapshot: %v", err)
	}
	if len(snapshot.Activities) != 1 || snapshot.Activities[0].TurnID != "turn-edited" {
		t.Fatalf("activities = %+v, want the action in the edited turn", snapshot.Activities)
	}
}

func TestRollbackKeepsAnAOActionsKey(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	appendBranchPrompt(t, s, session, conversation, "generation-root", "a", "spawn a helper")
	if err := s.BindTurnToProvider(ctx, "turn-a", "provider-turn-a", testNow); err != nil {
		t.Fatalf("BindTurnToProvider: %v", err)
	}
	spawned := "ao-action:session.spawned:child-1"
	for _, activity := range []domain.ConversationActivity{
		{ID: "act-spawn", Kind: domain.ActivityKindAOAction, Status: domain.ActivityStatusCompleted,
			Summary: "Spawned an agent", Detail: []byte(`{"action":"session.spawned"}`), ProviderItemID: spawned},
		{ID: "act-command", Kind: domain.ActivityKindCommand, Status: domain.ActivityStatusCompleted,
			Summary: "ls", ProviderItemID: "exec-1"},
	} {
		if err := s.UpsertActivity(ctx, conversation.ID, "provider-turn-a", activity, testNow); err != nil {
			t.Fatalf("upsert %s: %v", activity.ID, err)
		}
	}
	if _, err := s.RollbackTurns(ctx, conversation.ID, "turn-a", testNow); err != nil {
		t.Fatalf("RollbackTurns: %v", err)
	}

	// The child outlives the rollback, and terminating it finds the parent by
	// this key.
	parent, found, err := s.SessionForActivityProviderItem(ctx, spawned)
	if err != nil || !found || parent != session.ID {
		t.Fatalf("spawn parent = %q, found=%v, err=%v; want %q", parent, found, err, session.ID)
	}
	if _, found, err := s.SessionForActivityProviderItem(ctx, "exec-1"); err != nil || found {
		t.Fatalf("rolled-back provider item still keyed: found=%v, err=%v", found, err)
	}
}

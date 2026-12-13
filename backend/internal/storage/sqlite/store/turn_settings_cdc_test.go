package store_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A chat's settings and the agent's own options changed with no change_log
// row, so a phone or desktop with the chat open never heard of a change made
// elsewhere. Each now announces itself, flagged for the turn settings.
func TestTurnSettingsAndConfigOptionsChangesReachTheChangeLog(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "sync")
	rec := sampleRecord("sync")
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "sync-conversation", domain.ConversationScopeSession, "sync", session.ID, rec.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	before, err := s.EventsAfter(ctx, 0, 1000)
	if err != nil {
		t.Fatal(err)
	}
	cursor := int64(0)
	if len(before) > 0 {
		cursor = before[len(before)-1].Seq
	}
	flagged := func() []map[string]any {
		t.Helper()
		events, err := s.EventsAfter(ctx, cursor, 1000)
		if err != nil {
			t.Fatal(err)
		}
		var out []map[string]any
		for _, event := range events {
			cursor = event.Seq
			var payload map[string]any
			if err := json.Unmarshal([]byte(event.Payload), &payload); err != nil {
				t.Fatal(err)
			}
			if payload["turnSettings"] == true {
				out = append(out, payload)
			}
		}
		return out
	}

	settings := domain.ConversationSettings{Model: "opus", ApprovalMode: domain.PermissionMode("auto")}
	if err := s.SetConversationSettings(ctx, conversation.ID, settings, rec.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	if got := flagged(); len(got) != 1 || got[0]["conversationId"] != conversation.ID || got[0]["sessionId"] != string(session.ID) {
		t.Fatalf("a settings change logged %v, want one turnSettings event for the conversation", got)
	}
	// The same settings saved again change nothing and announce nothing.
	if err := s.SetConversationSettings(ctx, conversation.ID, settings, rec.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	if got := flagged(); len(got) != 0 {
		t.Fatalf("unchanged settings logged %v, want nothing", got)
	}
	// The agent's own options live in memory: noting a change announces it.
	if err := s.NoteConfigOptionsChanged(ctx, conversation.ID, rec.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	if got := flagged(); len(got) != 1 || got[0]["conversationId"] != conversation.ID {
		t.Fatalf("an options change logged %v, want one turnSettings event", got)
	}
	// A reviewer's chat has no session of its own: it is announced for its review.
	review := domain.Review{ID: "sync-review", SessionID: session.ID, ProjectID: session.ProjectID, Harness: domain.ReviewerCodex, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt}
	if err := s.UpsertReview(ctx, review); err != nil {
		t.Fatal(err)
	}
	reviewer, err := s.CreateReviewConversation(ctx, "sync-review-conversation", review.ID, session.ProjectID, session.ID, rec.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	flagged()
	if err := s.SetConversationSettings(ctx, reviewer.ID, settings, rec.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	if got := flagged(); len(got) != 1 || got[0]["conversationId"] != reviewer.ID || got[0]["reviewId"] != review.ID {
		t.Fatalf("a reviewer's settings change logged %v, want one turnSettings event for the review", got)
	}
}

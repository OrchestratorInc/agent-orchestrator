package store_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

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
	if err := s.SetConversationSettings(ctx, conversation.ID, settings, rec.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	if got := flagged(); len(got) != 0 {
		t.Fatalf("unchanged settings logged %v, want nothing", got)
	}
	if err := s.NoteConfigOptionsChanged(ctx, conversation.ID, rec.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	if got := flagged(); len(got) != 1 || got[0]["conversationId"] != conversation.ID {
		t.Fatalf("an options change logged %v, want one turnSettings event", got)
	}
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

func TestTurnArtifactChangesReachTheChangeLog(t *testing.T) {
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
	if err := s.AdoptProviderTurn(ctx, conversation.ID, session.ID, "generation-1", "turn-1", "provider-1", time.Now()); err != nil {
		t.Fatal(err)
	}
	flagged := func() (count int) {
		t.Helper()
		events, err := s.EventsAfter(ctx, 0, 1000)
		if err != nil {
			t.Fatal(err)
		}
		for _, event := range events {
			var payload map[string]any
			if err := json.Unmarshal([]byte(event.Payload), &payload); err != nil {
				t.Fatal(err)
			}
			if payload["artifacts"] == true {
				count++
				if payload["conversationId"] != conversation.ID || payload["sessionId"] != string(session.ID) {
					t.Fatalf("event names %v, want conversation %s of session %s", payload, conversation.ID, session.ID)
				}
			}
		}
		return count
	}
	artifacts := []domain.ConversationTurnArtifact{{Path: "report.html", Status: domain.TurnArtifactAdded}}
	for _, want := range []int{1, 1} {
		if found, err := s.SetTurnArtifacts(ctx, conversation.ID, "provider-1", artifacts); err != nil || !found {
			t.Fatalf("SetTurnArtifacts: found=%v err=%v", found, err)
		}
		if got := flagged(); got != want {
			t.Fatalf("artifact events = %d, want %d: one per change to the list", got, want)
		}
	}
}

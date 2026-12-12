package daemon

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// sessionChanges wakes a resting loop for each session created or updated,
// coalesced, and ignores every other event.
func TestSessionChangesSignalsSessionEventsCoalesced(t *testing.T) {
	bcast := cdc.NewBroadcaster()
	signal := (&cdcPipeline{Broadcaster: bcast}).sessionChanges()

	bcast.Publish(cdc.Event{Type: cdc.EventPRUpdated})
	select {
	case <-signal:
		t.Fatal("a PR event signalled a session change")
	default:
	}

	bcast.Publish(cdc.Event{Type: cdc.EventSessionCreated})
	bcast.Publish(cdc.Event{Type: cdc.EventSessionUpdated})
	select {
	case <-signal:
	default:
		t.Fatal("session events did not signal")
	}
	select {
	case <-signal:
		t.Fatal("two session events signalled twice; want one coalesced signal")
	default:
	}

	bcast.Publish(cdc.Event{Type: cdc.EventSessionUpdated})
	select {
	case <-signal:
	default:
		t.Fatal("a session update after the signal was read did not signal again")
	}
}

func TestPreviewChangesDuringChat(t *testing.T) {
	ctx := t.Context()
	s := sqlitetest.MustOpen(t)
	now := time.Now().UTC()
	if err := s.UpsertProject(ctx, domain.ProjectRecord{ID: "p", Path: t.TempDir(), RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	session, err := s.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Activity:  domain.Activity{State: domain.ActivityActive, LastActivityAt: now},
		CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	conv, err := s.CreateConversation(ctx, "c", domain.ConversationScopeSession, "p", session.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	pipe := &cdcPipeline{Broadcaster: cdc.NewBroadcaster()}
	poller := cdc.NewPoller(s, pipe.Broadcaster, cdc.PollerConfig{})
	if err := poller.SeekToHead(ctx); err != nil {
		t.Fatal(err)
	}
	lifecycle := pipe.sessionChanges()
	wake := pipe.previewChanges()
	delta := func() {
		t.Helper()
		if err := s.AppendAssistantDelta(ctx, conv.ID, "item", "", "x", "message", time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
	}
	delta()
	delta()
	if err := poller.Poll(ctx); err != nil {
		t.Fatal(err)
	}
	if len(lifecycle) != 1 || len(wake) != 0 {
		t.Fatalf("chat signalled lifecycle %d times and preview %d times, want 1 and 0", len(lifecycle), len(wake))
	}
	for _, url := range []string{"index.html", "other.html", ""} {
		delta()
		if ok, err := s.SetSessionPreviewURL(ctx, session.ID, url, time.Now().UTC()); err != nil || !ok {
			t.Fatalf("set preview %q, ok=%t err=%v", url, ok, err)
		}
		delta()
		if err := poller.Poll(ctx); err != nil {
			t.Fatal(err)
		}
		select {
		case <-wake:
		default:
			t.Fatalf("missed preview change to %q during chat", url)
		}
	}
}

func TestPreviewChangesWakeOnUnknownOrMixedUpdates(t *testing.T) {
	pipe := &cdcPipeline{Broadcaster: cdc.NewBroadcaster()}
	wake := pipe.previewChanges()
	for _, payload := range []string{
		"",
		`{"id":"w"}`,
		`{"conversationId":"c"} trailing`,
		`{"conversationId":null}`,
		`{"conversationId":"c","future":true}`,
		`{"conversationId":"c","previewUrl":""}`,
		`{"conversationId":"c","previewRevision":2}`,
	} {
		pipe.Broadcaster.Publish(cdc.Event{Type: cdc.EventSessionUpdated, Payload: []byte(payload)})
		select {
		case <-wake:
		default:
			t.Errorf("missed update %q", payload)
		}
	}
}

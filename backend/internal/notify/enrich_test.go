package notify

import (
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestEnrichReadyToMergePrioritizesPRContext(t *testing.T) {
	t.Parallel()

	rec, err := enrich(Intent{
		Type:               domain.NotificationReadyToMerge,
		SessionID:          "sess-1",
		ProjectID:          "proj-1",
		PRURL:              "https://github.com/acme/app/pull/67",
		SessionDisplayName: "Checkout flow",
		PRNumber:           67,
		PRTitle:            "Fix checkout totals",
		CreatedAt:          time.Date(2026, 8, 5, 4, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("enrich ready notification: %v", err)
	}

	if want := "Fix checkout totals · PR #67"; rec.Title != want {
		t.Fatalf("title = %q, want %q", rec.Title, want)
	}
	if want := "PR from session Checkout flow is ready to merge. CI passed with no blocking review feedback."; rec.Body != want {
		t.Fatalf("body = %q, want %q", rec.Body, want)
	}
}

func TestEnrichReadyToMergeFallsBackWithoutPRTitle(t *testing.T) {
	t.Parallel()

	rec, err := enrich(Intent{
		Type:      domain.NotificationReadyToMerge,
		SessionID: "sess-1",
		ProjectID: "proj-1",
		PRURL:     "https://github.com/acme/app/pull/67",
		PRNumber:  67,
		CreatedAt: time.Date(2026, 8, 5, 4, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("enrich ready notification: %v", err)
	}

	if want := "PR #67 is ready to merge"; rec.Title != want {
		t.Fatalf("title = %q, want %q", rec.Title, want)
	}
}

func TestEnrichTurnFinishedNamesTheSessionAndShowsTheReply(t *testing.T) {
	t.Parallel()

	at := time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)
	rec, err := enrich(Intent{
		Type:               domain.NotificationTurnFinished,
		SessionID:          "sess-1",
		SessionDisplayName: "Checkout flow",
		Body:               "Fixed the totals and added a test.",
		SourceKey:          "turn_finished:turn-1",
		CreatedAt:          at,
	})
	if err != nil {
		t.Fatalf("enrich turn finished: %v", err)
	}
	if want := "Checkout flow replied"; rec.Title != want {
		t.Fatalf("title = %q, want %q", rec.Title, want)
	}
	if want := "Fixed the totals and added a test."; rec.Body != want {
		t.Fatalf("body = %q, want %q", rec.Body, want)
	}

	rec, err = enrich(Intent{Type: domain.NotificationTurnFinished, SessionID: "sess-1", SourceKey: "turn_finished:turn-2", CreatedAt: at})
	if err != nil {
		t.Fatalf("enrich turn finished without a reply: %v", err)
	}
	if want := "Finished replying to your message."; rec.Body != want {
		t.Fatalf("body without a reply = %q, want %q", rec.Body, want)
	}

	if _, err := enrich(Intent{Type: domain.NotificationTurnFinished, SessionID: "sess-1", CreatedAt: at}); err == nil {
		t.Fatal("a turn notification without its turn's key must be refused: it would dedupe every later reply away")
	}
}

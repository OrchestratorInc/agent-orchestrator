package slacksend

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

func TestSend(t *testing.T) {
	sessions := map[domain.SessionID]domain.SessionRecord{
		"orch":   {ID: "orch", ProjectID: "p1", Kind: domain.KindOrchestrator},
		"worker": {ID: "worker", ProjectID: "p1", Kind: domain.KindWorker},
	}
	mode := domain.OrchestratorModeV2
	var posted, recorded []domain.SlackSent
	var postErr, recordErr error
	needed := 0
	svc := New(Deps{
		Session: func(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
			rec, ok := sessions[id]
			return rec, ok, nil
		},
		Mode: func(context.Context) domain.OrchestratorMode { return mode },
		Post: func(_ context.Context, project domain.ProjectID, message domain.SlackSent) (string, error) {
			if project != "p1" || message.ID == "" {
				t.Errorf("posted for %s: %+v", project, message)
			}
			posted = append(posted, message)
			return "#dev", postErr
		},
		Record: func(ctx context.Context, id domain.SessionID, message domain.SlackSent) error {
			if id != "orch" || ctx.Err() != nil {
				t.Errorf("recorded in %s, %v", id, ctx.Err())
			}
			recorded = append(recorded, message)
			return recordErr
		},
		Needed: func(context.Context, domain.SessionID) error {
			needed++
			return recordErr
		},
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	send := func(id domain.SessionID, to, text string) error {
		_, err := svc.Send(context.Background(), id, to, text)
		return err
	}
	if send("worker", "dev", "hi") == nil || send("gone", "dev", "hi") == nil || send("orch", " ", "hi") == nil || send("orch", "dev", " ") == nil {
		t.Fatal("a send that must be refused was not")
	}
	mode = domain.OrchestratorModeV1
	if send("orch", "dev", "hi") == nil || len(posted) != 0 {
		t.Fatalf("sent in V1, or a refused message was posted: %+v", posted)
	}
	mode = domain.OrchestratorModeV2

	postErr = errors.New("not in that channel")
	if err := send("orch", "dev", "hi"); !errors.Is(err, postErr) || len(recorded) != 0 {
		t.Fatalf("err = %v, recorded %+v", err, recorded)
	}
	for _, code := range []string{"SLACK_NOT_IN_CHANNEL", "SLACK_NO_BOT", "SLACK_COMPUTER_NOT_LINKED"} {
		postErr = apierr.Conflict(code, "Not sent", nil)
		if err := send("orch", "dev", "hi"); !errors.Is(err, postErr) {
			t.Fatalf("%s: %v", code, err)
		}
	}
	if needed != 2 || len(recorded) != 0 {
		t.Fatalf("offered Slack %d times, recorded %+v", needed, recorded)
	}
	// Once it is in Slack the chat says so, whoever has gone, and a chat that cannot does not undo it.
	postErr, recordErr = nil, errors.New("database is locked")
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	to, err := svc.Send(gone, "orch", " dev ", " It works ")
	if err != nil || to != "#dev" || len(recorded) != 1 || recorded[0].To != "#dev" || recorded[0].Text != "It works" {
		t.Fatalf("sent to %q, %v, recorded %+v", to, err, recorded)
	}
}

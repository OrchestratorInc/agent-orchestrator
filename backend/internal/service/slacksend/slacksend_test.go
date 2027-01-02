package slacksend

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

func TestSend(t *testing.T) {
	sessions := map[domain.SessionID]domain.SessionRecord{
		"orch":   {ID: "orch", ProjectID: "p1", Kind: domain.KindOrchestrator},
		"worker": {ID: "worker", ProjectID: "p1", Kind: domain.KindWorker},
	}
	mode := domain.OrchestratorModeV2
	var posted, recorded []domain.SlackSent
	var postErr, recordErr error
	needed, offered, withdrawn := 0, true, false
	svc := New(Deps{
		Session: func(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
			rec, ok := sessions[id]
			return rec, ok, nil
		},
		Mode: func(context.Context) domain.OrchestratorMode { return mode },
		Post: func(ctx context.Context, project domain.ProjectID, message domain.SlackSent) (string, error) {
			if project != "p1" || message.ID == "" || ctx.Err() != nil {
				t.Errorf("posted for %s: %+v", project, message)
			}
			posted = append(posted, message)
			if withdrawn {
				offered = false
			}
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
		Offered: func() bool { return offered },
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	send := func(id domain.SessionID, to, text string) error {
		_, err := svc.Send(caller.With(context.Background(), string(id)), id, to, text)
		return err
	}
	if send("worker", "dev", "hi") == nil || send("gone", "dev", "hi") == nil || send("orch", " ", "hi") == nil || send("orch", "dev", " ") == nil {
		t.Fatal("a send that must be refused was not")
	}
	for _, from := range []string{"", "worker", "other-orch"} {
		var refused *apierr.Error
		if _, err := svc.Send(caller.With(context.Background(), from), "orch", "dev", "hi"); !errors.As(err, &refused) || refused.Code != "SLACK_OWN_ORCHESTRATOR_ONLY" {
			t.Fatalf("sent by %q: %v", from, err)
		}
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
	// The offer may be withdrawn while AO Cloud refuses: the chat still offers to link the computer.
	withdrawn = true
	if err := send("orch", "dev", "hi"); !errors.Is(err, postErr) || offered {
		t.Fatalf("not linked as the offer was withdrawn: %v", err)
	}
	var unavailable *apierr.Error
	if err := send("orch", "dev", "hi"); !errors.As(err, &unavailable) || unavailable.Code != "SLACK_SEND_UNAVAILABLE" {
		t.Fatalf("not linked while Slack is not offered: %v", err)
	}
	if needed != 3 || len(recorded) != 0 {
		t.Fatalf("offered Slack %d times, recorded %+v", needed, recorded)
	}
	// The post outlives its caller, and once it is in Slack the chat says so, and a chat that cannot does not undo it.
	postErr, recordErr = nil, errors.New("database is locked")
	gone, cancel := context.WithCancel(caller.With(context.Background(), "orch"))
	cancel()
	to, err := svc.Send(gone, "orch", " dev ", " It works ")
	if err != nil || to != "#dev" || len(recorded) != 1 || recorded[0].To != "#dev" || recorded[0].Text != "It works" {
		t.Fatalf("sent to %q, %v, recorded %+v", to, err, recorded)
	}
}

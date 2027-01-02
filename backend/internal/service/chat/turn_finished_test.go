package chat

import (
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// turnStartStore counts the turn reads; every other Store method panics.
type turnStartStore struct {
	Store
	reads int
}

func (s *turnStartStore) TurnStart(context.Context, string, string) (domain.TurnStart, bool, error) {
	s.reads++
	return domain.TurnStart{}, false, nil
}

type noSessions struct{}

func (noSessions) GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error) {
	return domain.SessionRecord{}, false, nil
}

func TestTurnFinishedRecordsNothingWhileTheRevampIsOff(t *testing.T) {
	for _, tc := range []struct {
		name      string
		on        func(context.Context) bool
		wantReads int
	}{
		{"no switch wired", nil, 0},
		{"switch off", func(context.Context) bool { return false }, 0},
		{"switch on", func(context.Context) bool { return true }, 1},
	} {
		store := &turnStartStore{}
		notified := 0
		svc := &Service{
			store:         store,
			sessions:      noSessions{},
			log:           slog.New(slog.DiscardHandler),
			repliesNotify: tc.on,
			notify: func(context.Context, ports.NotificationIntent) error {
				notified++
				return nil
			},
		}
		svc.notifyTurnFinished(t.Context(), "w-1", "conv-1", "turn-1", time.Now())
		if store.reads != tc.wantReads || notified != 0 {
			t.Errorf("%s: turn reads = %d, want %d; notified %d times", tc.name, store.reads, tc.wantReads, notified)
		}
	}
}

func TestTurnFinishedNotifiesOnlyForTheUsersOwnMessages(t *testing.T) {
	worker := domain.SessionRecord{ID: "w-1", Kind: domain.KindWorker}
	typed := domain.TurnStart{Origin: domain.MessageOriginHuman}
	runID := domain.AutomationRunID("run-1")

	cases := []struct {
		name  string
		rec   domain.SessionRecord
		start domain.TurnStart
		want  bool
	}{
		{"the user typed it", worker, typed, true},
		{"the user's first message in a chat they started", worker, domain.TurnStart{Origin: domain.MessageOriginHuman, FirstUserMessage: true}, true},
		{"the user sent it with ao send from their own shell", worker, domain.TurnStart{Origin: domain.MessageOriginAutomation, AuthoredByUser: true}, true},
		{"the orchestrator replied to the user", domain.SessionRecord{ID: "o-1", Kind: domain.KindOrchestrator}, typed, true},
		{"CI or review feedback AO relayed", worker, domain.TurnStart{Origin: domain.MessageOriginAutomation}, false},
		{"another session's ao send", worker, domain.TurnStart{Origin: domain.MessageOriginAutomation, SenderSessionID: "o-1"}, false},
		{"a parent's brief", worker, domain.TurnStart{Origin: domain.MessageOriginHuman, SenderSessionID: "o-1"}, false},
		{"a daemon message", worker, domain.TurnStart{Origin: domain.MessageOriginDaemon}, false},
		{"the task an orchestrator spawned the session with", domain.SessionRecord{ID: "w-2", ParentSessionID: "o-1"}, domain.TurnStart{Origin: domain.MessageOriginHuman, FirstUserMessage: true}, false},
		{"the user's later message to a spawned session", domain.SessionRecord{ID: "w-2", ParentSessionID: "o-1"}, typed, true},
		{"an automation's task", domain.SessionRecord{ID: "w-3", AutomationRunID: &runID}, domain.TurnStart{Origin: domain.MessageOriginHuman, FirstUserMessage: true}, false},
		{"a subagent", domain.SessionRecord{ID: "s-1", Kind: domain.KindSubagent}, typed, false},
		{"an ended session", domain.SessionRecord{ID: "w-4", IsTerminated: true}, typed, false},
	}
	for _, tc := range cases {
		if got := turnFinishedNotifies(tc.rec, tc.start); got != tc.want {
			t.Errorf("%s: turnFinishedNotifies = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestReplyExcerptIsTheStartOfTheReplyOnOneLine(t *testing.T) {
	if got := replyExcerpt("Done.\n\n  Tests   pass.", nil); got != "Done. Tests pass." {
		t.Fatalf("replyExcerpt = %q", got)
	}
	if got := replyExcerpt("**Not bad at all** — dogfood `pr_watch` first.\n\n```sh\nao pr watch\n```\n- See [the docs](https://example.com).", nil); got != "Not bad at all — dogfood pr_watch first. ao pr watch See the docs." {
		t.Fatalf("replyExcerpt markdown = %q", got)
	}
	if got := replyExcerpt("**ao://sessions/app/app-85** is _done_.", func(string) string { return "Fix __init__" }); got != "Fix __init__ is done." {
		t.Errorf("replyExcerpt changed a session's title: %q", got)
	}
	if got := replyExcerpt("Use `__init__` and `**/*.go`, *important* and _urgent_ snake_case, see [docs](https://example.com/a_(b)).", nil); got != "Use __init__ and **/*.go, important and urgent snake_case, see docs." {
		t.Fatalf("replyExcerpt code and emphasis = %q", got)
	}
	long := strings.Repeat("é", turnFinishedReplyRunes+40)
	got := replyExcerpt(long, nil)
	if !strings.HasSuffix(got, "…") || utf8.RuneCountInString(got) != turnFinishedReplyRunes+1 {
		t.Fatalf("replyExcerpt kept %d runes: %q", utf8.RuneCountInString(got), got)
	}
}

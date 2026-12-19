package chat

import (
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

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
		{"a bot", domain.SessionRecord{ID: "b-1", BotID: "bot-1"}, typed, false},
		{"an ended session", domain.SessionRecord{ID: "w-4", IsTerminated: true}, typed, false},
	}
	for _, tc := range cases {
		if got := turnFinishedNotifies(tc.rec, tc.start); got != tc.want {
			t.Errorf("%s: turnFinishedNotifies = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestReplyExcerptIsTheStartOfTheReplyOnOneLine(t *testing.T) {
	if got := replyExcerpt("Done.\n\n  Tests   pass."); got != "Done. Tests pass." {
		t.Fatalf("replyExcerpt = %q", got)
	}
	long := strings.Repeat("é", turnFinishedReplyRunes+40)
	got := replyExcerpt(long)
	if !strings.HasSuffix(got, "…") || utf8.RuneCountInString(got) != turnFinishedReplyRunes+1 {
		t.Fatalf("replyExcerpt kept %d runes: %q", utf8.RuneCountInString(got), got)
	}
}

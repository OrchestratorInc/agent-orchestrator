package domain

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestNotificationLineIsTheQuestionAsPlainText(t *testing.T) {
	long := strings.Repeat("Some background here. ", 20) + "Use Postgres?"
	for reply, want := range map[string]string{
		"Use Postgres?": "Use Postgres?",
		"I looked at both.\n\n- SQLite\n- Postgres\n\n**Use Postgres?**": "Use Postgres?",
		"Preview: [green theme](ao://sessions/x). Build the `picker`?":   "Preview: green theme. Build the picker?",
		"1. Ship it?": "Ship it?",
		"":            "",
	} {
		if got := NotificationLine(reply); got != want {
			t.Errorf("NotificationLine(%q) = %q, want %q", reply, got, want)
		}
	}
	if got := NotificationLine(long); !strings.HasSuffix(got, "Use Postgres?") || utf8.RuneCountInString(got) > MaxTellCharacters {
		t.Errorf("long reply = %q, want it to keep the question", got)
	}
	if got := NotificationLine(strings.Repeat("a", 300) + "?"); utf8.RuneCountInString(got) > MaxTellCharacters+1 {
		t.Errorf("one long sentence = %d characters", utf8.RuneCountInString(got))
	}
}

func TestAsksUser(t *testing.T) {
	for reply, want := range map[string]bool{
		"OK?": true, "**OK?**": true, "Done.": false, "Is it? Yes.": false, "いいですか？": true, "": false,
	} {
		if got := AsksUser(reply); got != want {
			t.Errorf("AsksUser(%q) = %v", reply, got)
		}
	}
}

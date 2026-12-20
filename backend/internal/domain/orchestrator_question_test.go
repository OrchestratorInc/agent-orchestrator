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
		"Checked the backups.\n\nShould I delete the production database\nor keep it?":              "Should I delete the production database or keep it?",
		"- Keep it\n- Should I delete it\n  or archive it?":                                         "Should I delete it or archive it?",
		"Options:\n- SQLite\n- Postgres\nWhich one?":                                                "Which one?",
		"Done with setup.\n\nWhich database should I use:\n\n- SQLite\n- Postgres\n  with backups?": "Which database should I use: SQLite; Postgres with backups?",
		"「Which database should I use:\n- SQLite\n- Postgres?」":                                     "「Which database should I use: SQLite; Postgres?」",
		"Which target should I use:\n- staging-" + strings.Repeat("a", 230) + "\n- Use production?": "Which target should I use: …; Use production?",
		strings.Repeat("a", 230) + ":\n- Staging\n- Use production?":                                "Use production?",
		"": "",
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
		"[Ship now?](ao://sessions/x)": true, "Ship now? Done.": false, "See [the log](https://x.test/?a=1).": false,
		// A question mark after a bare link may be the sentence's own, and a missed question is worse than an extra alert.
		"Should I open https://x.test/?a=1?": true,
	} {
		if got := AsksUser(reply); got != want {
			t.Errorf("AsksUser(%q) = %v", reply, got)
		}
	}
}

func TestMentionsQuestion(t *testing.T) {
	for reply, want := range map[string]bool{
		"Use Postgres? I recommend it.": true, "OK?": true, "**OK?** Yes.": true, "いいですか？はい": true, "「Ship now?」": true, "（OK?） Yes.": true, "「Postgres?」それともSQLiteにします。": true,
		"See https://x.test/?a=1 for it.": false, "[log](https://x.test/?a)": false, "Done.": false,
	} {
		if got := MentionsQuestion(reply); got != want {
			t.Errorf("MentionsQuestion(%q) = %v", reply, got)
		}
	}
}

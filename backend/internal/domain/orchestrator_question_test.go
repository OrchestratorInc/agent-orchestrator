package domain

import (
	"context"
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

func TestNameSessionLinksNeverShowsAnAddress(t *testing.T) {
	get := func(_ context.Context, id SessionID) (SessionRecord, bool, error) {
		return SessionRecord{DisplayName: "Fix login"}, id == "app-85", nil
	}
	for text, want := range map[string]string{
		"Merge ao://sessions/app/app-85?":                          "Merge Fix login?",
		"**ao://sessions/app/app-85**, (ao://sessions/app/app-85)": "**Fix login**, (Fix login)",
		"ao://sessions/__standalone__/app-85's PR":                 "Fix login's PR",
		"「ao://sessions/app/app-85」。":                              "「Fix login」。",
		"[Pay \\[v2\\]](ao://sessions/app/app-85) is done":         "Pay [v2] is done",
		"See ao://sessions/app/app-85/artifacts/a%20b.md.":         "See a b.md.",
		"Ask ao://sessions/app/gone-1.":                            "Ask a session.",
		"[PR](https://x.test/1)":                                   "[PR](https://x.test/1)",
	} {
		if got := NameSessionLinks(context.Background(), text, get); got != want {
			t.Errorf("NameSessionLinks(%q) = %q, want %q", text, got, want)
		}
	}
	if got := PlainText("Merge ao://sessions/app/app-85?"); got != "Merge a session?" {
		t.Errorf("PlainText left %q", got)
	}
}

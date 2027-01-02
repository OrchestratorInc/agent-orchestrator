package usagelimit

import (
	"testing"
	"time"
)

func TestParse(t *testing.T) {
	failedAt := time.Date(2026, 10, 14, 16, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, message, reset string
		limited              bool
	}{
		{"reference", "You've hit your session limit · resets 10:20pm (Asia/Calcutta)", "2026-10-14T16:50:00Z", true},
		{"Claude 5-hour", "You've hit your 5-hour limit · resets 10:20pm (Asia/Calcutta)", "2026-10-14T16:50:00Z", true},
		{"Claude Opus", "You've hit your Opus limit · resets 10:20pm (Asia/Calcutta)", "2026-10-14T16:50:00Z", true},
		{"Claude weekly with date", "You've hit your weekly limit · resets Oct 20, 5am (Asia/Calcutta)", "2026-10-19T23:30:00Z", true},
		{"Claude weekly with date and at", "You've hit your weekly limit · resets Dec 9 at 3pm (America/Chicago)", "2026-12-09T21:00:00Z", true},
		{"Claude dated without zone", "You've hit your weekly limit · resets Oct 20, 5am", "", true},
		{"Claude dated bad day", "You've hit your weekly limit · resets Feb 30 at 3pm (America/Chicago)", "", true},
		{"Claude Fable", "You've reached your Fable limit. Switch to another model to continue.", "", true},
		{"Claude credits", "You're out of usage credits. /model to switch models.", "", true},
		{"Claude org", "Your org is out of usage · contact your admin", "", true},
		{"Claude token refresh", "Your access token could not be refreshed because you have signed out.", "", false},
		{"curly apostrophe", "You’ve hit your limit · resets 10:20pm (Asia/Kolkata)", "2026-10-14T16:50:00Z", true},
		{"date rollover", "You've hit your weekly limit · resets 9pm (Asia/Kolkata)", "2026-10-15T15:30:00Z", true},
		{"midnight", "You've hit your usage limit · resets 12am (Asia/Kolkata)", "2026-10-14T18:30:00Z", true},
		{"explicit tomorrow", "Usage limit reached\n\nResets tomorrow 10:20pm (Asia/Kolkata)", "2026-10-15T16:50:00Z", true},
		{"absolute", "Usage limit reached. Resets at 2026-10-15T12:00:00+05:30", "2026-10-15T06:30:00Z", true},
		{"unknown deadline", "Usage limit reached\n\nResets tomorrow.", "", true},
		{"Claude individual spend", "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit", "", true},
		{"Claude no quota", "The Claude account has no available quota.", "", true},
		{"Agy model quota exhausted", "You have exhausted your quota on this model.", "", true},
		{"Agy capacity exhausted", "You have exhausted your capacity on this model. Your quota will reset after 4h.", "", true},
		{"Agy 5-hour limit", "5-hour usage limit reached", "", true},
		{"Agy 5-hour third-party limit", "5-hour third-party usage limit reached", "", true},
		{"Agy weekly quota limit", "You've reached your weekly quota limit. Resets Dec 20, 3:22 AM.", "", true},
		{"Agy prepaid wallet empty", "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.", "", true},
		{"quoted Agy quota", "The tool says You have exhausted your quota on this model.", "", false},
		{"ChatGPT relative reset", "You have hit your ChatGPT usage limit (plus plan). Try again in ~158 min.", "2026-10-14T18:39:00Z", true},
		{"ChatGPT without reset", "You have hit your ChatGPT usage limit (plus plan).", "", true},
		{"quoted ChatGPT limit", "The tool says You have hit your ChatGPT usage limit (plus plan). Try again in ~158 min.", "", false},
		{"no timezone", "You've hit your session limit · resets 10:20pm", "", true},
		{"unknown timezone", "You've hit your limit · resets 10:20pm (Mars/Olympus)", "", true},
		{"ambient timezone", "You've hit your limit · resets 10:20pm (Local)", "", true},
		{"invalid clock", "You've hit your limit · resets 13:89pm (Asia/Kolkata)", "", true},
		{"transport error", "Connection lost", "", false},
		{"ordinary rate limiting", "Too many requests. Retry after 30 seconds.", "", false},
		{"quoted prose", "The tool says You've hit your session limit · resets 10:20pm (Asia/Calcutta)", "", false},
		{"quoted Claude quota", "The tool says The Claude account has no available quota.", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			limit, limited := Parse(tc.message, &failedAt)
			if limited != tc.limited {
				t.Fatalf("limit = %+v, want limited %v", limit, tc.limited)
			}
			if !tc.limited {
				return
			}
			reset := ""
			if limit.ResetsAt != nil {
				reset = limit.ResetsAt.Format(time.RFC3339)
			}
			if reset != tc.reset {
				t.Fatalf("limit = %+v (reset %q), want %q", limit, reset, tc.reset)
			}
		})
	}
}

func TestUsageLimitWithoutFailureTimeCannotInferDate(t *testing.T) {
	limit, limited := Parse("You've hit your session limit · resets 10:20pm (Asia/Calcutta)", nil)
	if !limited || limit.ResetsAt != nil {
		t.Fatalf("limit = %+v, want unknown reset", limit)
	}
}

func TestUsageLimitNonexistentDSTClockRemainsUnknown(t *testing.T) {
	failedAt := time.Date(2026, 3, 8, 6, 0, 0, 0, time.UTC)
	limit, limited := Parse("You've hit your session limit · resets 2:30am (America/New_York)", &failedAt)
	if !limited || limit.ResetsAt != nil {
		t.Fatalf("limit = %+v, want unknown reset", limit)
	}
}

func TestUsageLimitRepeatedDSTClockRemainsUnknown(t *testing.T) {
	for _, tc := range []struct {
		name, failedAt, reset string
	}{
		{"New York before repeated hour", "2026-11-01T04:15:00Z", "1:30am (America/New_York)"},
		{"New York between occurrences", "2026-11-01T05:45:00Z", "1:30am (America/New_York)"},
		{"New York during second occurrence", "2026-11-01T06:15:00Z", "1:30am (America/New_York)"},
		{"New York explicit tomorrow", "2026-10-31T12:00:00Z", "tomorrow 1:30am (America/New_York)"},
		{"New York implicit date rollover", "2026-10-31T12:00:00Z", "1:30am (America/New_York)"},
		{"Lord Howe before repeated half hour", "2026-04-04T14:15:00Z", "1:45am (Australia/Lord_Howe)"},
		{"Lord Howe between occurrences", "2026-04-04T14:50:00Z", "1:45am (Australia/Lord_Howe)"},
		{"Lord Howe during second occurrence", "2026-04-04T15:05:00Z", "1:45am (Australia/Lord_Howe)"},
		{"Lord Howe explicit tomorrow", "2026-04-03T21:00:00Z", "tomorrow 1:45am (Australia/Lord_Howe)"},
		{"Lord Howe implicit date rollover", "2026-04-03T21:00:00Z", "1:45am (Australia/Lord_Howe)"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			failedAt, err := time.Parse(time.RFC3339, tc.failedAt)
			if err != nil {
				t.Fatal(err)
			}
			limit, limited := Parse("You've hit your session limit · resets "+tc.reset, &failedAt)
			if !limited || limit.ResetsAt != nil {
				t.Fatalf("limit = %+v, want unknown reset for a repeated wall clock", limit)
			}
		})
	}
}

func TestUsageLimitUnambiguousResetClocks(t *testing.T) {
	for _, tc := range []struct {
		name, failedAt, clock, reset string
	}{
		{"UTC", "2026-11-01T01:15:00Z", "1:30am (UTC)", "2026-11-01T01:30:00Z"},
		{"no DST", "2026-11-01T01:15:00Z", "7am (Asia/Kolkata)", "2026-11-01T01:30:00Z"},
		{"New York after repeated hour", "2026-11-01T06:15:00Z", "2:30am (America/New_York)", "2026-11-01T07:30:00Z"},
		{"New York tomorrow skips current fold", "2026-11-01T05:15:00Z", "tomorrow 1:30am (America/New_York)", "2026-11-02T06:30:00Z"},
		{"Lord Howe after repeated half hour", "2026-04-04T14:15:00Z", "2:15am (Australia/Lord_Howe)", "2026-04-04T15:45:00Z"},
		{"Lord Howe tomorrow skips current fold", "2026-04-04T14:15:00Z", "tomorrow 1:45am (Australia/Lord_Howe)", "2026-04-05T15:15:00Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			failedAt, err := time.Parse(time.RFC3339, tc.failedAt)
			if err != nil {
				t.Fatal(err)
			}
			limit, limited := Parse("You've hit your session limit · resets "+tc.clock, &failedAt)
			if !limited || limit.ResetsAt == nil || limit.ResetsAt.Format(time.RFC3339) != tc.reset {
				t.Fatalf("limit = %+v, want reset %s", limit, tc.reset)
			}
		})
	}
}

func TestUsageLimitDatedResetRollsIntoNextYear(t *testing.T) {
	failedAt := time.Date(2026, 12, 30, 18, 0, 0, 0, time.UTC)
	limit, limited := Parse("You've hit your weekly limit · resets Jan 2 at 3pm (America/Chicago)", &failedAt)
	if !limited || limit.ResetsAt == nil || !limit.ResetsAt.Equal(time.Date(2027, 1, 2, 21, 0, 0, 0, time.UTC)) {
		t.Fatalf("limit = %+v, want reset 2027-01-02T21:00Z", limit)
	}
}

// Codex 0.162 writes its reset in the machine's own zone. immybot-462's refusal
// came during a remote compaction, at 00:50Z on Dec 10 (6:50 PM in Chicago).
func TestUsageLimitCodexTryAgainAt(t *testing.T) {
	chicago, err := time.LoadLocation("America/Chicago")
	if err != nil {
		t.Fatal(err)
	}
	previous := localZone
	localZone = chicago
	t.Cleanup(func() { localZone = previous })
	failedAt := time.Date(2026, 12, 10, 0, 50, 53, 0, time.UTC)
	for _, tc := range []struct{ name, message, reset string }{
		{"immybot-462 remote compact", "Usage limit exceeded\n\nError running remote compact task: You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 6:06 AM.", "2026-12-10T12:06:00Z"},
		{"plain refusal", "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 6:06 AM.", "2026-12-10T12:06:00Z"},
		{"per model, same day", "You've hit your usage limit for gpt-5.5-codex. Try again at 9:41 PM.", "2026-12-10T03:41:00Z"},
		{"a reset already past", "You've hit your usage limit. Try again at Dec 9th, 2026 3:00 PM.", ""},
		{"a clock already past", "You've hit your usage limit. Try again at 6:15 PM.", ""},
		{"no time", "You've hit your usage limit. Try again later.", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			limit, limited := Parse(tc.message, &failedAt)
			if !limited {
				t.Fatal("not recognized as a usage limit")
			}
			reset := ""
			if limit.ResetsAt != nil {
				reset = limit.ResetsAt.Format(time.RFC3339)
			}
			if reset != tc.reset {
				t.Fatalf("reset = %q, want %q", reset, tc.reset)
			}
		})
	}
}

func TestSentenceReadsTheRefusalOutOfAWorkerFailure(t *testing.T) {
	failedAt := time.Date(2026, 10, 14, 16, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, failure, sentence, reset string
	}{
		{"Claude over ACP", `ACP prompt: {"code":-32603,"message":"Internal error: You've hit your session limit · resets 10:20pm (Asia/Calcutta)"}: adapter exited`,
			"You've hit your session limit · resets 10:20pm (Asia/Calcutta)", "2026-10-14T16:50:00Z"},
		{"Claude in details", `ACP prompt: {"code":-32603,"message":"Internal error","data":{"details":"You’ve hit your weekly limit · resets 9pm (Asia/Kolkata)"}}`,
			"You’ve hit your weekly limit · resets 9pm (Asia/Kolkata)", "2026-10-15T15:30:00Z"},
		{"Claude with a full context", `ACP prompt: {"code":-32603,"message":"Internal error: Prompt is too long · automatic compaction failed: You've hit your Opus limit · resets 11:50pm (UTC)"}`,
			"You've hit your Opus limit · resets 11:50pm (UTC)", "2026-10-14T23:50:00Z"},
		{"Codex", "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.",
			"You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.", ""},
		{"Codex prefixed", "Codex turn failed: You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.",
			"You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.", ""},
		{"Codex without words", "Usage limit exceeded", "Usage limit exceeded", ""},
		{"Codex prefixed without words", "Codex turn failed: Usage limit exceeded", "Usage limit exceeded", ""},
		{"Cursor or opencode", "usage limit reached", "usage limit reached", ""},
		{"agy", `ACP prompt: {"message":"You have exhausted your quota on this model."}`, "You have exhausted your quota on this model.", ""},
		{"agy in data error", `ACP session/prompt: {"code":-32603,"message":"Internal error","data":{"error":"rpc error: code = ResourceExhausted desc = You have exhausted your quota on this model."}}`, "You have exhausted your quota on this model.", ""},
		{"agy unwrapped grpc", "rpc error: code = ResourceExhausted desc = You have exhausted your quota on this model.", "You have exhausted your quota on this model.", ""},
		{"agy 5-hour limit", `ACP session/prompt: {"code":-32603,"message":"5-hour third-party usage limit reached"}`, "5-hour third-party usage limit reached", ""},
		{"absolute reset", "Usage limit reached. Resets at 2026-10-15T12:00:00Z", "Usage limit reached. Resets at 2026-10-15T12:00:00Z", "2026-10-15T12:00:00Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sentence, limit, ok := Sentence(tc.failure, &failedAt)
			if !ok || sentence != tc.sentence {
				t.Fatalf("Sentence = %q, %v; want %q", sentence, ok, tc.sentence)
			}
			reset := ""
			if limit.ResetsAt != nil {
				reset = limit.ResetsAt.Format(time.RFC3339)
			}
			if reset != tc.reset {
				t.Fatalf("reset = %q, want %q", reset, tc.reset)
			}
		})
	}
	for _, failure := range []string{
		`ACP prompt: {"code":-32603,"message":"Internal error: connection reset"}: stderr`,
		`ACP prompt: {"message":"The tool says You've hit your limit"}`,
		"Too many requests. Retry after 30 seconds.",
		"",
	} {
		if sentence, _, ok := Sentence(failure, &failedAt); ok {
			t.Errorf("Sentence(%q) = %q, want no refusal", failure, sentence)
		}
	}
}

func TestKind(t *testing.T) {
	for _, tc := range []struct{ message, kind string }{
		{"You've hit your session limit · resets 10:20pm (Asia/Calcutta)", "session"},
		{"You've hit your 5-hour limit · resets 10:20pm (Asia/Calcutta)", "session"},
		{"You've hit your Opus limit · resets 10:20pm (Asia/Calcutta)", "model"},
		{"You've reached your Fable limit. Switch to another model to continue.", "model"},
		{"You have exhausted your quota on this model.", "model"},
		{"You've hit your weekly limit · resets Oct 20, 5am (Asia/Calcutta)", "weekly"},
		{"You're out of usage credits. /model to switch models.", "credits"},
		{"Your org is out of usage · contact your admin", "credits"},
		{"You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit", "credits"},
		{"Your organization's prepaid balance is insufficient. Contact your administrator to add funds.", "credits"},
		{"The Claude account has no available quota.", "usage"},
		{"You've hit your usage limit · resets 12am (Asia/Kolkata)", "usage"},
		{"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again later.", "usage"},
		{"Your workspace is out of credits. Add credits to continue.", "credits"},
	} {
		if got := Kind(tc.message); got != tc.kind {
			t.Errorf("Kind(%q) = %q, want %q", tc.message, got, tc.kind)
		}
	}
}

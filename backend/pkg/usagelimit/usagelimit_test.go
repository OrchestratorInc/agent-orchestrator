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
		{"Claude weekly with date", "You've hit your weekly limit · resets Oct 20, 5am (Asia/Calcutta)", "", true},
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

func TestSentenceReadsTheRefusalOutOfAWorkerFailure(t *testing.T) {
	failedAt := time.Date(2026, 10, 14, 16, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, failure, sentence, reset string
	}{
		{"Claude over ACP", `ACP prompt: {"code":-32603,"message":"Internal error: You've hit your session limit · resets 10:20pm (Asia/Calcutta)"}: adapter exited`,
			"You've hit your session limit · resets 10:20pm (Asia/Calcutta)", "2026-10-14T16:50:00Z"},
		{"Claude in details", `ACP prompt: {"code":-32603,"message":"Internal error","data":{"details":"You’ve hit your weekly limit · resets 9pm (Asia/Kolkata)"}}`,
			"You’ve hit your weekly limit · resets 9pm (Asia/Kolkata)", "2026-10-15T15:30:00Z"},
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
	} {
		if got := Kind(tc.message); got != tc.kind {
			t.Errorf("Kind(%q) = %q, want %q", tc.message, got, tc.kind)
		}
	}
}

func TestParseStopLimit(t *testing.T) {
	failedAt := time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name      string
		message   string
		wantOK    bool
		reason    string
		resetAt   string
		resetText string
	}{
		{
			name:      "gateway 429 1308 usage limit with wall-clock reset",
			message:   "API Error: Request rejected (429) · [1308][Usage limit reached for 5 hour. Your limit will reset at 2026-12-18 14:54:31][202612181409169f50ee0e96f442cc]",
			wantOK:    true,
			reason:    "Usage limit (429)",
			resetText: "2026-12-18 14:54:31",
		},
		{
			name:    "gateway 429 1302 rate limit without reset",
			message: "API Error: Request rejected (429) · [1302][Rate limit reached for requests]",
			wantOK:  true,
			reason:  "Rate limit (429)",
		},
		{
			name:      "standard HTTP 429 with retry after",
			message:   "HTTP 429 Too Many Requests. Retry after 30 seconds.",
			wantOK:    true,
			reason:    "Rate limit (429)",
			resetText: "in 30 seconds",
		},
		{
			name:    "quota refusal with IANA timezone",
			message: "You've hit your 5-hour limit · resets 10:20pm (Asia/Calcutta)",
			wantOK:  true,
			reason:  "Usage limit reached",
			resetAt: "2026-12-18T16:50:00Z",
		},
		{
			name:      "quota refusal with non-IANA timezone preserved in resetText",
			message:   "You've hit your limit · resets 10:20pm (PST)",
			wantOK:    true,
			reason:    "Usage limit reached",
			resetText: "10:20pm (PST)",
		},
		{
			name:      "quota refusal with date clock without timezone",
			message:   "You've reached your weekly quota limit. Resets Dec 20, 3:22 AM.",
			wantOK:    true,
			reason:    "Usage limit reached",
			resetText: "Dec 20, 3:22 AM",
		},
		{
			name:      "Codex quota refusal with duration",
			message:   "Codex turn failed: You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.",
			wantOK:    true,
			reason:    "Usage limit reached",
			resetText: "in 2 hours 5 minutes",
		},
		{
			name:    "RFC3339 reset inside 429",
			message: "API Error: Request rejected (429). Usage limit reached. Resets at 2026-12-18T14:54:31Z",
			wantOK:  true,
			reason:  "Usage limit (429)",
			resetAt: "2026-12-18T14:54:31Z",
		},
		{
			name:    "incidental rate-limit mention without refusal",
			message: "retrying after rate-limit handling",
			wantOK:  false,
		},
		{
			name:    "unrelated 429 number in prose",
			message: "Fixed issue #429 on line 429",
			wantOK:  false,
		},
		{
			name:    "auth error 401",
			message: "API Error: 401 unauthorized",
			wantOK:  false,
		},
		{
			name:    "server error 500",
			message: "API Error: 500 internal server error",
			wantOK:  false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ParseStopLimit(tc.message, &failedAt)
			if ok != tc.wantOK {
				t.Fatalf("ParseStopLimit(%q) ok = %v (%+v), want %v", tc.message, ok, got, tc.wantOK)
			}
			if !tc.wantOK {
				return
			}
			if got.Reason != tc.reason {
				t.Errorf("Reason = %q, want %q", got.Reason, tc.reason)
			}
			gotReset := ""
			if got.ResetsAt != nil {
				gotReset = got.ResetsAt.Format(time.RFC3339)
			}
			if gotReset != tc.resetAt {
				t.Errorf("ResetsAt = %q, want %q", gotReset, tc.resetAt)
			}
			if got.ResetText != tc.resetText {
				t.Errorf("ResetText = %q, want %q", got.ResetText, tc.resetText)
			}
		})
	}
}

func TestParseStopFailure(t *testing.T) {
	failedAt := time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name      string
		errClass  string
		details   string
		wantOK    bool
		reason    string
		resetText string
	}{
		{"claude rate_limit empty details", "rate_limit", "", true, "Rate limit (429)", ""},
		{"claude rate_limit 1308 details", "rate_limit", "API Error: Request rejected (429) · [1308][Usage limit reached for 5 hour. Your limit will reset at 2026-12-18 14:54:31]", true, "Usage limit (429)", "2026-12-18 14:54:31"},
		{"claude unknown class with 429 details", "unknown", "API Error: Request rejected (429) · [1302][Rate limit reached for requests]", true, "Rate limit (429)", ""},
		{"claude usage_limit class", "usage_limit", "5-hour usage limit reached", true, "Usage limit reached", ""},
		{"claude auth failure ignored", "authentication_failed", "401 token expired", false, "", ""},
		{"claude server error ignored", "server_error", "503 overloaded", false, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ParseStopFailure(tc.errClass, tc.details, &failedAt)
			if ok != tc.wantOK {
				t.Fatalf("ParseStopFailure(%q, %q) ok = %v (%+v), want %v", tc.errClass, tc.details, ok, got, tc.wantOK)
			}
			if !tc.wantOK {
				return
			}
			if got.Reason != tc.reason || got.ResetText != tc.resetText {
				t.Errorf("got = %+v, want reason=%q resetText=%q", got, tc.reason, tc.resetText)
			}
		})
	}
}

package agyusage

import (
	"math"
	"testing"
	"time"
)

func TestLimitsParsing(t *testing.T) {
	raw := `{
		"conversation_id": "",
		"status": "SUCCESS",
		"num_turns": 0,
		"command": {
			"name": "usage",
			"data": {
				"groups": [
					{
						"name": "Gemini Models",
						"buckets": [
							{
								"id": "gemini-weekly",
								"name": "Weekly Limit Remaining",
								"window": "weekly",
								"remaining_fraction": 0.985,
								"reset_time": "2026-12-07T10:44:31Z"
							},
							{
								"id": "gemini-5h",
								"name": "Five Hour Limit Remaining",
								"window": "5h",
								"remaining_fraction": 0.88,
								"reset_time": "2026-11-30T15:44:31Z"
							}
						]
					},
					{
						"name": "Claude and GPT models",
						"buckets": [
							{
								"id": "3p-weekly",
								"name": "Weekly Limit Remaining",
								"window": "weekly",
								"remaining_fraction": 1,
								"reset_time": "1970-01-01T00:00:00Z"
							},
							{
								"id": "3p-5h",
								"name": "Five Hour Limit Remaining",
								"window": "5h",
								"remaining_fraction": 0,
								"reset_time": "2026-11-30T17:00:00Z"
							},
							{
								"id": "disabled-bucket",
								"name": "Disabled",
								"window": "weekly",
								"disabled": true
							}
						]
					}
				]
			}
		}
	}`
	resp, ok := Decode([]byte(raw))
	if !ok || resp.Command == nil {
		t.Fatalf("failed to decode agy usage response: %+v", resp)
	}
	limits := resp.Command.Data.Limits()
	if limits.Incomplete {
		t.Fatalf("expected complete limits, got incomplete: %+v", limits)
	}
	if len(limits.Windows) != 4 {
		t.Fatalf("len(Windows) = %d, want 4: %+v", len(limits.Windows), limits.Windows)
	}

	// Within each group, 5h sorts ahead of weekly.
	if w := limits.Windows[0]; w.ID != "gemini-5h" || w.Label != "Gemini · Session (5h)" || w.DurationMinutes != 300 ||
		math.Abs(w.UsedPercent-12) > 1e-6 || w.ResetsAt == nil || w.ResetsAt.Format(time.RFC3339) != "2026-11-30T15:44:31Z" || w.Scope != "Gemini" {
		t.Fatalf("window[0] = %+v", w)
	}
	if w := limits.Windows[1]; w.ID != "gemini-weekly" || w.Label != "Gemini · Weekly" || w.DurationMinutes != 10080 ||
		math.Abs(w.UsedPercent-1.5) > 1e-6 || w.ResetsAt == nil || w.ResetsAt.Format(time.RFC3339) != "2026-12-07T10:44:31Z" {
		t.Fatalf("window[1] = %+v", w)
	}
	if w := limits.Windows[2]; w.ID != "3p-5h" || w.Label != "Claude and GPT · Session (5h)" || w.DurationMinutes != 300 ||
		w.UsedPercent != 100 || w.ResetsAt == nil || w.ResetsAt.Format(time.RFC3339) != "2026-11-30T17:00:00Z" || w.Scope != "Claude and GPT" {
		t.Fatalf("window[2] = %+v", w)
	}
	// Epoch-zero reset_time for unused buckets must become nil.
	if w := limits.Windows[3]; w.ID != "3p-weekly" || w.Label != "Claude and GPT · Weekly" || w.DurationMinutes != 10080 ||
		w.UsedPercent != 0 || w.ResetsAt != nil {
		t.Fatalf("window[3] = %+v, want nil ResetsAt for epoch zero", w)
	}
}

func TestLimitsIncompleteAndSingleGroup(t *testing.T) {
	over := 1.25
	okRem := 0.5
	data := Data{
		Groups: []group{{
			Name: "Gemini Models",
			Buckets: []bucket{
				{ID: "missing-rem", Window: "5h"},
				{ID: "clamped", Window: "weekly", RemainingFraction: &over},
				{ID: "custom", Name: "Burst Limit Remaining", Window: "2h", RemainingFraction: &okRem},
			},
		}},
	}
	limits := data.Limits()
	if !limits.Incomplete {
		t.Fatal("expected Incomplete when a bucket omits remaining_fraction or exceeds [0,1]")
	}
	if len(limits.Windows) != 2 {
		t.Fatalf("len(Windows) = %d, want 2: %+v", len(limits.Windows), limits.Windows)
	}
	if limits.Windows[0].Label != "2h" || limits.Windows[0].DurationMinutes != 120 || limits.Windows[0].UsedPercent != 50 || limits.Windows[0].Scope != "Gemini" {
		t.Fatalf("window[0] = %+v, want 2h at 50%% without single-group prefix and Gemini scope", limits.Windows[0])
	}
	if limits.Windows[1].Label != "Weekly" || limits.Windows[1].UsedPercent != 0 || limits.Windows[1].Scope != "Gemini" {
		t.Fatalf("window[1] = %+v, want clamped Weekly at 0%% with Gemini scope", limits.Windows[1])
	}
}

func TestParsePlan(t *testing.T) {
	tests := []struct {
		name string
		log  string
		want string
	}{
		{
			name: "paid tier overrides free current tier",
			log: "I1201 13:37:46 259 http_helpers.go:843] Response from https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist:\n" +
				"{\n  \"currentTier\": {\"id\": \"free-tier\", \"name\": \"Antigravity\"},\n  \"paidTier\": {\"id\": \"g1-ultra-lite-tier\", \"name\": \"Google AI Ultra\"}\n}\n",
			want: "Google AI Ultra",
		},
		{
			name: "free tier without paid tier maps to free",
			log: "I1201 13:37:46 259 http_helpers.go:843] Response from https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist:\n" +
				"{\"currentTier\": {\"id\": \"free-tier\", \"name\": \"Antigravity\"}}\n",
			want: "free",
		},
		{
			name: "standard tier with generic name maps to Standard",
			log: "I1201 13:37:46 259 http_helpers.go:843] Response from https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist:\n" +
				"{\"currentTier\": {\"id\": \"standard-tier\", \"name\": \"Antigravity\"}}\n",
			want: "Standard",
		},
		{
			name: "enterprise tier preserves specific display name",
			log: "I1201 13:37:46 259 http_helpers.go:843] Response from https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist:\n" +
				"{\"currentTier\": {\"id\": \"enterprise-tier\", \"name\": \"Gemini Code Assist Enterprise\"}}\n",
			want: "Gemini Code Assist Enterprise",
		},
		{
			name: "paid tier id fallback and trailing plan suffix stripped",
			log: "I1201 13:37:46 259 http_helpers.go:843] Response from https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist:\n" +
				"{\"paidTier\": {\"id\": \"g1-pro-tier\", \"name\": \"\"}}\n" +
				"I1201 13:37:47 259 http_helpers.go:843] Response from https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist:\n" +
				"{\"paidTier\": {\"id\": \"g1-pro-tier\", \"name\": \"Google AI Pro plan\"}}\n",
			want: "Google AI Pro",
		},
		{
			name: "ignores other endpoints and malformed bodies",
			log: "I1201 13:37:46 259 http_helpers.go:843] Response from https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo:\n" +
				"{\"paidTier\": {\"name\": \"Wrong Endpoint\"}}\n" +
				"I1201 13:37:46 259 http_helpers.go:843] Response from https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist:\n" +
				"<html>proxy error</html>\n",
			want: "",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := ParsePlan([]byte(tc.log)); got != tc.want {
				t.Fatalf("ParsePlan = %q, want %q", got, tc.want)
			}
		})
	}
}

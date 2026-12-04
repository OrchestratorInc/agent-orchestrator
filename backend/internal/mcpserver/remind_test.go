package mcpserver

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestMCPRemindSchedulesListsAndCancelsInTheCallingSession(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "worker-1")
	now := time.Date(2026, time.October, 31, 6, 0, 0, 0, time.UTC)
	remindNow = func() time.Time { return now }
	t.Cleanup(func() { remindNow = time.Now })
	type request struct {
		Method, Path, Query string
		Body                map[string]any
	}
	var got []request
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/v1/reminders") {
			http.NotFound(w, r)
			return
		}
		req := request{Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery}
		if r.Method == http.MethodPost {
			_ = json.NewDecoder(r.Body).Decode(&req.Body)
		}
		got = append(got, req)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"reminder":{"id":"rem_1","dueAt":"2026-10-31T06:30:00Z"},`+
			`"reminders":[{"id":"rem_1","name":"CI","message":"check\nCI","dueAt":"2026-10-31T06:30:00Z"}]}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	replies := runMCP(t,
		mcpCall("remind", map[string]any{"message": "check CI", "delay_minutes": 30}),
		mcpCall("remind", map[string]any{"message": "check CI", "at": "2026-11-01T04:00:00Z"}),
		mcpCall("remind", map[string]any{"message": "check CI"}),
		mcpCall("remind_list", nil),
		mcpCall("remind_cancel", map[string]any{"id": "rem_1"}),
		mcpCall("remind_cancel", map[string]any{}),
	)
	if len(replies) != 6 {
		t.Fatalf("replies = %+v", replies)
	}
	if replies[0].Result.IsError || !strings.Contains(replies[0].Result.Content[0].Text, "Scheduled rem_1") {
		t.Fatalf("remind = %+v", replies[0].Result)
	}
	if !replies[2].Result.IsError || !strings.Contains(replies[2].Result.Content[0].Text, "exactly one of at or delay_minutes") {
		t.Fatalf("remind without a time = %+v", replies[2].Result)
	}
	if text := replies[3].Result.Content[0].Text; !strings.Contains(text, "rem_1") || !strings.Contains(text, "check CI") {
		t.Fatalf("remind_list = %q", text)
	}
	if replies[4].Result.IsError || !strings.Contains(replies[4].Result.Content[0].Text, "Cancelled rem_1") {
		t.Fatalf("remind_cancel = %+v", replies[4].Result)
	}
	if !replies[5].Result.IsError {
		t.Fatalf("remind_cancel without id = %+v", replies[5].Result)
	}
	if len(got) != 4 {
		t.Fatalf("requests = %+v", got)
	}
	if got[0].Method != http.MethodPost || got[0].Body["sessionId"] != "worker-1" || got[0].Body["dueAt"] != "2026-10-31T06:30:00Z" ||
		got[1].Body["dueAt"] != "2026-11-01T04:00:00Z" {
		t.Fatalf("create requests = %+v", got[:2])
	}
	if got[2].Method != http.MethodGet || got[2].Query != "sessionId=worker-1" ||
		got[3].Method != http.MethodDelete || got[3].Path != "/api/v1/reminders/rem_1" || got[3].Query != "sessionId=worker-1" {
		t.Fatalf("list/cancel requests = %+v", got[2:])
	}
}

func TestMCPRemindRejectsADelayOutsideTheWindow(t *testing.T) {
	setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "worker-1")
	// 307445736 minutes would overflow a time.Duration and wrap to about a minute.
	for _, minutes := range []int{-5, 43201, 307445736} {
		reply := runMCP(t, mcpCall("remind", map[string]any{"message": "x", "delay_minutes": minutes}))[0]
		if !reply.Result.IsError || !strings.Contains(reply.Result.Content[0].Text, "delay_minutes must be 1 to 43200") {
			t.Fatalf("delay_minutes=%d: %+v", minutes, reply.Result)
		}
	}
}

func TestMCPRemindRefusesOutsideASession(t *testing.T) {
	setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	replies := runMCP(t, mcpCall("remind_list", nil))
	if !replies[0].Result.IsError || !strings.Contains(replies[0].Result.Content[0].Text, "inside an Orchestrator session") {
		t.Fatalf("remind_list = %+v", replies[0].Result)
	}
}

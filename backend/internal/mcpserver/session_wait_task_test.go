package mcpserver

import (
	"strings"
	"testing"
	"time"
)

func TestSessionWaitUntilDoneWaitsForTheTask(t *testing.T) {
	fastWait(t, time.Millisecond)
	reads := 0
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/task": func() (int, string) {
			if reads++; reads < 3 {
				return 200, `{"status":"running","taskId":"ao-2:t1","sessionIds":["ao-2","ao-3"],"reason":"a report from worker ao-3 has not reached the orchestrator yet","fix":""}`
			}
			return 200, `{"status":"done","taskId":"ao-2:t1","sessionIds":["ao-2","ao-3"],"reason":"the orchestrator and its 1 worker(s) finished","fix":"","reply":"PR #7 is open"}`
		},
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "until": "done"})
	if isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, `"taskStatus":"done"`) || !strings.Contains(text, `"reply":"PR #7 is open"`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if reads != 3 {
		t.Errorf("reads = %d, want 3", reads)
	}
}

func TestSessionWaitUntilDoneTimesOutWhileRunning(t *testing.T) {
	fastWait(t, 10*time.Millisecond)
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/task": fixed(200, `{"status":"running","taskId":"ao-2:t1","sessionIds":["ao-2"],"reason":"the agent is working on it","fix":""}`),
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "until": "done", "timeoutSec": 1})
	if isError || !strings.Contains(text, `"timedOut":true`) || !strings.Contains(text, `"taskStatus":"running"`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
}

func TestSessionWaitUntilDoneRefusals(t *testing.T) {
	fastWait(t, time.Millisecond)
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/task": fixed(409, `{"code":"SESSION_MODE_MISMATCH","message":"session ao-2 is a terminal session; task status needs a Chat session"}`),
		"GET /api/v1/sessions/ao-3/task": fixed(404, `{"code":"ROUTE_NOT_FOUND","message":"GET /api/v1/sessions/ao-3/task has no handler"}`),
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2", "ao-3"}, "until": "done"})
	if isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, "terminal session") || !strings.Contains(text, "too old for until") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
}

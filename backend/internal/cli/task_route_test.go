package cli

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

func serveTaskRoute(w http.ResponseWriter, r *http.Request, root http.Handler, session string) {
	status, err := daemonTaskStatus(r, root, session, r.URL.Query().Get("turn"))
	var api apiResponseError
	switch {
	case errors.As(err, &api):
		envelope.WriteAPIError(w, r, api.StatusCode, "error", api.ErrorBody.Code, err.Error(), nil)
	case err != nil:
		envelope.WriteAPIError(w, r, http.StatusBadGateway, "bad_gateway", "TASK_STATUS_UNREADABLE", err.Error(), nil)
	default:
		envelope.WriteJSON(w, http.StatusOK, controllers.TaskStatusResponse(status))
	}
}

func (d *taskDaemon) count(key string) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	n := 0
	for _, r := range d.requests {
		if r == key {
			n++
		}
	}
	return n
}

const taskRouteKey = "GET /api/v1/sessions/repo-orch/task"

func TestTaskRouteRunsTheDoneRule(t *testing.T) {
	task := `{"id":"t1","state":"completed"}`
	reply := `{"id":"m1","turnId":"t1","sequence":3,"role":"assistant","text":"started a worker"}`
	answer := `{"id":"m2","turnId":"tD","sequence":9,"role":"assistant","text":"all done: tests pass"}`
	delivered := `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`

	d := doneTaskDaemon(t, task, spawnedW1, reply, `{"sessionId":"repo-w1","deliveryState":"pending"}`)
	d.taskRoute = true
	out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
	if got := taskJSON(t, out); got.Status != taskStatusRunning || !strings.Contains(got.Reason, "has not reached the orchestrator") {
		t.Fatalf("status with a pending report = %+v", got)
	}
	if d.count(taskRouteKey) != 1 || !strings.Contains(strings.Join(d.queries(), " "), "turn=t1") {
		t.Fatalf("route reads = %d, queries = %v", d.count(taskRouteKey), d.queries())
	}

	d = doneTaskDaemon(t, task+`,{"id":"tD","state":"completed"}`, spawnedW1, reply+","+answer, delivered)
	d.taskRoute = true
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--json")
	if got := taskJSON(t, out); err != nil || got.Status != taskStatusDone || got.Reply != "all done: tests pass" || got.TaskID != "repo-orch:t1" {
		t.Fatalf("wait = %+v, %v", got, err)
	}
}

func TestTaskRouteDefaultsToTheLatestTaskTurn(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"},{"id":"tD","state":"running"}`, spawnedW1,
		`{"id":"u1","turnId":"t1","sequence":1,"role":"user","text":"ship it"},{"id":"u2","turnId":"tD","sequence":5,"role":"user","text":"report","clientMessageId":"report-batch:ab12"}`,
		`{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`)
	got, err := daemonTaskStatus(httptest.NewRequest(http.MethodGet, "/api/v1/sessions/repo-orch/task", nil), d.handler, "repo-orch", "")
	if err != nil || got.TaskID != "repo-orch:t1" || got.Status != taskStatusRunning || !strings.Contains(got.Reason, "answering its workers' reports") {
		t.Fatalf("latest = %+v, %v", got, err)
	}
}

func TestTaskRouteRefusals(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-gone", 404, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"session not found"}`)
	d.set("GET /api/v1/sessions/repo-gone/conversation", 404, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"session not found"}`)
	d.set("GET /api/v1/sessions/repo-t", 200, `{"session":{"id":"repo-t","projectId":"repo","mode":"tui","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("GET /api/v1/sessions/repo-t/conversation", 409, `{"error":"conflict","code":"SESSION_MODE_MISMATCH","message":"terminal"}`)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/sessions/x/task", nil)
	for _, tc := range []struct {
		session, turn string
		status        int
		code          string
	}{
		{"repo-gone", "", http.StatusNotFound, "SESSION_NOT_FOUND"},
		{"repo-gone", "first", http.StatusNotFound, "SESSION_NOT_FOUND"},
		{"repo-t", "", http.StatusConflict, "SESSION_MODE_MISMATCH"},
		{"repo-t", "first", http.StatusConflict, "SESSION_MODE_MISMATCH"},
		{"repo-t", "tui-1800000000000", http.StatusConflict, "SESSION_MODE_MISMATCH"},
	} {
		_, err := daemonTaskStatus(req, d.handler, tc.session, tc.turn)
		var api interface{ APIStatus() (int, string) }
		if !errors.As(err, &api) {
			t.Fatalf("%s %q: err = %v", tc.session, tc.turn, err)
		}
		if status, code := api.APIStatus(); status != tc.status || code != tc.code {
			t.Errorf("%s %q: %d %s, want %d %s", tc.session, tc.turn, status, code, tc.status, tc.code)
		}
	}
}

func TestTaskRouteSubReadsKeepTheCaller(t *testing.T) {
	var seen []string
	root := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.RequestURI()+" "+r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"code":"SESSION_NOT_FOUND","message":"gone"}`))
	})
	req := httptest.NewRequest(http.MethodGet, "/api/v1/sessions/repo-1/task", nil)
	req.Header.Set("Authorization", "Bearer aot_scoped")
	_, _ = daemonTaskStatus(req, root, "repo-1", "first")
	if len(seen) == 0 || seen[0] != "GET /api/v1/sessions/repo-1 Bearer aot_scoped" {
		t.Fatalf("sub-reads = %q", seen)
	}
}

func TestTaskStatusReadsOnlyTheRouteWhenItExists(t *testing.T) {
	d := newTaskDaemon(t)
	d.set(taskRouteKey, 200, `{"status":"done","taskId":"repo-orch:t1","sessionIds":["repo-orch","repo-w1"],"reason":"the orchestrator and its 1 worker(s) finished","fix":"","reply":"merged","url":"http://x/s"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--json")
	got := taskJSON(t, out)
	if err != nil || got.Status != taskStatusDone || got.Reply != "merged" || got.URL != "http://x/s" || len(got.SessionIDs) != 2 {
		t.Fatalf("wait = %+v, %v", got, err)
	}
	for _, r := range d.requests {
		if r != taskRouteKey {
			t.Fatalf("read %s besides the route: %v", r, d.requests)
		}
	}
}

func TestTaskWaitOnAnOldHostTriesTheRouteOnce(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", `{"sessionId":"repo-w1","deliveryState":"pending"}`)
	polls := 0
	d.setFunc("GET /api/v1/reports", func() (int, string) {
		if polls++; polls < 3 {
			return 200, `{"recordsDeliveredTurn":true,"reports":[{"sessionId":"repo-w1","deliveryState":"claimed"}]}`
		}
		return 200, `{"recordsDeliveredTurn":true,"reports":[{"sessionId":"repo-w1","deliveryState":"abandoned"}]}`
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--json")
	if got := taskJSON(t, out); err != nil || got.Status != taskStatusDone {
		t.Fatalf("wait = %+v, %v", got, err)
	}
	if n := d.count(taskRouteKey); n != 1 || polls < 3 {
		t.Fatalf("route tried %d times over %d polls, want once", n, polls)
	}
}

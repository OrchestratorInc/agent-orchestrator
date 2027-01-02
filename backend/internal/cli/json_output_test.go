package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"
)

func TestJSONOutputOnSendAndTheSmallCommands(t *testing.T) {
	cfg := setConfigEnv(t)
	clearCallerEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	created := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	sent, deleted, endState := false, false, "idle"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /api/v1/sessions/api-1/send":
			sent = true
			_, _ = w.Write([]byte(`{"ok":true,"sessionId":"api-1","url":"https://orchestrator.inc/open/session/p/api-1"}`))
		case "POST /api/v1/sessions/api-1/conversation/steer-or-send":
			_, _ = w.Write([]byte(`{"outcome":"steered","activityId":"activity-1"}`))
		case "GET /api/v1/sessions/api-1/history":
			_ = json.NewEncoder(w).Encode(map[string]any{"total": 2, "turns": []any{
				map[string]any{"userRequest": "run the tests", "agentResponse": "All 12 tests pass."},
			}})
		case "GET /api/v1/sessions/api-1":
			state, at := "idle", created
			if sent {
				state, at = endState, created.Add(time.Minute)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]any{
				"id": "api-1", "status": "idle", "createdAt": created, "statusReadiness": "ready",
				"activity": map[string]any{"state": state, "lastActivityAt": at},
			}})
		case "DELETE /api/v1/sessions/api-1":
			deleted = true
			_, _ = w.Write([]byte(`{"ok":true,"sessionId":"api-1"}`))
		case "DELETE /api/v1/access/tokens/tok_1":
			w.WriteHeader(http.StatusNoContent)
		case "POST /api/v1/prs/12/resolve-comments":
			_, _ = w.Write([]byte(`{"ok":true,"resolved":2}`))
		default:
			if strings.HasPrefix(r.URL.Path, "/internal/") {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	clock := created.Add(time.Hour)
	deps := Deps{
		ProcessAlive: func(int) bool { return true },
		Now:          func() time.Time { return clock },
		Sleep:        func(d time.Duration) { clock = clock.Add(d) },
	}
	run := func(wantExit int, args ...string) map[string]any {
		t.Helper()
		out, _, err := executeCLI(t, deps, args...)
		if ExitCode(err) != wantExit {
			t.Fatalf("ao %s: exit %d (%v), want %d", strings.Join(args, " "), ExitCode(err), err, wantExit)
		}
		got := map[string]any{}
		if strings.TrimSpace(out) == "" {
			return got
		}
		if err := json.Unmarshal([]byte(out), &got); err != nil {
			t.Fatalf("ao %s must print one JSON object, got %q: %v", strings.Join(args, " "), out, err)
		}
		return got
	}

	if got := run(0, "send", "--session", "api-1", "--message", "run the tests", "--json"); got["sessionId"] != "api-1" || got["wait"] != nil ||
		got["url"] != "https://orchestrator.inc/open/session/p/api-1" {
		t.Errorf("send --json = %v", got)
	}
	if got := run(0, "send", "api-1", "run the tests", "--json"); got["sessionId"] != "api-1" {
		t.Errorf("positional send --json = %v", got)
	}
	sent = false
	got := run(0, "send", "--session", "api-1", "--message", "run the tests", "--wait", "--json")
	if wait, _ := got["wait"].(map[string]any); got["reply"] != "All 12 tests pass." || wait["state"] != "idle" || wait["sessionId"] != "api-1" {
		t.Errorf("send --wait --json must carry the wait outcome and the reply: %v", got)
	}
	got = run(0, "send", "--session", "api-1", "--message", "run the tests", "--steer", "--client-message-id", "m-1", "--json")
	if delivery, _ := got["delivery"].(map[string]any); got["clientMessageId"] != "m-1" || delivery["outcome"] != "steered" {
		t.Errorf("send --steer --json must carry the delivery: %v", got)
	}

	sent, endState = false, "waiting_input"
	got = run(3, "send", "--session", "api-1", "--message", "run the tests", "--wait", "--json")
	if wait, _ := got["wait"].(map[string]any); wait["state"] != "needs_input" || got["reply"] != nil {
		t.Errorf("a wait that ends on a question must still print the object, without a reply: %v", got)
	}
	sent, endState = false, "active"
	got = run(4, "send", "--session", "api-1", "--message", "run the tests", "--wait", "--timeout", "10s", "--json")
	if wait, _ := got["wait"].(map[string]any); wait["timedOut"] != true || got["reply"] != nil {
		t.Errorf("a wait that times out must still print the object, without a reply: %v", got)
	}

	if got := run(2, "session", "delete", "api-1", "--json"); len(got) != 0 || deleted {
		t.Errorf("session delete --json without --yes must be refused before anything is deleted: %v, deleted %v", got, deleted)
	}
	if got := run(2, "session", "cleanup", "--json"); len(got) != 0 {
		t.Errorf("session cleanup --json without --yes or --dry-run must be refused: %v", got)
	}
	if got := run(0, "session", "delete", "api-1", "--yes", "--json"); got["sessionId"] != "api-1" || !deleted {
		t.Errorf("session delete --yes --json = %v, deleted %v", got, deleted)
	}
	if got := run(0, "token", "revoke", "tok_1", "--json"); got["revoked"] != "tok_1" {
		t.Errorf("token revoke --json = %v", got)
	}
	if got := run(0, "pr", "resolve-comments", "12", "c1", "c2", "--json"); got["resolved"] != float64(2) {
		t.Errorf("pr resolve-comments --json = %v", got)
	}
}

func TestSendSurvivesACutOffReceipt(t *testing.T) {
	cfg := setConfigEnv(t)
	clearCallerEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	sends := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /api/v1/sessions/api-1/send":
			sends++
			_, _ = w.Write([]byte(`{"ok":true,"sessionId":"api-1","url":"https://orch`))
		default:
			if strings.HasPrefix(r.URL.Path, "/internal/") {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	if _, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests"); err != nil || sends != 1 {
		t.Fatalf("plain send with a cut-off receipt: err %v, sends %d; want success after one send", err, sends)
	}
	out, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--json")
	if err != nil || sends != 2 || !strings.Contains(out, `"sessionId": "api-1"`) {
		t.Fatalf("send --json with a cut-off receipt: err %v, sends %d, out %s; want success after one more send", err, sends, out)
	}
}

func TestEveryCommandPrintsJSONOrRefusesIt(t *testing.T) {
	root := NewRootCommand(Deps{})
	root.InitDefaultHelpCmd()
	seen := map[string]bool{}
	var walk func(cmd *cobra.Command, marked bool)
	walk = func(cmd *cobra.Command, marked bool) {
		marked = marked || cmd.Annotations[jsonAnnotation] == "true"
		path := cmd.CommandPath()
		_, refused := jsonRefused[path]
		switch {
		case refused && marked:
			t.Errorf("`%s` is in jsonRefused but is also marked as printing JSON", path)
		case refused:
			seen[path] = true
		case cmd.Runnable() && !marked:
			t.Errorf("`%s` must print JSON under --json (bindJSON or markJSON) or be listed in jsonRefused", path)
		}
		for _, sub := range cmd.Commands() {
			walk(sub, marked)
		}
	}
	walk(root, false)
	for path := range jsonRefused {
		if !seen[path] {
			t.Errorf("jsonRefused lists `%s`, which is not a command", path)
		}
	}
}

func TestJSONErrorsAndRefusals(t *testing.T) {
	setConfigEnv(t)
	errorObject := func(args ...string) cliErrorBody {
		t.Helper()
		out, _, err := executeCLIRoot(t, Deps{}, args...)
		if err == nil || out != "" {
			t.Fatalf("ao %s: err %v, stdout %q; want a failure with nothing on stdout", strings.Join(args, " "), err, out)
		}
		var buf strings.Builder
		PrintError(&buf, err)
		var got map[string]cliErrorBody
		if err := json.Unmarshal([]byte(buf.String()), &got); err != nil {
			t.Fatalf("ao %s: stderr must be one JSON object, got %q: %v", strings.Join(args, " "), buf.String(), err)
		}
		return got["error"]
	}
	if got := errorObject("completion", "zsh", "--json"); got.ExitCode != 2 || !strings.Contains(got.Message, "does not take --json") {
		t.Errorf("a refused command must fail with a usage error: %+v", got)
	}
	if got := errorObject("status", "--no-such-flag", "--json"); got.ExitCode != 2 || !strings.Contains(got.Message, "no-such-flag") || got.Hint == "" {
		t.Errorf("a flag error must still be a JSON object: %+v", got)
	}
	if got := errorObject("no-such-command", "--json"); got.ExitCode != 1 || got.Message == "" {
		t.Errorf("an unknown command must still be a JSON object: %+v", got)
	}
	if got := errorObject("status", "--json=false", "--json", "extra"); got.ExitCode != 2 {
		t.Errorf("an args error after parsing must follow the last --json: %+v", got)
	}

	var daemonErr strings.Builder
	PrintError(&daemonErr, jsonModeError{apiResponseError{StatusCode: 404, ErrorBody: apiError{Message: "Unknown session", Code: "SESSION_NOT_FOUND", RequestID: "req-1"}}})
	if want := `"code":"SESSION_NOT_FOUND","requestId":"req-1","exitCode":1,"hint":"list session ids with ` + "`ao session ls`" + `","suggestions":[]}}` + "\n"; !strings.HasSuffix(daemonErr.String(), want) {
		t.Errorf("a daemon error must carry its code and request id on one line: %q", daemonErr.String())
	}

	_, _, err := executeCLIRoot(t, Deps{}, "status", "--no-such-flag")
	var buf strings.Builder
	PrintError(&buf, err)
	var plain strings.Builder
	WriteError(&plain, err)
	if buf.String() != plain.String() || !strings.HasPrefix(buf.String(), "unknown flag: --no-such-flag\n") {
		t.Errorf("without --json the error stays plain text: %q", buf.String())
	}

	out, _, err := executeCLIRoot(t, Deps{}, "version", "--json")
	var version map[string]string
	if err != nil || json.Unmarshal([]byte(out), &version) != nil || version["version"] != Version {
		t.Errorf("version --json = %q, %v", out, err)
	}
}

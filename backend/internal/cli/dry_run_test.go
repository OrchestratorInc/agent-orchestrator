package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
)

func TestDryRunAsksOnlyForAVerdict(t *testing.T) {
	cfg := setConfigEnv(t)
	clearCallerEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv(agentTokenEnv, "")
	var requests []string
	var checked accessCheckRequest
	verdict := `{"action":"session.send","level":"operate","grant":"operate","target":{"session":"web-12","project":"notes-app"},"allowed":true}`
	status, probeStatus := http.StatusOK, http.StatusOK
	probeAllowed := `{"allowed":true}`
	probeVerdict := probeAllowed
	sessions := `{"sessions":[{"id":"web-9","projectId":"notes-app","isTerminated":true}]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/telemetry/") {
			return
		}
		requests = append(requests, r.Method+" "+r.URL.Path)
		switch {
		case r.URL.Path == accessCheckPath:
			_ = json.NewDecoder(r.Body).Decode(&checked)
			if strings.HasSuffix(checked.Path, "/probe") {
				w.WriteHeader(max(status, probeStatus))
				_, _ = io.WriteString(w, probeVerdict)
				return
			}
			w.WriteHeader(status)
			_, _ = io.WriteString(w, verdict)
		case strings.HasPrefix(r.URL.Path, "/api/v1/projects/"):
			_, _ = io.WriteString(w, `{"project":{"id":"notes-app","config":{"worker":{"agent":"codex"}}}}`)
		case r.Method == http.MethodGet:
			_, _ = io.WriteString(w, sessions)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	run := func(args ...string) (string, error) {
		requests, checked = nil, accessCheckRequest{}
		out, _, err := executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
		return out, err
	}
	onlyTheCheck := func(name string) {
		t.Helper()
		if len(requests) != 1 || requests[0] != "POST "+accessCheckPath {
			t.Errorf("%s: requests %q, want only the check", name, requests)
		}
	}

	out, err := run("send", "--session", "web-12", "--message", "rebase please", "--dry-run")
	want := "Would run session.send on web-12\n  project  notes-app\n  needs    operate\n  you have operate\nAllowed. Nothing was sent.\n"
	if err != nil || out != want {
		t.Errorf("an allowed send: %v\n%s", err, out)
	}
	onlyTheCheck("an allowed send")
	body, _ := checked.Body.(map[string]any)
	if message, _ := body["message"].(string); checked.Method != http.MethodPost || checked.Path != "/api/v1/sessions/web-12/send" || !strings.HasSuffix(message, "rebase please") {
		t.Errorf("the check names the wrong call: %+v", checked)
	}

	verdict = `{"action":"session.steer","level":"operate","target":{"session":"web-12"},"allowed":true}`
	out, err = run("send", "--session", "web-12", "--message", "hi", "--steer", "--dry-run")
	if err != nil || out != "Would run session.steer on web-12\n  needs    operate\n  you have no limit\nAllowed. Nothing was sent.\n" {
		t.Errorf("an allowed steer: %v\n%s", err, out)
	}
	onlyTheCheck("an allowed steer")

	verdict = `{"action":"session.kill","level":"operate","grant":"read","target":{"session":"web-12"},"allowed":false,"reason":"level","message":"this grant is read, and session.kill needs operate"}`
	out, err = run("session", "kill", "web-12", "--dry-run")
	if ExitCode(err) != exitRefused || err.Error() != "this grant is read, and session.kill needs operate" ||
		out != "Would run session.kill on web-12\n  needs    operate\n  you have read\nRefused. Nothing was changed.\n" {
		t.Errorf("a refused kill: exit %d, %v\n%s", ExitCode(err), err, out)
	}
	onlyTheCheck("a refused kill")

	for _, mode := range []struct{ flag, path string }{{"--dry-run", "/api/v1/orchestrators"}, {"--worker", "/api/v1/orchestrators/delegate"}} {
		verdict = `{"action":"orchestrator.spawn","level":"operate","grant":"read","target":{"project":"notes-app"},"allowed":false,"reason":"level","message":"this grant is read, and orchestrator.spawn needs operate"}`
		out, err = run("task", "start", "tidy the readme", "--project", "notes-app", "--dry-run", mode.flag)
		changing := slices.DeleteFunc(slices.Clone(requests), func(request string) bool { return strings.HasPrefix(request, "GET ") })
		if ExitCode(err) != exitRefused || len(changing) != 2 || checked.Path != mode.path ||
			out != "Would run orchestrator.spawn\n  project  notes-app\n  needs    operate\n  you have read\nRefused. Nothing was changed.\n" {
			t.Errorf("task start %s: exit %d, %v, check %q, changing %q\n%s", mode.flag, ExitCode(err), err, checked.Path, changing, out)
		}
	}

	verdict = `{"action":"session.spawn","level":"operate","grant":"read","target":{"project":"notes-app"},"allowed":false,"reason":"level","message":"this grant is read, and session.spawn needs operate"}`
	out, err = run("spawn", "--name", "w", "--project", "notes-app", "--prompt", "fix it", "--dry-run")
	changing := slices.DeleteFunc(slices.Clone(requests), func(request string) bool { return strings.HasPrefix(request, "GET ") })
	if ExitCode(err) != exitRefused || len(changing) != 1 || checked.Path != "/api/v1/sessions" ||
		out != "Would run session.spawn\n  project  notes-app\n  needs    operate\n  you have read\nRefused. Nothing was changed.\n" {
		t.Errorf("spawn: exit %d, %v, check %q, changing %q\n%s", ExitCode(err), err, checked.Path, changing, out)
	}

	probeVerdict = `{"grant":"operate","allowed":false,"reason":"catalog","message":"the action catalog has no entry for the probe"}`
	out, err = run("task", "start", "tidy the readme", "--project", "notes-app", "--dry-run")
	if ExitCode(err) != exitRefused || err.Error() != "the action catalog has no entry for the probe" || checked.Path != "/api/v1/agents/codex/probe" ||
		out != "Would run POST /api/v1/agents/codex/probe\n  you have operate\nRefused. Nothing was changed.\n" {
		t.Errorf("task start with a refused probe: exit %d, %v, check %q\n%s", ExitCode(err), err, checked.Path, out)
	}
	probeVerdict = probeAllowed

	probeStatus, verdict = http.StatusServiceUnavailable, `{"action":"orchestrator.spawn","level":"operate","target":{"project":"notes-app"},"allowed":true}`
	out, err = run("task", "start", "tidy the readme", "--project", "notes-app", "--worker", "--dry-run")
	if err == nil || strings.Contains(out, "Allowed") || !strings.Contains(out, "check agent codex") {
		t.Errorf("task start --worker with an unreadable probe check: %v\n%s", err, out)
	}
	probeStatus = http.StatusOK

	sessions = `{"sessions":[{"id":"web-3","projectId":"notes-app","harness":"codex"},{"id":"web-4","projectId":"notes-app","harness":"codex"}]}`
	for _, allowed := range []bool{true, false} {
		verdict = `{"action":"session.switch-agent","level":"operate","grant":"read","target":{"session":"web-3"},"allowed":false,"message":"this grant is read, and session.switch-agent needs operate"}`
		want, wantExit := "Would run session.switch-agent on web-3\n  needs    operate\n  you have read\nRefused. Nothing was changed.\n", exitRefused
		if allowed {
			verdict = `{"action":"session.switch-agent","level":"operate","target":{"session":"web-3"},"allowed":true}`
			want, wantExit = "Would run session.switch-agent on web-3\n  needs    operate\n  you have no limit\nAllowed. Nothing was changed.\n", 0
		}
		out, err = run("session", "switch", "--from", "codex", "claude", "--dry-run")
		changing := slices.DeleteFunc(slices.Clone(requests), func(request string) bool { return strings.HasPrefix(request, "GET ") })
		if ExitCode(err) != wantExit || out != want || len(changing) != 1 || checked.Path != "/api/v1/sessions/web-3/provider-switch" {
			t.Errorf("switch --from, allowed %v: exit %d, %v, changing %q\n%s", allowed, ExitCode(err), err, changing, out)
		}
	}
	sessions = `{"sessions":[{"id":"web-9","projectId":"notes-app","isTerminated":true}]}`

	status, verdict = http.StatusNotFound, `{"code":"ROUTE_NOT_FOUND","message":"route not found"}`
	out, err = run("session", "kill", "web-12", "--dry-run")
	if ExitCode(err) != 1 || !strings.Contains(err.Error(), "--dry-run needs a newer Orchestrator") || out != "" {
		t.Errorf("a machine without the check: exit %d, %v\n%s", ExitCode(err), err, out)
	}
	onlyTheCheck("a machine without the check")
	out, err = run("task", "start", "tidy the readme", "--project", "notes-app", "--worker", "--dry-run")
	if !strings.Contains(out, "--dry-run needs a newer Orchestrator") || strings.Contains(out, "could not confirm") {
		t.Errorf("task start --worker on a machine without the check: %v\n%s", err, out)
	}
	sessions = `{"sessions":[{"id":"web-3","projectId":"notes-app","harness":"codex"}]}`
	_, err = run("session", "switch", "--from", "codex", "claude", "--dry-run")
	if err == nil || !strings.Contains(err.Error(), "--dry-run needs a newer Orchestrator") || strings.Contains(err.Error(), "may still have completed") {
		t.Errorf("session switch on a machine without the check: %v", err)
	}

	out, err = run("session", "cleanup", "--dry-run")
	if err != nil || !strings.Contains(out, "(dry-run: no sessions were removed)") || len(requests) != 1 || !strings.HasPrefix(requests[0], "GET ") {
		t.Errorf("session cleanup keeps its own --dry-run: %v, requests %q\n%s", err, requests, out)
	}
}

func TestDryRunThroughTheRealDaemon(t *testing.T) {
	accessDaemon(t)
	clearCallerEnv(t)
	t.Setenv(caller.ShellTerminalEnv, "")
	run := func(args ...string) (string, error) {
		out, _, err := executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
		return out, err
	}
	out, err := run("send", "--session", "api-1", "--message", "hi", "--dry-run")
	if err != nil || out != "Would run session.send on api-1\n  needs    operate\n  you have no limit\nAllowed. Nothing was sent.\n" {
		t.Errorf("the user: %v\n%s", err, out)
	}

	out, err = run("token", "create", "reader", "--level", "read", "--json")
	var created struct{ Secret string }
	if err != nil || json.Unmarshal([]byte(out), &created) != nil || created.Secret == "" {
		t.Fatalf("token create: %v %s", err, out)
	}
	t.Setenv(agentTokenEnv, created.Secret)
	out, err = run("send", "--session", "api-1", "--message", "hi", "--dry-run")
	if ExitCode(err) != exitRefused || err.Error() != "this grant is read, and session.send needs operate" ||
		out != "Would run session.send on api-1\n  needs    operate\n  you have read\nRefused. Nothing was sent.\n" {
		t.Errorf("a read token: exit %d, %v\n%s", ExitCode(err), err, out)
	}

	t.Setenv(agentTokenEnv, "")
	t.Setenv("AO_SESSION_ID", "api-1")
	out, err = run("call", "webhook.delete", "--dry-run", "--json")
	var verdict accessCheckResponse
	if ExitCode(err) != exitRefused || json.Unmarshal([]byte(out), &verdict) != nil || verdict.Allowed || verdict.Code != "WEBHOOK_REQUIRES_USER" {
		t.Errorf("an agent session's dry run: exit %d, %v\n%s", ExitCode(err), err, out)
	}
	_, realErr := run("call", "webhook.delete")
	if ExitCode(realErr) != exitRefused || verdict.Message == "" || !strings.Contains(realErr.Error(), verdict.Message) {
		t.Errorf("the same call for real: exit %d, %v, want the dry run's message %q", ExitCode(realErr), realErr, verdict.Message)
	}
}

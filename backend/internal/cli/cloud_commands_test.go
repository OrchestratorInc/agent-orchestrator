package cli

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func cloudSessionJSON(overrides map[string]any) map[string]any {
	s := map[string]any{
		"id": fakeSessionID, "orgId": fakeOrgID, "projectId": fakeProjectID, "kind": "worker", "harness": "codex",
		"displayName": "Fix the login bug", "branch": "ao/fix", "interfaceMode": "chat", "activityState": "idle",
		"status": "working", "runtimeConnected": false, "isTerminated": false, "createdAt": "2026-12-05T10:00:00Z", "updatedAt": "2026-12-05T10:00:00Z",
	}
	for k, v := range overrides {
		s[k] = v
	}
	return s
}

func projectJSON() map[string]any {
	return map[string]any{
		"id": fakeProjectID, "orgId": fakeOrgID, "displayName": "api", "repositoryUrl": "https://github.com/acme/api",
		"defaultBranch": "main", "createdAt": "2026-12-01T10:00:00Z", "updatedAt": "2026-12-01T10:00:00Z",
		"config": map[string]any{
			"worker":       map[string]any{"agent": "codex"},
			"orchestrator": map[string]any{"agent": "claude-code"},
			"postCreate":   []any{"npm ci"},
		},
	}
}

const orgBase = "/api/cloud/v1/orgs/" + fakeOrgID

func signedIn(t *testing.T) *fakeCloud {
	t.Helper()
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	return f
}

// `ao cloud org use` keeps the organization's kind for usage counts, and a
// picked organization needs no /me afterwards.
func TestCloudOrgUseKeepsTheKind(t *testing.T) {
	f := signedIn(t)
	if out, _, err := runCloud(t, "cloud", "org", "use", "mine"); err != nil {
		t.Fatalf("org use: %q %v", out, err)
	}
	auth, _ := readSavedCloudAuth(t)
	if auth.ActiveOrgID != fakeOrg2ID || auth.ActiveOrgKind != "personal" {
		t.Fatalf("saved org = %q %q", auth.ActiveOrgID, auth.ActiveOrgKind)
	}
	f.json("GET /api/cloud/v1/orgs/"+fakeOrg2ID+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	before := f.count("GET", "/api/cloud/v1/me")
	if _, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
		t.Fatal(err)
	}
	if f.count("GET", "/api/cloud/v1/me") != before {
		t.Fatal("a picked organization should not need /me")
	}
}

func TestCloudSessionCreateRequestShape(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/projects/"+fakeProjectID, 200, map[string]any{"project": projectJSON()})
	f.json("POST "+orgBase+"/sessions", 201, map[string]any{"session": cloudSessionJSON(nil)})
	out, _, err := runCloudIn(t, "Fix the login bug\nmore detail", "cloud", "session", "create", "--project", fakeProjectID,
		"--prompt", "-", "--model", "gpt-5.6-terra", "--effort", "low", "--interface", "chat", "--branch", "ao/fix", "--json")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	req := f.last("POST", orgBase+"/sessions")
	if req.Header.Get("Idempotency-Key") == "" {
		t.Fatal("create sent no Idempotency-Key")
	}
	body := req.json(t)
	want := map[string]any{"projectId": fakeProjectID, "kind": "worker", "harness": "codex", "prompt": "Fix the login bug\nmore detail",
		"displayName": "Fix the login bug", "model": "gpt-5.6-terra", "reasoningEffort": "low", "interfaceMode": "chat", "branch": "ao/fix"}
	for k, v := range want {
		if body[k] != v {
			t.Errorf("body[%s] = %v, want %v", k, body[k], v)
		}
	}
	if len(body) != len(want) {
		t.Errorf("body = %v, want exactly %v", body, want)
	}
	var res cloudWaitResult
	if err := json.Unmarshal([]byte(out), &res); err != nil || res.Status != cloudStatusStarting || res.Session["id"] != fakeSessionID {
		t.Fatalf("output = %s (%v)", out, err)
	}
}

func TestCloudSessionCreateOrchestratorUsesTheProjectAgent(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/projects", 200, map[string]any{"items": []any{projectJSON()}, "page": map[string]any{"hasMore": false}})
	f.json("GET "+orgBase+"/projects/"+fakeProjectID, 200, map[string]any{"project": projectJSON()})
	f.json("POST "+orgBase+"/sessions", 201, map[string]any{"session": cloudSessionJSON(map[string]any{"kind": "orchestrator"})})
	if _, _, err := runCloud(t, "cloud", "session", "create", "--project", "api", "--kind", "orchestrator"); err != nil {
		t.Fatal(err)
	}
	body := f.last("POST", orgBase+"/sessions").json(t)
	if body["harness"] != "claude-code" || body["kind"] != "orchestrator" || body["displayName"] != "Orchestrator" || body["projectId"] != fakeProjectID {
		t.Fatalf("body = %v", body)
	}
}

func TestCloudSessionCreateValidation(t *testing.T) {
	signedIn(t)
	for name, args := range map[string][]string{
		"no project":    {"--prompt", "x"},
		"no prompt":     {"--project", fakeProjectID},
		"bad interface": {"--project", fakeProjectID, "--prompt", "x", "--interface", "web"},
		"bad effort":    {"--project", fakeProjectID, "--prompt", "x", "--effort", "huge"},
		"bad kind":      {"--project", fakeProjectID, "--prompt", "x", "--kind", "boss"},
		"bad approval":  {"--project", fakeProjectID, "--prompt", "x", "--approval-mode", "yolo"},
		"unknown flag":  {"--project", fakeProjectID, "--prompt", "x", "--standalone"},
	} {
		_, _, err := runCloud(t, append([]string{"cloud", "session", "create"}, args...)...)
		if ExitCode(err) != 2 {
			t.Errorf("%s: err = %v (exit %d), want 2", name, err, ExitCode(err))
		}
	}
}

func TestCloudSessionCreateWaitExitCodes(t *testing.T) {
	for name, tc := range map[string]struct {
		after map[string]any
		exit  int
		state string
	}{
		"running":        {map[string]any{"runtimeConnected": true, "activityState": "active"}, 0, cloudStatusRunning},
		"startup failed": {map[string]any{"startupError": map[string]any{"code": "repository_checkout_failed", "message": "no access"}}, 1, cloudStatusFailed},
		"needs you":      {map[string]any{"runtimeConnected": true, "activityState": "waiting_input"}, exitNeedsInput, cloudStatusNeedsInput},
		"still starting": {nil, exitTimedOut, cloudStatusStarting},
		// AO Cloud marks a chat session active once its first turn is queued;
		// started means the sandbox connected, and a failed one is a failure.
		"queued, not connected": {map[string]any{"activityState": "active", "runtimeState": "provisioning"}, exitTimedOut, cloudStatusStarting},
		"sandbox failed":        {map[string]any{"activityState": "active", "runtimeState": "failed", "runtimeError": "docker engine returned 500"}, 1, cloudStatusFailed},
		"runtime error":         {map[string]any{"activityState": "active", "runtimeError": "docker engine returned 500"}, 1, cloudStatusFailed},
		"waiting for capacity":  {map[string]any{"startupError": map[string]any{"code": "capacity_unavailable", "message": "no room"}, "runtimeState": "requested"}, exitTimedOut, cloudStatusStarting},
		"capacity gave up":      {map[string]any{"startupError": map[string]any{"code": "capacity_unavailable", "message": "no room"}, "runtimeState": "terminated"}, 1, cloudStatusFailed},
	} {
		t.Run(name, func(t *testing.T) {
			f := signedIn(t)
			f.json("POST "+orgBase+"/sessions", 201, map[string]any{"session": cloudSessionJSON(nil)})
			f.json("GET "+orgBase+"/sessions/"+fakeSessionID, 200, map[string]any{"session": cloudSessionJSON(tc.after)})
			deps := (&fakeClock{}).deps()
			deps.ProcessAlive = func(int) bool { return false }
			out, _, err := executeCLI(t, deps, "cloud", "session", "create", "--project", fakeProjectID, "--agent", "codex", "--prompt", "go", "--wait", "--timeout", "1m", "--json")
			if ExitCode(err) != tc.exit {
				t.Fatalf("exit = %d (%v), want %d", ExitCode(err), err, tc.exit)
			}
			var res cloudWaitResult
			if err := json.Unmarshal([]byte(out), &res); err != nil || res.Status != tc.state {
				t.Fatalf("output = %s (%v), want status %s", out, err, tc.state)
			}
		})
	}
}

func TestCloudSessionCommandsRequestShapes(t *testing.T) {
	f := signedIn(t)
	sessionPath := orgBase + "/sessions/" + fakeSessionID
	f.json("GET "+orgBase+"/sessions", 200, map[string]any{"items": []any{cloudSessionJSON(nil), cloudSessionJSON(map[string]any{"id": "77777777-7777-4777-8777-777777777777", "isTerminated": true})}, "page": map[string]any{"hasMore": true, "nextCursor": "c2"}})
	f.json("GET "+sessionPath, 200, map[string]any{"session": cloudSessionJSON(map[string]any{"activeTurn": map[string]any{"id": "88888888-8888-4888-8888-888888888888", "state": "running"}})})
	f.json("POST "+sessionPath+"/messages", 202, map[string]any{"event": map[string]any{"sequence": 9, "type": "chat.user_message"}})
	f.json("POST "+sessionPath+"/turns/88888888-8888-4888-8888-888888888888/cancel", 202, map[string]any{"ok": true})
	f.json("DELETE "+sessionPath, 202, map[string]any{"session": map[string]any{"id": fakeSessionID}})
	f.json("POST "+sessionPath+"/resume", 202, map[string]any{"session": map[string]any{"id": fakeSessionID}})
	f.json("PATCH "+sessionPath, 200, map[string]any{"session": cloudSessionJSON(map[string]any{"displayName": "New"})})

	out, _, err := runCloudIn(t, "please also add tests", "cloud", "session", "send", fakeSessionID, "-")
	if err != nil || !strings.Contains(out, "Sent to "+fakeSessionID) {
		t.Fatalf("send: %q %v", out, err)
	}
	send := f.last("POST", sessionPath+"/messages")
	if send.json(t)["text"] != "please also add tests" || send.Header.Get("Idempotency-Key") == "" {
		t.Fatalf("send = %s %v", send.Body, send.Header)
	}

	if out, _, err = runCloud(t, "cloud", "session", "interrupt", fakeSessionID); err != nil || !strings.Contains(out, "Stopping") {
		t.Fatalf("interrupt: %q %v", out, err)
	}
	f.last("POST", sessionPath+"/turns/88888888-8888-4888-8888-888888888888/cancel")

	if _, _, err = runCloud(t, "cloud", "session", "end", fakeSessionID, "--delete-artifacts"); err != nil {
		t.Fatal(err)
	}
	if q := f.last("DELETE", sessionPath).Query; q != "deleteArtifacts=true" {
		t.Fatalf("end query = %q", q)
	}

	if _, _, err = runCloud(t, "cloud", "session", "resume", fakeSessionID); err != nil {
		t.Fatal(err)
	}
	f.last("POST", sessionPath+"/resume")

	if _, _, err = runCloud(t, "cloud", "session", "rename", fakeSessionID, "New"); err != nil {
		t.Fatal(err)
	}
	if f.last("PATCH", sessionPath).json(t)["displayName"] != "New" {
		t.Fatal("rename body")
	}

	out, _, err = runCloud(t, "cloud", "session", "open", fakeSessionID, "--json")
	if err != nil || !strings.Contains(out, "ao://sessions/"+fakeProjectID+"/"+fakeSessionID) {
		t.Fatalf("open: %q %v", out, err)
	}
}

// `ao cloud session send --wait` waits for the agent's answer.
func TestCloudSessionSendWaitsForTheAnswer(t *testing.T) {
	f := signedIn(t)
	sessionPath := orgBase + "/sessions/" + fakeSessionID
	f.json("POST "+sessionPath+"/messages", 202, map[string]any{"event": map[string]any{"sequence": 9}})
	f.json("GET "+sessionPath, 200, map[string]any{"session": cloudSessionJSON(map[string]any{"runtimeConnected": true, "activityState": "idle", "activeTurn": map[string]any{"id": "t1", "state": "completed"}})})
	file := filepath.Join(t.TempDir(), "msg.txt")
	if err := os.WriteFile(file, []byte("from a file"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, _, err := runCloud(t, "cloud", "session", "send", fakeSessionID, "--file", file, "--wait", "--json")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	var res cloudWaitResult
	if json.Unmarshal([]byte(out), &res) != nil || res.Status != cloudStatusIdle {
		t.Fatalf("send --wait = %s", out)
	}
	if f.last("POST", sessionPath+"/messages").json(t)["text"] != "from a file" {
		t.Fatal("--file body")
	}
}

func TestCloudSessionResumeRestoresAnEndedSession(t *testing.T) {
	f := signedIn(t)
	sessionPath := orgBase + "/sessions/" + fakeSessionID
	f.json("GET "+sessionPath, 200, map[string]any{"session": cloudSessionJSON(map[string]any{"isTerminated": true})})
	f.json("POST "+sessionPath+"/restore", 202, map[string]any{"session": map[string]any{"id": fakeSessionID, "restored": true}})
	if _, _, err := runCloud(t, "cloud", "session", "resume", fakeSessionID); err != nil {
		t.Fatal(err)
	}
	f.last("POST", sessionPath+"/restore")
}

func TestCloudSessionTranscript(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/sessions/"+fakeSessionID+"/chat-events", 200, map[string]any{
		"hasMore": false, "nextAfter": 5,
		"events": []any{
			map[string]any{"sequence": 1, "type": "chat.user_message", "payload": map[string]any{"text": "Add a test", "senderName": "Pat"}},
			map[string]any{"sequence": 2, "type": "chat.assistant_delta", "payload": map[string]any{"text": "Adding ", "stream": "stdout"}},
			map[string]any{"sequence": 3, "type": "chat.assistant_delta", "payload": map[string]any{"text": "it now.", "stream": "stdout"}},
			map[string]any{"sequence": 4, "type": "chat.assistant_delta", "payload": map[string]any{"text": "noise", "stream": "stderr"}},
			map[string]any{"sequence": 5, "type": "chat.turn_completed", "payload": map[string]any{}},
		},
	})
	out, _, err := runCloud(t, "cloud", "session", "transcript", fakeSessionID)
	if err != nil {
		t.Fatal(err)
	}
	if out != "Pat:\nAdd a test\n\nAgent:\nAdding it now.\n" {
		t.Fatalf("transcript = %q", out)
	}
	if q := f.last("GET", orgBase+"/sessions/"+fakeSessionID+"/chat-events").Query; q != "after=0&limit=500" {
		t.Fatalf("query = %q", q)
	}
}

func TestCloudProjectCommands(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/projects", 200, map[string]any{"items": []any{projectJSON()}, "page": map[string]any{"hasMore": false}})
	f.json("GET "+orgBase+"/projects/"+fakeProjectID, 200, map[string]any{"project": projectJSON()})
	f.json("GET "+orgBase+"/github/repositories", 200, map[string]any{"items": []any{map[string]any{"githubRepositoryId": "4242", "fullName": "acme/web", "defaultBranch": "main"}}, "page": map[string]any{"hasMore": false}})
	f.json("POST "+orgBase+"/github/projects", 201, map[string]any{"project": projectJSON()})
	f.json("POST "+orgBase+"/projects/standalone", 201, map[string]any{"project": projectJSON()})
	f.json("PATCH "+orgBase+"/projects/"+fakeProjectID+"/settings", 200, map[string]any{"project": projectJSON()})

	out, _, err := runCloud(t, "cloud", "project", "ls")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "api", "acme/api", fakeProjectID)
	if out, _, err = runCloud(t, "cloud", "project", "get", "api"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Worker agent:", "codex", "Setup steps:")

	if _, _, err = runCloud(t, "cloud", "project", "create", "--repo", "acme/web", "--name", "Web"); err != nil {
		t.Fatal(err)
	}
	if body := f.last("POST", orgBase+"/github/projects").json(t); body["githubRepositoryId"] != "4242" || body["displayName"] != "Web" {
		t.Fatalf("create body = %v", body)
	}
	if _, _, err = runCloud(t, "cloud", "project", "create", "--repo", "acme/unknown"); ExitCode(err) != exitNeedsInput {
		t.Fatalf("a repository the App cannot reach: exit %d (%v), want 3", ExitCode(err), err)
	}
	if _, _, err = runCloud(t, "cloud", "project", "create", "--standalone", "--name", "Notes"); err != nil {
		t.Fatal(err)
	}
	if body := f.last("POST", orgBase+"/projects/standalone").json(t); body["displayName"] != "Notes" {
		t.Fatalf("standalone body = %v", body)
	}

	if _, _, err = runCloud(t, "cloud", "project", "settings", fakeProjectID, "--worker-agent", "claude-code", "--worker-model", "opus", "--auto-review", "off", "--repo", "acme/web@dev"); err != nil {
		t.Fatal(err)
	}
	body := f.last("PATCH", orgBase+"/projects/"+fakeProjectID+"/settings").json(t)
	config := body["config"].(map[string]any)
	worker := config["worker"].(map[string]any)
	repos := config["repos"].([]any)
	if worker["agent"] != "claude-code" || worker["agentConfig"].(map[string]any)["model"] != "opus" || config["autoReview"] != false ||
		repos[0].(map[string]any)["url"] != "https://github.com/acme/web" || repos[0].(map[string]any)["branch"] != "dev" {
		t.Fatalf("settings body = %s", f.last("PATCH", orgBase+"/projects/"+fakeProjectID+"/settings").Body)
	}
	if _, _, err = runCloud(t, "cloud", "project", "settings", fakeProjectID); ExitCode(err) != 2 {
		t.Fatalf("settings with nothing to change: exit %d", ExitCode(err))
	}
	if _, _, err = runCloud(t, "cloud", "project", "delete", fakeProjectID); ExitCode(err) != 2 {
		t.Fatalf("delete without --yes: exit %d", ExitCode(err))
	}
}

func TestCloudEnvNeverPrintsValues(t *testing.T) {
	f := signedIn(t)
	envPath := orgBase + "/projects/" + fakeProjectID + "/environment"
	f.json("GET "+envPath, 200, map[string]any{"editable": true, "variables": []any{
		map[string]any{"name": "DATABASE_URL", "value": "postgres://secret-db"},
		map[string]any{"name": "API_TOKEN", "value": "tok-secret-1"},
	}})
	f.json("PUT "+envPath, 200, map[string]any{"editable": true, "variables": []any{}})

	for _, args := range [][]string{
		{"cloud", "project", "env", "get", fakeProjectID},
		{"cloud", "project", "env", "get", fakeProjectID, "--json"},
		{"cloud", "project", "env", "get", fakeProjectID, "API_TOKEN"},
	} {
		out, errOut, err := runCloud(t, args...)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out+errOut, "secret") {
			t.Fatalf("%v printed a value: %q", args, out)
		}
		wantOutput(t, out, "API_TOKEN")
	}

	out, errOut, err := runCloudIn(t, "new-secret-value\n", "cloud", "project", "env", "set", fakeProjectID, "NEW_KEY", "-", "--json")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out+errOut, "secret") {
		t.Fatalf("set printed a value: %q", out)
	}
	vars := f.last("PUT", envPath).json(t)["variables"].(map[string]any)
	if vars["NEW_KEY"] != "new-secret-value" || vars["DATABASE_URL"] != "postgres://secret-db" || len(vars) != 3 {
		t.Fatalf("PUT variables = %v", vars)
	}

	if _, _, err = runCloud(t, "cloud", "project", "env", "unset", fakeProjectID, "api_token"); err != nil {
		t.Fatal(err)
	}
	vars = f.last("PUT", envPath).json(t)["variables"].(map[string]any)
	if _, still := vars["API_TOKEN"]; still || len(vars) != 1 {
		t.Fatalf("unset PUT variables = %v", vars)
	}
	if _, _, err = runCloud(t, "cloud", "project", "env", "set", fakeProjectID, "1BAD", "x"); ExitCode(err) != 2 {
		t.Fatalf("a bad name: exit %d", ExitCode(err))
	}
}

func TestCloudSetupCommands(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/projects/"+fakeProjectID, 200, map[string]any{"project": projectJSON()})
	f.json("PATCH "+orgBase+"/projects/"+fakeProjectID+"/settings", 200, map[string]any{"project": projectJSON()})
	out, _, err := runCloud(t, "cloud", "project", "setup", "get", fakeProjectID)
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Setup (1):", "1. npm ci", "Cleanup (0):")
	file := filepath.Join(t.TempDir(), "setup.sh")
	if err := os.WriteFile(file, []byte("# comment\nnpm ci\n\nnpm run build\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err = runCloud(t, "cloud", "project", "setup", "set", fakeProjectID, "--setup-file", file, "--clear-cleanup"); err != nil {
		t.Fatal(err)
	}
	config := f.last("PATCH", orgBase+"/projects/"+fakeProjectID+"/settings").json(t)["config"].(map[string]any)
	setup, cleanup := config["postCreate"].([]any), config["preRemove"].([]any)
	if len(setup) != 2 || setup[1] != "npm run build" || len(cleanup) != 0 {
		t.Fatalf("setup config = %v", config)
	}
}

func TestCloudAutomationCommands(t *testing.T) {
	f := signedIn(t)
	automation := map[string]any{"id": "99999999-9999-4999-8999-999999999999", "projectId": fakeProjectID, "displayName": "Nightly", "harness": "codex", "rrule": "FREQ=DAILY", "timezone": "UTC", "enabled": true}
	autoPath := orgBase + "/automations/99999999-9999-4999-8999-999999999999"
	f.json("GET "+orgBase+"/automations", 200, map[string]any{"items": []any{automation}, "page": map[string]any{"hasMore": false}})
	f.json("POST "+orgBase+"/automations", 201, map[string]any{"automation": automation})
	f.json("GET "+autoPath, 200, map[string]any{"automation": automation})
	f.json("PATCH "+autoPath, 200, map[string]any{"automation": automation})
	f.json("POST "+autoPath+"/runs", 202, map[string]any{"run": map[string]any{"id": "r1", "status": "pending"}})
	f.json("GET "+autoPath+"/runs", 200, map[string]any{"items": []any{map[string]any{"id": "r1", "status": "completed", "trigger": "manual", "scheduledFor": "2026-12-05T03:00:00Z"}}, "page": map[string]any{"hasMore": false}})
	f.route("DELETE "+autoPath, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })

	if _, _, err := runCloud(t, "cloud", "automation", "create", "--project", fakeProjectID, "--name", "Nightly", "--agent", "codex", "--prompt", "update deps", "--cron", "0 3 * * *", "--timezone", "Europe/Berlin", "--max-runtime", "90"); err != nil {
		t.Fatal(err)
	}
	body := f.last("POST", orgBase+"/automations").json(t)
	if body["projectId"] != fakeProjectID || body["cron"] != "0 3 * * *" || body["timezone"] != "Europe/Berlin" || body["maxRuntimeMinutes"] != float64(90) || body["harness"] != "codex" {
		t.Fatalf("create body = %v", body)
	}
	if _, _, err := runCloud(t, "cloud", "automation", "create", "--project", fakeProjectID, "--name", "x"); ExitCode(err) != 2 {
		t.Fatalf("create missing flags: exit %d", ExitCode(err))
	}
	if _, _, err := runCloud(t, "cloud", "automation", "disable", "99999999-9999-4999-8999-999999999999"); err != nil {
		t.Fatal(err)
	}
	if body := f.last("PATCH", autoPath).json(t); body["enabled"] != false || len(body) != 1 {
		t.Fatalf("disable body = %v", body)
	}
	if _, _, err := runCloud(t, "cloud", "automation", "update", "99999999-9999-4999-8999-999999999999", "--rrule", "FREQ=WEEKLY"); err != nil {
		t.Fatal(err)
	}
	if body := f.last("PATCH", autoPath).json(t); body["rrule"] != "FREQ=WEEKLY" || len(body) != 1 {
		t.Fatalf("update body = %v", body)
	}
	if _, _, err := runCloud(t, "cloud", "automation", "run", "99999999-9999-4999-8999-999999999999"); err != nil {
		t.Fatal(err)
	}
	if f.last("POST", autoPath+"/runs").Header.Get("Idempotency-Key") == "" {
		t.Fatal("run now sent no Idempotency-Key")
	}
	out, _, err := runCloud(t, "cloud", "automation", "runs", "99999999-9999-4999-8999-999999999999")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "completed", "manual")
	if _, _, err := runCloud(t, "cloud", "automation", "delete", "99999999-9999-4999-8999-999999999999", "--yes"); err != nil {
		t.Fatal(err)
	}
	f.last("DELETE", autoPath)
}

func TestCloudGitHubCommands(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/github/installations", 200, map[string]any{"installations": []any{}})
	f.json("POST "+orgBase+"/github/installations/start", 200, map[string]any{"installationUrl": "https://github.com/apps/ao/installations/new?state=s", "expiresAt": "2026-12-05T11:00:00Z"})
	out, _, err := runCloud(t, "cloud", "github", "status")
	if err != nil || !strings.Contains(out, "not connected") {
		t.Fatalf("status: %q %v", out, err)
	}
	// Without a terminal a person must open the link: exit 3, link printed.
	out, _, err = runCloud(t, "cloud", "github", "connect", "--json")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(out, "https://github.com/apps/ao/installations/new") {
		t.Fatalf("connect: %q %v (exit %d)", out, err, ExitCode(err))
	}
	// --wait polls until the install shows up, then syncs it.
	installed := false
	f.route("GET "+orgBase+"/github/installations", func(w http.ResponseWriter, _ *http.Request) {
		list := []any{}
		if installed {
			list = append(list, map[string]any{"id": "inst-1", "githubInstallationId": "1", "accountLogin": "acme", "accountType": "Organization", "status": "active", "repositorySelection": "all", "syncStatus": "idle"})
		}
		installed = true
		writeFakeJSON(w, 200, map[string]any{"installations": list})
	})
	f.json("POST "+orgBase+"/github/installations/inst-1/sync", 202, map[string]any{})
	deps := (&fakeClock{}).deps()
	deps.ProcessAlive = func(int) bool { return false }
	if out, _, err = executeCLI(t, deps, "cloud", "github", "connect", "--wait"); err != nil || !strings.Contains(out, "Connected GitHub account acme") {
		t.Fatalf("connect --wait: %q %v", out, err)
	}
	f.last("POST", orgBase+"/github/installations/inst-1/sync")
}

func TestCloudAgentConnectWithAPastedSecret(t *testing.T) {
	f := signedIn(t)
	f.json("PUT /api/cloud/v1/me/providers/codex", 200, map[string]any{"providerConnection": map[string]any{"id": "c1", "provider": "codex", "validationState": "valid"}})
	f.json("POST /api/cloud/v1/me/agent-accounts", 201, map[string]any{"agentAccount": map[string]any{"id": "a1", "agent": "claude-code", "validationState": "valid"}})
	out, errOut, err := runCloudIn(t, "sk-test-secret-123\n", "cloud", "account", "connect", "codex", "--secret", "-")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out+errOut, "sk-test-secret") {
		t.Fatalf("connect printed the secret: %q", out)
	}
	if body := f.last("PUT", "/api/cloud/v1/me/providers/codex").json(t); body["secret"] != "sk-test-secret-123" || body["credentialType"] != "api_key" {
		t.Fatalf("upload body = %v", body)
	}
	if _, _, err := runCloudIn(t, "sk-ant-oat01-abcdefghijklmnop", "cloud", "account", "connect", "claude-code", "--secret", "-", "--account", "new", "--name", "work"); err != nil {
		t.Fatal(err)
	}
	if body := f.last("POST", "/api/cloud/v1/me/agent-accounts").json(t); body["credentialType"] != "oauth_token" || body["agent"] != "claude-code" || body["name"] != "work" {
		t.Fatalf("new account body = %v", body)
	}
	// A browser login needs a person at a terminal.
	if _, _, err := runCloud(t, "cloud", "account", "connect", "claude-code"); ExitCode(err) != exitNeedsInput {
		t.Fatalf("browser login without a terminal: exit %d (%v)", ExitCode(err), err)
	}
	if _, _, err := runCloud(t, "cloud", "account", "connect", "gemini"); ExitCode(err) != 2 {
		t.Fatalf("unknown agent: exit %d", ExitCode(err))
	}
}

func TestClaudeAuthorizeURLMatchesTheApp(t *testing.T) {
	got := claudeAuthorizeURL("http://localhost:5555/callback", "challenge", "state")
	for _, part := range []string{"https://claude.com/cai/oauth/authorize?", "client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e", "scope=user%3Ainference", "code_challenge_method=S256", "redirect_uri=http%3A%2F%2Flocalhost%3A5555%2Fcallback", "code=true", "response_type=code"} {
		if !strings.Contains(got, part) {
			t.Fatalf("authorize URL %q lacks %q", got, part)
		}
	}
}

func TestCloudKeyCommands(t *testing.T) {
	f := signedIn(t)
	key := map[string]any{"id": fakeKeyID, "name": "ci", "last4": "cdef", "createdBy": "u-1", "createdAt": "2026-12-05T10:00:00Z", "expiresAt": "2027-03-05T10:00:00Z"}
	f.json("POST "+orgBase+"/service-keys", 201, map[string]any{"key": key, "secret": fakeServiceKy})
	f.json("GET "+orgBase+"/service-keys", 200, map[string]any{"keys": []any{key}})
	f.route("DELETE "+orgBase+"/service-keys/"+fakeKeyID, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })

	out, errOut, err := runCloud(t, "cloud", "key", "create", "--name", "ci", "--expires-in-days", "30", "--max-sessions", "2", "--max-minutes-per-day", "none")
	if err != nil {
		t.Fatal(err)
	}
	if out != fakeServiceKy+"\n" || strings.Contains(errOut, fakeServiceKy) {
		t.Fatalf("the secret must be the only stdout: out %q err %q", out, errOut)
	}
	body := f.last("POST", orgBase+"/service-keys").json(t)
	limits := body["limits"].(map[string]any)
	if body["name"] != "ci" || body["expiresInDays"] != float64(30) || limits["maxActiveSessions"] != float64(2) || limits["maxSessionMinutesPerDay"] != nil {
		t.Fatalf("create body = %v", body)
	}
	if _, has := limits["maxSessionMinutesPerDay"]; !has {
		t.Fatal("none must be sent as null")
	}
	out, _, err = runCloud(t, "cloud", "key", "ls")
	if err != nil || strings.Contains(out, fakeServiceKy) {
		t.Fatalf("ls: %q %v", out, err)
	}
	wantOutput(t, out, "...cdef", "active")
	if _, _, err = runCloud(t, "cloud", "key", "revoke", fakeKeyID); err != nil {
		t.Fatal(err)
	}
	if _, _, err = runCloud(t, "cloud", "key", "create", "--name", "x", "--expires-in-days", "400"); ExitCode(err) != 2 {
		t.Fatalf("expiry over 365 days: exit %d", ExitCode(err))
	}
	f.route("GET "+orgBase+"/service-keys", func(w http.ResponseWriter, _ *http.Request) {
		fakeError(w, http.StatusForbidden, "SERVICE_KEY_FORBIDDEN", nil)
	})
	if _, _, err = runCloud(t, "cloud", "key", "ls"); ExitCode(err) != 1 || !strings.Contains(err.Error(), "SERVICE_KEY_FORBIDDEN") {
		t.Fatalf("forbidden: %v (exit %d)", err, ExitCode(err))
	}
}

func TestCloudLimitsAndUsage(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": 5, "maxSessionMinutesPerDay": 600})
	f.route("PUT "+orgBase+"/limits", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		writeFakeJSON(w, 200, body)
	})
	if _, _, err := runCloud(t, "cloud", "limits", "set", "--max-sessions", "none"); err != nil {
		t.Fatal(err)
	}
	body := f.last("PUT", orgBase+"/limits").json(t)
	if v, has := body["maxActiveSessions"]; !has || v != nil || body["maxSessionMinutesPerDay"] != float64(600) {
		t.Fatalf("limits body = %s", f.last("PUT", orgBase+"/limits").Body)
	}
	if _, _, err := runCloud(t, "cloud", "limits", "set", "--max-sessions", "-1"); ExitCode(err) != 2 {
		t.Fatalf("negative limit: exit %d", ExitCode(err))
	}
	f.json("GET "+orgBase+"/billing", 200, map[string]any{"enabled": true, "billingMode": "self_serve", "exempt": false, "plan": "starter", "entitled": true, "features": []any{},
		"usage": map[string]any{"windowUsedMinutes": 30, "windowLimitMinutes": 300, "windowHours": 5, "weeklyUsedMinutes": 100, "weeklyLimitMinutes": 2000, "manualResetsAllowed": 2, "manualResetsUsed": 0, "activeOrchestrators": 0, "activeWorkers": 1, "runningOrchestrators": 0, "runningWorkers": 1},
		"plans": []any{map[string]any{"name": "pro", "id": "price_1", "unitAmount": 2000, "currency": "usd", "interval": "month", "trialDays": 7}}})
	out, _, err := runCloud(t, "cloud", "usage")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "starter", "30 of 300", "100 of 2000", "pro", "20.00 USD/month", "7-day trial")
	f.json("POST "+orgBase+"/billing/checkout", 200, map[string]any{"url": "https://checkout.stripe.com/c/pay/x"})
	out, _, err = runCloud(t, "cloud", "usage", "upgrade", "--plan", "pro", "--yearly", "--json")
	if err != nil || !strings.Contains(out, "https://checkout.stripe.com/c/pay/x") {
		t.Fatalf("upgrade: %q %v", out, err)
	}
	if body := f.last("POST", orgBase+"/billing/checkout").json(t); body["plan"] != "pro" || body["interval"] != "year" {
		t.Fatalf("checkout body = %v", body)
	}
}

func TestCloudErrorExitCodes(t *testing.T) {
	f := signedIn(t)
	f.route("POST "+orgBase+"/sessions", func(w http.ResponseWriter, _ *http.Request) {
		fakeError(w, http.StatusTooManyRequests, "ACTIVE_SESSION_LIMIT_REACHED", map[string]any{"limit": 2, "active": 2})
	})
	_, _, err := runCloud(t, "cloud", "session", "create", "--project", fakeProjectID, "--agent", "codex", "--prompt", "x")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "ACTIVE_SESSION_LIMIT_REACHED") || !strings.Contains(err.Error(), "req-1") {
		t.Fatalf("limit refusal: %v (exit %d)", err, ExitCode(err))
	}
	f.route("POST "+orgBase+"/sessions", func(w http.ResponseWriter, _ *http.Request) {
		fakeError(w, http.StatusPaymentRequired, "PLAN_REQUIRED", nil)
	})
	_, _, err = runCloud(t, "cloud", "session", "create", "--project", fakeProjectID, "--agent", "codex", "--prompt", "x")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "ao cloud usage upgrade") {
		t.Fatalf("plan required: %v (exit %d)", err, ExitCode(err))
	}
	if _, _, err = runCloud(t, "cloud", "sessoin"); ExitCode(err) != 2 {
		t.Fatalf("unknown subcommand: exit %d", ExitCode(err))
	}
}

func TestCloudArtifactCommands(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/sessions/"+fakeSessionID+"/artifacts", 200, map[string]any{"artifacts": []any{
		map[string]any{"path": "report/index.html", "name": "index.html", "kind": "html", "contentType": "text/html", "size": 5, "sha256": strings.Repeat("a", 64), "updatedAt": "2026-12-05T10:00:00Z"},
	}})
	f.json("POST "+orgBase+"/sessions/"+fakeSessionID+"/artifacts/access", 200, map[string]any{"filesPrefix": "/api/cloud/v1/artifact-files/tok123/", "expiresAt": "2026-12-05T10:10:00Z"})
	f.route("GET /api/cloud/v1/artifact-files/tok123/report/index.html", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("hello")) })
	out, _, err := runCloud(t, "cloud", "artifact", "ls", fakeSessionID)
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "report/index.html", "html")
	target := filepath.Join(t.TempDir(), "out.html")
	if _, _, err := runCloud(t, "cloud", "artifact", "download", fakeSessionID, "report/index.html", "-o", target); err != nil {
		t.Fatal(err)
	}
	// The file route takes its access token in the path: no bearer goes there.
	if got := f.last("GET", "/api/cloud/v1/artifact-files/tok123/report/index.html").Auth; got != "" {
		t.Fatalf("artifact file request sent a bearer %q", got)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "hello" {
		t.Fatalf("downloaded %q %v", data, err)
	}
}

func TestCloudCLISessionsCommands(t *testing.T) {
	f := signedIn(t)
	f.json("GET /api/cloud/v1/me/cli-sessions", 200, map[string]any{"sessions": []any{map[string]any{"id": "66666666-6666-4666-8666-666666666666", "deviceName": "laptop", "clientVersion": "dev", "createdAt": "2026-12-05T10:00:00Z", "current": true}}})
	f.route("DELETE /api/cloud/v1/me/cli-sessions/66666666-6666-4666-8666-666666666666", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	out, _, err := runCloud(t, "cloud", "cli-sessions", "ls")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "laptop", "*")
	if _, _, err := runCloud(t, "cloud", "cli-sessions", "revoke", "66666666-6666-4666-8666-666666666666"); err != nil {
		t.Fatal(err)
	}
}

func TestSpawnAndTaskCloudAliases(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/projects/"+fakeProjectID, 200, map[string]any{"project": projectJSON()})
	f.json("POST "+orgBase+"/sessions", 201, map[string]any{"session": cloudSessionJSON(nil)})
	if _, _, err := runCloud(t, "spawn", "--cloud", "--project", fakeProjectID, "--agent", "codex", "--prompt", "fix it", "--mode", "tui", "--name", "Fix"); err != nil {
		t.Fatal(err)
	}
	body := f.last("POST", orgBase+"/sessions").json(t)
	if body["harness"] != "codex" || body["interfaceMode"] != "tui" || body["displayName"] != "Fix" || body["prompt"] != "fix it" {
		t.Fatalf("spawn --cloud body = %v", body)
	}
	if _, _, err := runCloud(t, "spawn", "--cloud", "--project", fakeProjectID, "--claim-pr", "12", "--name", "x"); ExitCode(err) != 2 {
		t.Fatalf("spawn --cloud --claim-pr: exit %d", ExitCode(err))
	}

	// task start --cloud sends the brief to the live orchestrator.
	orchestrator := cloudSessionJSON(map[string]any{"id": "abababab-abab-4bab-8bab-abababababab", "kind": "orchestrator"})
	f.json("GET "+orgBase+"/sessions", 200, map[string]any{"items": []any{orchestrator}, "page": map[string]any{"hasMore": false}})
	f.json("POST "+orgBase+"/sessions/abababab-abab-4bab-8bab-abababababab/messages", 202, map[string]any{"event": map[string]any{}})
	f.json("GET "+orgBase+"/sessions/abababab-abab-4bab-8bab-abababababab", 200, map[string]any{"session": orchestrator})
	out, _, err := runCloud(t, "task", "start", "--cloud", "--project", fakeProjectID, "Ship the release notes", "--json")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if f.last("POST", orgBase+"/sessions/abababab-abab-4bab-8bab-abababababab/messages").json(t)["text"] != "Ship the release notes" {
		t.Fatal("task brief not sent to the orchestrator")
	}
	// With --worker it starts a worker.
	if _, _, err := runCloud(t, "task", "start", "--cloud", "--project", fakeProjectID, "--worker", "--agent", "codex", "One worker task"); err != nil {
		t.Fatal(err)
	}
	if body := f.last("POST", orgBase+"/sessions").json(t); body["kind"] != "worker" || body["prompt"] != "One worker task" {
		t.Fatalf("task --worker body = %v", body)
	}
}

// cloudWaitResultTimeout keeps the deadline arithmetic honest.
func TestCloudWaitHonoursTheTimeout(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/sessions/"+fakeSessionID, 200, map[string]any{"session": cloudSessionJSON(nil)})
	clock := &fakeClock{}
	deps := clock.deps()
	deps.ProcessAlive = func(int) bool { return false }
	start := clock.now
	_, _, err := executeCLI(t, deps, "cloud", "session", "wait", fakeSessionID, "--timeout", "30s")
	if ExitCode(err) != exitTimedOut {
		t.Fatalf("exit %d (%v), want 4", ExitCode(err), err)
	}
	if waited := clock.now.Sub(start); waited < 30*time.Second || waited > 40*time.Second {
		t.Fatalf("waited %s", waited)
	}
}

// A missing --harness or prompt is a usage error (exit 2), like every other
// wrong flag.
func TestCloudAgentSpawnUsageErrorsExit2(t *testing.T) {
	signedIn(t)
	for _, args := range [][]string{{"hello"}, {"--harness", "codex"}} {
		if _, _, err := runCloud(t, append([]string{"cloud", "agent", "spawn"}, args...)...); ExitCode(err) != 2 {
			t.Errorf("agent spawn %v: exit %d (%v), want 2", args, ExitCode(err), err)
		}
	}
}

// Creates AO Cloud deduplicates carry an Idempotency-Key, as the contract
// requires.
func TestCloudCreatesSendAnIdempotencyKey(t *testing.T) {
	f := signedIn(t)
	f.json("POST "+orgBase+"/projects/standalone", 201, map[string]any{"project": projectJSON()})
	if _, _, err := runCloud(t, "cloud", "project", "create", "--standalone", "--name", "Notes"); err != nil {
		t.Fatal(err)
	}
	if f.last("POST", orgBase+"/projects/standalone").Header.Get("Idempotency-Key") == "" {
		t.Fatal("createStandaloneProject sent no Idempotency-Key")
	}
}

// `ao spawn --cloud` refuses the local-only --repo and honours --json.
func TestSpawnCloudRefusesRepoAndPrintsJSON(t *testing.T) {
	f := signedIn(t)
	f.json("POST "+orgBase+"/sessions", 201, map[string]any{"session": cloudSessionJSON(nil)})
	if _, _, err := runCloud(t, "spawn", "--cloud", "--project", fakeProjectID, "--repo", "acme/api", "--name", "x", "--prompt", "x"); ExitCode(err) != 2 {
		t.Fatalf("spawn --cloud --repo: exit %d (%v)", ExitCode(err), err)
	}
	out, _, err := runCloud(t, "spawn", "--cloud", "--project", fakeProjectID, "--agent", "codex", "--name", "x", "--prompt", "x", "--json")
	var res cloudWaitResult
	if err != nil || json.Unmarshal([]byte(out), &res) != nil || res.Session["id"] != fakeSessionID {
		t.Fatalf("spawn --cloud --json = %q (%v)", out, err)
	}
}

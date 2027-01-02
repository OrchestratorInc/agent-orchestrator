package cli

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

type switchCommandCalls struct {
	mu           sync.Mutex
	sessions     string
	switched     []string
	switches     []map[string]any
	sends        []string
	delivery     string
	busySends    int
	busyCode     string
	refusedSends int
	switchBody   string
	restoreBody  string
	terminated   bool
	restores     []map[string]any
	resumes      []usageLimitResume
	resumeCode   string
	notMine      string
	postSwitch   bool
}

func switchCommandServer(t *testing.T, status int, code string) (*httptest.Server, *switchCommandCalls) {
	t.Helper()
	calls := &switchCommandCalls{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.mu.Lock()
		defer calls.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions":
			_, _ = w.Write([]byte(calls.sessions))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/"):
			terminated := "false"
			if calls.terminated {
				terminated = "true"
			}
			_, _ = w.Write([]byte(`{"session":{"id":"` + strings.Split(r.URL.Path, "/")[4] + `","harness":"claude-code","isTerminated":` + terminated + `}}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/restore"):
			var in map[string]any
			_ = json.NewDecoder(r.Body).Decode(&in)
			calls.restores = append(calls.restores, in)
			if calls.restoreBody != "" {
				_, _ = w.Write([]byte(calls.restoreBody))
				return
			}
			id := strings.Split(r.URL.Path, "/")[4]
			_, _ = w.Write([]byte(`{"ok":true,"sessionId":"` + id + `","session":{"id":"` + id + `","model":"opus"}}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/provider-switch"):
			var in map[string]any
			_ = json.NewDecoder(r.Body).Decode(&in)
			calls.switches = append(calls.switches, in)
			calls.switched = append(calls.switched, strings.Split(r.URL.Path, "/")[4])
			if calls.notMine == strings.Split(r.URL.Path, "/")[4] {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":"forbidden","code":"NOT_YOUR_WORKER","message":"refused"}`))
				return
			}
			if code != "" {
				if calls.postSwitch {
					w.Header().Set("X-AO-Provider-Switched", "1")
				}
				w.WriteHeader(status)
				_, _ = w.Write([]byte(`{"error":"conflict","code":"` + code + `","message":"refused"}`))
				return
			}
			_, _ = w.Write([]byte(cmp.Or(calls.switchBody, `{"status":"ok"}`)))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/conversation/usage-limit/resume"):
			var resume usageLimitResume
			_ = json.NewDecoder(r.Body).Decode(&resume)
			calls.resumes = append(calls.resumes, resume)
			if calls.resumeCode != "" {
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"error":"conflict","code":"` + calls.resumeCode + `","message":"refused"}`))
				return
			}
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"turnId":"turn-2","state":"queued"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/send"):
			var in map[string]any
			_ = json.NewDecoder(r.Body).Decode(&in)
			if calls.refusedSends < calls.busySends {
				calls.refusedSends++
				w.WriteHeader(http.StatusConflict)
				code := cmp.Or(calls.busyCode, "SESSION_COMPOSER_BUSY")
				_, _ = w.Write([]byte(`{"error":"conflict","code":"` + code + `","message":"busy"}`))
				return
			}
			message, _ := in["message"].(string)
			calls.sends = append(calls.sends, message)
			_ = json.NewEncoder(w).Encode(sendAPIResponse{Delivery: calls.delivery})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, calls
}

func TestSessionSwitchForcedWithMessage(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	writeRunFileFor(t, cfg, srv)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"session", "switch", "demo-1", "codex", "--force", "-m", "Claude is down. Take over.")
	if err != nil {
		t.Fatalf("session switch failed: %v\nstderr=%s", err, errOut)
	}
	if len(calls.switches) != 1 {
		t.Fatalf("switch calls = %v", calls.switches)
	}
	body := calls.switches[0]
	if body["targetHarness"] != "codex" || body["model"] != nil || body["force"] != true || body["idempotencyKey"] == "" || body["message"] != nil {
		t.Fatalf("switch body = %v", body)
	}
	if len(calls.sends) != 1 || !strings.HasSuffix(calls.sends[0], "Claude is down. Take over.") {
		t.Fatalf("sent messages = %q", calls.sends)
	}
	if !strings.Contains(out, "switched demo-1 to codex") || !strings.Contains(out, "accepted the message for demo-1") {
		t.Fatalf("output = %q", out)
	}
}

func TestSessionSwitchWaitsForTheNewAgentToTakeTheMessage(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.busySends = 2
	calls.delivery = "queued"
	writeRunFileFor(t, cfg, srv)
	sleeps := 0
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Sleep: func(time.Duration) { sleeps++ }},
		"session", "switch", "demo-1", "codex", "-m", "take over", "--json")
	wantOutput(t, out, `"messageSent": true`, `"messageDelivery": "queued"`)
	if err != nil || len(calls.sends) != 1 || sleeps != 2 {
		t.Fatalf("err = %v sends = %q sleeps = %d", err, calls.sends, sleeps)
	}
}

func TestSessionSwitchPreservesSendReceipt(t *testing.T) {
	for _, delivery := range []string{"seen_active", "dispatched", "accepted", ""} {
		t.Run(cmp.Or(delivery, "legacy"), func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv, calls := switchCommandServer(t, 0, "")
			calls.delivery = delivery
			writeRunFileFor(t, cfg, srv)
			out, _, err := executeCLI(t, fakeClockDeps(), "session", "switch", "demo-1", "codex", "-m", "continue", "--json")
			var result sessionSwitchResult
			if err != nil || json.Unmarshal([]byte(out), &result) != nil || result.Outcome != "switched" || !result.MessageSent ||
				result.MessageDelivery != cmp.Or(delivery, "accepted") || len(calls.sends) != 1 {
				t.Fatalf("out=%s err=%v sends=%q", out, err, calls.sends)
			}
		})
	}
}

func TestSessionSwitchToTheRunningAgentSucceeds(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := switchCommandServer(t, http.StatusConflict, "PROVIDER_SWITCH_already_active")
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "demo-1", "codex")
	if err != nil || !strings.Contains(out, "demo-1 is already on codex") {
		t.Fatalf("out = %q err = %v", out, err)
	}
}

func TestSessionSwitchBusyPointsAtForce(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, http.StatusConflict, "PROVIDER_SWITCH_busy")
	writeRunFileFor(t, cfg, srv)
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "demo-1", "codex", "-m", "hi")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), "--force") {
		t.Fatalf("err = %v exit = %d", err, ExitCode(err))
	}
	if len(calls.sends) != 0 {
		t.Fatalf("a refused switch sent %q", calls.sends)
	}
}

func TestSessionSwitchNeedsAnAgent(t *testing.T) {
	setConfigEnv(t)
	for _, args := range [][]string{{"demo-1"}, {"demo-1", "codex", "extra"}, {"--from", "claude", "demo-1", "codex"}, {"--from", "codex", "codex"}, {"--from", "claude"},
		{"demo-1", "codex", "--permission", "sometimes"}} {
		_, _, err := executeCLI(t, Deps{}, append([]string{"session", "switch"}, args...)...)
		if ExitCode(err) != 2 {
			t.Fatalf("%v: err = %v exit = %d", args, err, ExitCode(err))
		}
	}
}

func TestSessionListFiltersByAgentQuietly(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/api/v1/sessions" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"sessions":[
			{"id":"demo-2","projectId":"demo","kind":"worker","harness":"claude-code","activity":{"state":"active"}},
			{"id":"demo-1","projectId":"demo","kind":"worker","harness":"claude-code","activity":{"state":"idle"}},
			{"id":"demo-3","projectId":"demo","kind":"worker","harness":"codex","activity":{"state":"idle"}}]}`))
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", "--agent", "Claude-Code", "-q")
	if err != nil || out != "demo-1\ndemo-2\n" {
		t.Fatalf("out = %q err = %v", out, err)
	}
	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", "--agent", "claude", "-q")
	if err != nil || out != "demo-1\ndemo-2\n" {
		t.Fatalf("ls --agent claude: out = %q err = %v", out, err)
	}
	_, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", "--agent", "claude-c", "-q")
	if ExitCode(err) != 2 || !strings.Contains(err.Error(), "did you mean claude-code") {
		t.Fatalf("ls --agent claude-c: err = %v exit = %d", err, ExitCode(err))
	}
}

func TestSessionSwitchRejectsAnUnknownAgentLocally(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	writeRunFileFor(t, cfg, srv)
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "demo-1", "codx")
	if ExitCode(err) != 2 || len(calls.switches) != 0 {
		t.Fatalf("err = %v exit = %d switches = %d", err, ExitCode(err), len(calls.switches))
	}
}

func TestSendRetriesWhileTheSessionIsSwitching(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.busySends, calls.busyCode = 2, "CHAT_INTERFACE_TRANSITION"
	writeRunFileFor(t, cfg, srv)
	sleeps := 0
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Sleep: func(time.Duration) { sleeps++ }},
		"send", "--session", "demo-1", "--message", "hello")
	if err != nil || len(calls.sends) != 1 || sleeps != 2 {
		t.Fatalf("err = %v sends = %q sleeps = %d", err, calls.sends, sleeps)
	}
}

func TestSessionSwitchRefusalIsNotReportedAsMaybeCompleted(t *testing.T) {
	for _, tc := range []struct {
		status    int
		code      string
		uncertain bool
	}{
		{http.StatusServiceUnavailable, "PROVIDER_SWITCH_unavailable", false},
		{http.StatusConflict, "PROVIDER_SWITCH_recovery_required", false},
		{http.StatusInternalServerError, "INTERNAL_ERROR", true},
	} {
		cfg := setConfigEnv(t)
		srv, _ := switchCommandServer(t, tc.status, tc.code)
		writeRunFileFor(t, cfg, srv)
		_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "demo-1", "codex")
		if err == nil || strings.Contains(err.Error(), "may still have completed") != tc.uncertain {
			t.Fatalf("%s: err = %v, want uncertain=%v", tc.code, err, tc.uncertain)
		}
	}
}

func TestSessionSwitchWithNoDaemonSaysNothingChanged(t *testing.T) {
	setConfigEnv(t)
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return false }}, "session", "switch", "demo-1", "codex")
	if err == nil || strings.Contains(err.Error(), "may still have completed") {
		t.Fatalf("err = %v", err)
	}
}

func TestSessionSwitchSaysWhatItStopped(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.switchBody = `{"status":"ok","stoppedTurn":true,"cancelledQueuedMessages":2,"failedPendingApprovals":true}`
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "demo-1", "codex", "--force")
	if err != nil || !strings.Contains(out, "switched demo-1 to codex (stopped the running turn, cancelled 2 queued messages, declined the pending approval)") {
		t.Fatalf("out = %q err = %v", out, err)
	}
}

func TestSessionSwitchFromSwitchesEverySessionOnThatAgent(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.sessions = `{"sessions":[
		{"id":"demo-1","projectId":"demo","kind":"worker","harness":"claude-code"},
		{"id":"demo-2","projectId":"demo","kind":"orchestrator","harness":"claude-code"},
		{"id":"demo-3","projectId":"demo","kind":"worker","harness":"codex"}]}`
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "--from", "claude", "codex", "--force", "-m", "take over")
	if err != nil {
		t.Fatalf("err = %v out = %q", err, out)
	}
	switched := append([]string(nil), calls.switched...)
	slices.Sort(switched)
	if !slices.Equal(switched, []string{"demo-1", "demo-2"}) || len(calls.sends) != 2 {
		t.Fatalf("switched = %v sends = %q", switched, calls.sends)
	}
	for _, want := range []string{"switched demo-1 to codex", "switched demo-2 to codex", "accepted the message for demo-1", "switched 2 sessions from claude-code to codex"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output %q lacks %q", out, want)
		}
	}
}

func TestSessionSwitchFromSkipsTheSessionRunningIt(t *testing.T) {
	for _, tc := range []struct {
		shell    string
		switched []string
		want     string
	}{
		{"", []string{"demo-1"}, "skipped demo-2, the session running this command"},
		{"1", []string{"demo-1", "demo-2"}, "switched 2 sessions from claude-code to codex"},
	} {
		cfg := setConfigEnv(t)
		t.Setenv("AO_SESSION_ID", "demo-2")
		t.Setenv(caller.ShellTerminalEnv, tc.shell)
		srv, calls := switchCommandServer(t, 0, "")
		calls.sessions = `{"sessions":[
			{"id":"demo-1","projectId":"demo","kind":"worker","harness":"claude-code"},
			{"id":"demo-2","projectId":"demo","kind":"orchestrator","harness":"claude-code"}]}`
		writeRunFileFor(t, cfg, srv)
		out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "--from", "claude", "codex", "--force")
		switched := append([]string(nil), calls.switched...)
		slices.Sort(switched)
		if err != nil || !slices.Equal(switched, tc.switched) || !strings.Contains(out, tc.want) {
			t.Fatalf("shell=%q: err = %v switched = %v out = %q", tc.shell, err, switched, out)
		}
	}
}

func TestSessionSwitchFromReportsTheSessionsItCouldNotSwitch(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, http.StatusConflict, "PROVIDER_SWITCH_busy")
	calls.sessions = `{"sessions":[{"id":"demo-1","projectId":"demo","kind":"worker","harness":"claude-code"}]}`
	writeRunFileFor(t, cfg, srv)
	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "--from", "claude-code", "codex")
	if ExitCode(err) != 1 || !strings.Contains(err.Error(), "1 of 1 sessions on claude-code were not switched") || !strings.Contains(errOut, "demo-1: refused") {
		t.Fatalf("err = %v exit = %d stderr = %q", err, ExitCode(err), errOut)
	}
}

func TestSessionSwitchFromCountsAnUnsentMessageAsSwitched(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.sessions = `{"sessions":[{"id":"demo-1","projectId":"demo","kind":"worker","harness":"claude-code"}]}`
	calls.busySends, calls.busyCode = 1, "SEND_FAILED"
	writeRunFileFor(t, cfg, srv)
	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "--from", "claude", "codex", "-m", "take over")
	if ExitCode(err) != 1 || !strings.Contains(err.Error(), "switched 1 sessions from claude-code to codex, but 1 did not get the message") ||
		!strings.Contains(errOut, "demo-1: switched, but the message was not sent") {
		t.Fatalf("err = %v exit = %d stderr = %q", err, ExitCode(err), errOut)
	}
}

func TestSessionSwitchChangesTheModelOfTheRunningAgent(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.switchBody = `{"status":"ok","settingsUpdated":true}`
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "demo-1", "--model", "opus", "--effort", "high")
	if err != nil {
		t.Fatal(err)
	}
	if body := calls.switches[0]; body["targetHarness"] != "claude-code" || body["model"] != "opus" || body["effort"] != "high" {
		t.Fatalf("switch body = %v", body)
	}
	if !strings.Contains(out, "updated demo-1 on claude-code: model opus, effort high") {
		t.Fatalf("output = %q", out)
	}
}

func TestSessionSwitchToAnotherAgentWithItsSettings(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.switchBody = `{"status":"ok","warnings":["gpt-x is not in codex's model list; the agent may refuse it"]}`
	writeRunFileFor(t, cfg, srv)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"session", "switch", "demo-1", "codex", "--model", "gpt-x", "--effort", "low", "--permission", "accept-edits")
	if err != nil {
		t.Fatal(err)
	}
	if body := calls.switches[0]; body["targetHarness"] != "codex" || body["model"] != "gpt-x" || body["effort"] != "low" || body["permissionMode"] != "accept-edits" {
		t.Fatalf("switch body = %v", body)
	}
	if !strings.Contains(out, "switched demo-1 to codex with model gpt-x, effort low, permission mode accept-edits") ||
		!strings.Contains(errOut, "warning: gpt-x is not in codex's model list") {
		t.Fatalf("out = %q stderr = %q", out, errOut)
	}
}

func TestSessionSwitchFromAppliesSettingsToEverySessionOnThatAgent(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.switchBody = `{"status":"ok","settingsUpdated":true}`
	calls.sessions = `{"sessions":[
		{"id":"demo-1","projectId":"demo","kind":"worker","harness":"claude-code"},
		{"id":"demo-2","projectId":"demo","kind":"worker","harness":"claude-code"}]}`
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "--from", "claude", "--model", "opus")
	if err != nil {
		t.Fatal(err)
	}
	for _, body := range calls.switches {
		if body["targetHarness"] != "claude-code" || body["model"] != "opus" {
			t.Fatalf("switch body = %v", body)
		}
	}
	if len(calls.switches) != 2 || !strings.Contains(out, "applied model opus to 2 sessions on claude-code") {
		t.Fatalf("switches = %d out = %q", len(calls.switches), out)
	}
}

func TestSessionSwitchModelOnTerminatedSessionRestoresOnIt(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.terminated = true
	writeRunFileFor(t, cfg, srv)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"session", "switch", "demo-1", "--model", "opus", "-m", "carry on")
	if err != nil {
		t.Fatalf("session switch failed: %v\nstderr=%s", err, errOut)
	}
	if len(calls.switches) != 0 || len(calls.restores) != 1 {
		t.Fatalf("switches = %v restores = %v", calls.switches, calls.restores)
	}
	if body := calls.restores[0]; body["model"] != "opus" || body["effort"] != nil {
		t.Fatalf("restore body = %v", body)
	}
	if len(calls.sends) != 1 || !strings.Contains(out, "restored demo-1 on claude-code: model opus") {
		t.Fatalf("sends = %q output = %q", calls.sends, out)
	}
}

func TestSessionSwitchUnconfirmedRestoreDoesNotSend(t *testing.T) {
	for _, body := range []string{
		`{"ok":true,"sessionId":"another","session":{"id":"demo-1"}}`,
		`{"ok":false,"sessionId":"demo-1","session":{"id":"demo-1"}}`,
		`{"ok":true,"sessionId":"demo-1"}`,
		`{"ok":true,"sessionId":"demo-1","session":{"id":"another"}}`,
	} {
		cfg := setConfigEnv(t)
		srv, calls := switchCommandServer(t, 0, "")
		calls.terminated = true
		calls.restoreBody = body
		writeRunFileFor(t, cfg, srv)
		out, _, err := executeCLI(t, fakeClockDeps(), "session", "switch", "demo-1", "--model", "opus", "-m", "continue", "--json")
		if ExitCode(err) != 1 || len(calls.sends) != 0 || !strings.Contains(out, `"outcome": "unknown"`) {
			t.Errorf("restore=%s out=%s err=%v sends=%v", body, out, err, calls.sends)
		}
	}
}

func TestSessionSwitchUnconfirmedTerminalDelivery(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.busyCode, calls.busySends = "SESSION_DELIVERY_UNCONFIRMED", 1
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLIRoot(t, fakeClockDeps(), "session", "switch", "demo-1", "codex", "-m", "continue", "--json")
	var result sessionSwitchResult
	if ExitCode(err) != 1 || json.Unmarshal([]byte(out), &result) != nil || result.Outcome != "switched" || result.MessageSent ||
		result.MessageDelivery != "unconfirmed" || result.Code != calls.busyCode || !strings.Contains(result.Error, "terminal") || !strings.Contains(result.Error, "unconfirmed") || len(calls.sends) != 0 {
		t.Fatalf("out=%s err=%v sends=%v", out, err, calls.sends)
	}
}

func TestSessionSwitchAgentOnTerminatedSessionStillAsksTheDaemon(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.terminated = true
	writeRunFileFor(t, cfg, srv)
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"session", "switch", "demo-1", "codex", "--model", "gpt-6"); err != nil {
		t.Fatal(err)
	}
	if len(calls.restores) != 0 || len(calls.switches) != 1 {
		t.Fatalf("switches = %v restores = %v", calls.switches, calls.restores)
	}
}

func TestSessionRestoreWithModelSendsIt(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.terminated = true
	writeRunFileFor(t, cfg, srv)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"session", "restore", "demo-1", "--model", "opus", "--effort", "high")
	if err != nil {
		t.Fatalf("restore failed: %v\nstderr=%s", err, errOut)
	}
	if len(calls.restores) != 1 || calls.restores[0]["model"] != "opus" || calls.restores[0]["effort"] != "high" {
		t.Fatalf("restores = %v", calls.restores)
	}
	if !strings.Contains(out, "session demo-1 restored on opus") {
		t.Fatalf("output = %q", out)
	}
}

func TestSessionRestoreWithModelRefusesLiveSession(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	writeRunFileFor(t, cfg, srv)
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"session", "restore", "demo-1", "--model", "opus"); err == nil || !strings.Contains(err.Error(), "not terminated") {
		t.Fatalf("err = %v", err)
	}
	if len(calls.restores) != 0 {
		t.Fatalf("restores = %v", calls.restores)
	}
}

func TestSessionSwitchToOwnAgentWithoutPicksDoesNotRestore(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.terminated = true
	writeRunFileFor(t, cfg, srv)
	_, _, _ = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "demo-1", "claude-code")
	if len(calls.restores) != 0 || len(calls.switches) != 1 {
		t.Fatalf("switches = %v restores = %v, want the daemon's switch only", calls.switches, calls.restores)
	}
}

func TestSessionSwitchSelfIsOnlyTheCallingSession(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	t.Setenv(caller.ShellTerminalEnv, "")
	t.Setenv("AO_SESSION_ID", "")
	if _, _, err := executeCLI(t, deps, "session", "switch", "self", "--model", "opus"); err == nil || !strings.Contains(err.Error(), "self is the session running the command") {
		t.Fatalf("self outside a session = %v", err)
	}
	t.Setenv("AO_SESSION_ID", "demo-7")
	if _, _, err := executeCLI(t, deps, "session", "switch", "self", "--model", "opus", "--effort", "high"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(calls.switched, []string{"demo-7"}) || calls.switches[0]["model"] != "opus" || calls.switches[0]["effort"] != "high" || calls.switches[0]["targetHarness"] != "claude-code" {
		t.Fatalf("switched %v with %v", calls.switched, calls.switches)
	}
}

func TestSessionSwitchSelfIsNotToldToForce(t *testing.T) {
	t.Setenv(caller.ShellTerminalEnv, "")
	t.Setenv("AO_SESSION_ID", "demo-7")
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	for _, code := range []string{"PROVIDER_SWITCH_busy", "PROVIDER_SWITCH_pending_interaction"} {
		cfg := setConfigEnv(t)
		srv, _ := switchCommandServer(t, http.StatusConflict, code)
		writeRunFileFor(t, cfg, srv)
		if _, _, err := executeCLI(t, deps, "session", "switch", "self", "--model", "opus"); err == nil || strings.Contains(err.Error(), "rerun with --force") || !strings.Contains(err.Error(), "ask the user") {
			t.Fatalf("%s, self = %v", code, err)
		}
		if _, _, err := executeCLI(t, deps, "session", "switch", "demo-8", "--model", "opus"); err == nil || !strings.Contains(err.Error(), "rerun with --force") {
			t.Fatalf("%s, other = %v", code, err)
		}
	}
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.switchBody = `{"status":"ok","settingsUpdated":true,"warnings":["the next turn uses the new ones (--force stops it now)"]}`
	writeRunFileFor(t, cfg, srv)
	for id, hint := range map[string]bool{"self": false, "demo-8": true} {
		for _, format := range [][]string{nil, {"--json"}} {
			out, errOut, err := executeCLI(t, deps, append([]string{"session", "switch", id, "--model", "opus"}, format...)...)
			if got := out + errOut; err != nil || !strings.Contains(got, "the next turn uses the new ones") || strings.Contains(got, "--force") != hint {
				t.Fatalf("%s %v warning = %q, %v", id, format, got, err)
			}
		}
	}
}

func TestSessionSwitchResume(t *testing.T) {
	run := func(t *testing.T, status int, code string, setup func(*switchCommandCalls), args ...string) (*switchCommandCalls, string, error) {
		t.Helper()
		cfg := setConfigEnv(t)
		srv, calls := switchCommandServer(t, status, code)
		setup(calls)
		writeRunFileFor(t, cfg, srv)
		out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Sleep: func(time.Duration) {}},
			append([]string{"session", "switch", "demo-1"}, args...)...)
		return calls, out, err
	}
	none := func(*switchCommandCalls) {}

	calls, out, err := run(t, 0, "", func(c *switchCommandCalls) { c.switchBody = `{"status":"ok","message":{"turnId":"turn-2"}}` }, "codex", "--resume", "-m", "Mind the schema.")
	if err != nil || len(calls.switches) != 1 || calls.switches[0]["resumeUsageLimit"] != true || calls.switches[0]["message"] != nil || len(calls.resumes) != 0 ||
		len(calls.sends) != 1 || !strings.HasSuffix(calls.sends[0], "] Mind the schema.") || !strings.Contains(out, "resumed the usage-limited request of demo-1\n") {
		t.Fatalf("another agent: calls = %+v out = %q err = %v", calls, out, err)
	}

	calls, out, err = run(t, 0, "", func(c *switchCommandCalls) {
		c.switchBody = `{"status":"ok","message":{"turnId":"turn-2","state":"queued"}}`
	}, "codex", "--resume", "-m", "Mind the schema.", "--json")
	if err != nil || strings.Contains(out, `"resumed"`) || len(calls.sends) != 1 {
		t.Fatalf("another agent with the request queued: calls = %+v out = %q err = %v", calls, out, err)
	}

	for _, answer := range []string{`{"status":"ok"}`, `{"status":"ok","message":{"state":"unconfirmed"}}`} {
		calls, _, err = run(t, 0, "", func(c *switchCommandCalls) { c.switchBody = answer }, "codex", "--resume", "-m", "Mind the schema.")
		if err == nil || !strings.Contains(err.Error(), "the resume of its request is unconfirmed") || len(calls.sends) != 0 {
			t.Fatalf("%s: calls = %+v err = %v", answer, calls, err)
		}
	}

	calls, _, err = run(t, http.StatusGatewayTimeout, "SWITCH_STILL_RUNNING", none, "codex", "--resume", "-m", "Mind the schema.")
	if err == nil || !strings.Contains(err.Error(), "may still have completed and resumed the request") || !strings.Contains(err.Error(), "the chat before") || len(calls.switches) != 1 || len(calls.resumes) != 0 || len(calls.sends) != 0 {
		t.Fatalf("timed out: calls = %+v err = %v", calls, err)
	}

	calls, out, err = run(t, 0, "", func(c *switchCommandCalls) { c.switchBody = `{"status":"ok","settingsUpdated":true,"resumed":true}` }, "--model", "opus", "--resume", "-m", "go on")
	if err != nil || len(calls.switches) != 1 || calls.switches[0]["resumeUsageLimit"] != true || calls.switches[0]["message"] != nil || len(calls.resumes) != 0 || len(calls.sends) != 1 {
		t.Fatalf("new model: calls = %+v err = %v", calls, err)
	}
	if !strings.Contains(out, "updated demo-1 on claude-code: model opus\nresumed the usage-limited request of demo-1\nOrchestrator accepted the message for demo-1") {
		t.Fatalf("new model: out = %q", out)
	}

	calls, _, err = run(t, http.StatusConflict, "CHAT_USAGE_LIMIT_NOT_HELD", none, "--model", "opus", "--resume", "-m", "go on")
	if err == nil || len(calls.resumes) != 0 || len(calls.sends) != 0 {
		t.Fatalf("new model refused: calls = %+v err = %v", calls, err)
	}

	calls, _, err = run(t, 0, "", func(c *switchCommandCalls) { c.terminated = true }, "--model", "opus", "--resume")
	if err == nil || !strings.Contains(err.Error(), "ao session restore demo-1") || len(calls.switches)+len(calls.restores)+len(calls.resumes) != 0 {
		t.Fatalf("ended session: calls = %+v err = %v", calls, err)
	}

	calls, _, err = run(t, 0, "", none, "--resume")
	if err != nil || len(calls.switches) != 0 || !slices.Equal(calls.resumes, []usageLimitResume{{Harness: "claude-code"}}) {
		t.Fatalf("resume alone: calls = %+v err = %v", calls, err)
	}

	calls, _, err = run(t, http.StatusConflict, "PROVIDER_SWITCH_already_active", none, "codex", "--resume")
	if err != nil || !slices.Equal(calls.resumes, []usageLimitResume{{Harness: "codex"}}) {
		t.Fatalf("switched meanwhile: calls = %+v err = %v", calls, err)
	}

	for _, tc := range []struct {
		code   string
		status int
		unsent bool
	}{
		{"CHAT_RESUME_QUEUED", http.StatusConflict, true},
		{"CHAT_RETRY_BUSY", http.StatusConflict, true},
		{"CHAT_USAGE_LIMIT_NOT_HELD", http.StatusConflict, false},
		{"INTERNAL", http.StatusInternalServerError, false},
		{"CHAT_PROVIDER_FAILED", http.StatusBadGateway, false},
	} {
		calls, out, err = run(t, tc.status, tc.code, func(c *switchCommandCalls) { c.postSwitch = true }, "codex", "--resume", "-m", "Mind the schema.", "--json")
		if ExitCode(err) != 1 || !strings.Contains(out, `"outcome": "switched"`) || !strings.Contains(out, `"messageDelivery": "not_sent"`) || strings.Contains(out, `"resumed"`) || len(calls.sends) != 0 {
			t.Fatalf("%s after the switch: calls = %+v out = %s err = %v", tc.code, calls, out, err)
		}
		again, check := strings.Contains(err.Error(), "run ao session switch demo-1 --resume"), strings.Contains(err.Error(), "Check the chat before resuming it or sending it again")
		if again != tc.unsent || check == tc.unsent {
			t.Fatalf("%s after the switch: err = %v", tc.code, err)
		}
	}

	calls, _, err = run(t, 0, "", func(c *switchCommandCalls) { c.resumeCode = "CHAT_USAGE_LIMIT_NOT_HELD" }, "--resume", "-m", "go on")
	if err == nil || ExitCode(err) != 1 || len(calls.sends) != 0 {
		t.Fatalf("nothing to resume: calls = %+v err = %v", calls, err)
	}

	calls, _, err = run(t, 0, "", func(c *switchCommandCalls) { c.resumeCode = "CHAT_INTERFACE_TRANSITION" }, "--resume")
	if err == nil || len(calls.resumes) != 1 {
		t.Fatalf("resume during someone else's move: calls = %+v err = %v", calls, err)
	}

	calls, _, err = run(t, 0, "", none, "codex", "--resume", "--force")
	if ExitCode(err) != 2 || len(calls.switches) != 0 {
		t.Fatalf("--resume --force: calls = %+v err = %v", calls, err)
	}
}

func TestSessionSwitchFromSkipsSessionsOfOtherOrchestrators(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, calls := switchCommandServer(t, 0, "")
	calls.sessions = `{"sessions":[{"id":"demo-1","harness":"claude-code"},{"id":"demo-2","harness":"claude-code"}]}`
	calls.notMine = "demo-2"
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "switch", "--from", "claude", "codex")
	if err != nil || !strings.Contains(out, "skipped demo-2, not one of your workers") || !strings.Contains(out, "switched 1 sessions from claude-code to codex") {
		t.Fatalf("out = %q err = %v", out, err)
	}
}

func TestSessionSwitchJSONDistinguishesSwitchAndMessageFailure(t *testing.T) {
	for _, tc := range []struct {
		name, body, outcome string
		wantSend            bool
	}{
		{"missing status", "{}", "unknown", false},
		{"pending", `{"status":"ok","switchPending":true}`, "unknown", false},
		{"message refused", `{"status":"ok","settingsUpdated":true}`, "updated", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv, calls := switchCommandServer(t, 0, "")
			calls.switchBody = tc.body
			calls.busyCode, calls.busySends = "SEND_FAILED", 1
			writeRunFileFor(t, cfg, srv)
			out, _, err := executeCLI(t, fakeClockDeps(), "session", "switch", "demo-1", "--model", "opus", "--message", "continue", "--json")
			var result sessionSwitchResult
			if ExitCode(err) != 1 || json.Unmarshal([]byte(out), &result) != nil || result.Outcome != tc.outcome || result.MessageSent || result.Error == "" || (calls.refusedSends != 0) != tc.wantSend || len(calls.sends) != 0 {
				t.Fatalf("out=%s err=%v refused=%d sent=%v", out, err, calls.refusedSends, calls.sends)
			}
		})
	}
}

func TestSessionSwitchBatchKeepsOrderAndConfirmedUpdates(t *testing.T) {
	cfg := setConfigEnv(t)
	second := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/sessions":
			_, _ = w.Write([]byte(`{"sessions":[{"id":"demo-2","harness":"codex"},{"id":"demo-1","harness":"codex"}]}`))
		case "/api/v1/sessions/demo-1/provider-switch":
			select {
			case <-second:
			case <-time.After(5 * time.Second):
				t.Error("second session did not reach send")
			}
			w.WriteHeader(http.StatusGatewayTimeout)
			_, _ = w.Write([]byte(`{"message":"no reply","code":"GATEWAY_TIMEOUT","requestId":"r1"}`))
		case "/api/v1/sessions/demo-2/provider-switch":
			_, _ = w.Write([]byte(`{"status":"ok","settingsUpdated":true}`))
		case "/api/v1/sessions/demo-2/send":
			close(second)
			w.WriteHeader(http.StatusGatewayTimeout)
			_, _ = w.Write([]byte(`{"message":"no reply","code":"GATEWAY_TIMEOUT","requestId":"r2"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 1, Port: serverPort(t, srv.URL), StartedAt: time.Now(), Hosted: true}); err != nil {
		t.Fatal(err)
	}
	out, _, err := executeCLI(t, fakeClockDeps(), "session", "switch", "--host", "office", "--from", "codex", "--effort", "high", "-m", "continue", "--json")
	var batch struct{ Sessions []sessionSwitchResult }
	if ExitCode(err) != 1 || json.Unmarshal([]byte(out), &batch) != nil || len(batch.Sessions) != 2 {
		t.Fatalf("out=%s err=%v", out, err)
	}
	first, last := batch.Sessions[0], batch.Sessions[1]
	if first.SessionID != "demo-1" || first.Outcome != "unknown" || first.RequestID != "r1" || first.MessageDelivery != "" ||
		last.SessionID != "demo-2" || last.Outcome != "updated" || last.RequestID != "r2" || last.MessageSent || last.MessageDelivery != "unconfirmed" ||
		!strings.Contains(first.Error, "ao session get demo-1 --host office") || !strings.Contains(last.Error, "ao session history demo-2 --host office") ||
		!strings.Contains(last.Error, "live chat or terminal") || !strings.Contains(last.Error, "queued or running") {
		t.Fatalf("out=%s", out)
	}
}

func TestSessionSwitchHostOfflineBeforeWrite(t *testing.T) {
	for _, tc := range []struct {
		name, outcome string
	}{{"before switch", "failed"}, {"before message", "switched"}} {
		t.Run(tc.name, func(t *testing.T) {
			var offline atomic.Bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v1/identity":
					if offline.Load() {
						w.WriteHeader(530)
						return
					}
					_, _ = w.Write([]byte(`{"hostId":"h_b","apiVersion":1}`))
				case "/api/v1/sessions/demo-1":
					offline.Store(tc.outcome == "failed")
					_, _ = w.Write([]byte(`{"session":{"id":"demo-1","harness":"claude-code"}}`))
				case "/api/v1/sessions/demo-1/provider-switch":
					if offline.Swap(true) {
						t.Error("switched after going offline")
					}
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				default:
					t.Errorf("unexpected request %s", r.URL.Path)
				}
			}))
			t.Cleanup(srv.Close)
			f := &linkFixture{listed: `[{"hostId":"h_b","label":"box","url":"` + srv.URL + `","token":"tok-b"}]`}
			f.start(t)
			f.signIn(t, accountHost{HostID: "h_b", Label: "box", URL: srv.URL, Token: "tok-b"})
			out, err := f.exec(t, "session", "switch", "demo-1", "codex", "--host", "box", "--message", "continue", "--json")
			var result sessionSwitchResult
			if ExitCode(err) != 1 || json.Unmarshal([]byte(out), &result) != nil || result.Outcome != tc.outcome || result.MessageSent || !strings.Contains(result.Error, "offline") ||
				tc.outcome == "switched" && (result.MessageDelivery != "not_sent" || !strings.Contains(result.Error, "message was not sent")) {
				t.Fatalf("out=%s err=%v", out, err)
			}
		})
	}
}

func TestSwitchDeliveryCancellation(t *testing.T) {
	for _, tc := range []struct {
		code, delivery string
	}{{"SESSION_COMPOSER_BUSY", "not_sent"}, {"CHAT_INTERFACE_TRANSITION", "not_sent"}, {"", "unconfirmed"}} {
		t.Run(cmp.Or(tc.code, "in flight"), func(t *testing.T) {
			cfg := setConfigEnv(t)
			if err := runfile.Write(cfg.runFile, runfile.Info{PID: 1, Port: 1234, StartedAt: time.Now()}); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			attempts, sleeps := 0, 0
			deps := fakeClockDeps()
			deps.Sleep = func(time.Duration) { sleeps++; cancel() }
			deps.HTTPClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path != "/api/v1/sessions/demo-1/send" {
					return jsonResponse(http.StatusNotFound, ""), nil
				}
				attempts++
				if tc.code == "" {
					cancel()
					return nil, ctx.Err()
				}
				return jsonResponse(http.StatusConflict, `{"code":"`+tc.code+`","message":"busy","requestId":"r1"}`), nil
			})}
			c := &commandContext{deps: deps.withDefaults()}
			result, err := c.finishSwitch(ctx, io.Discard, sessionSwitchResult{SessionID: "demo-1", Outcome: "switched"}, "continue")
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("err=%v", err)
			}
			result.recordError(err)
			if attempts != 1 || sleeps > 1 || result.Outcome != "switched" || result.MessageSent || result.MessageDelivery != tc.delivery || result.Code != tc.code || tc.code != "" && result.RequestID != "r1" {
				t.Fatalf("attempts=%d sleeps=%d result=%+v", attempts, sleeps, result)
			}
		})
	}
}

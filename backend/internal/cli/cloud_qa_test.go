package cli

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
)

// Tests for the QA end-to-end findings against a local control plane.

// Q2: a wait reports the failure of a sandbox that failed, with its code.
func TestCloudSessionWaitReportsAFailedSandbox(t *testing.T) {
	f := signedIn(t)
	f.json("GET "+orgBase+"/sessions/"+fakeSessionID, 200, map[string]any{"session": cloudSessionJSON(map[string]any{
		"activityState": "active", "runtimeState": "failed", "runtimeError": "docker engine returned 500",
	})})
	out, _, err := runCloud(t, "cloud", "session", "wait", fakeSessionID, "--until", "started", "--timeout", "1m", "--json")
	var res cloudWaitResult
	if ExitCode(err) != 1 || json.Unmarshal([]byte(out), &res) != nil || res.Status != cloudStatusFailed || res.Reason != "runtime_failed: docker engine returned 500" {
		t.Fatalf("exit %d (%v), output %s", ExitCode(err), err, out)
	}
	for name, tc := range map[string]struct {
		state, runtimeErr string
		connected         bool
		startup           *cloudapi.StartupError
		failed            bool
	}{
		"connected":            {state: "running", connected: true},
		"provisioning":         {state: "provisioning"},
		"failed":               {state: "failed", failed: true},
		"error, not connected": {runtimeErr: "boom", failed: true},
		"checkout failed":      {startup: &cloudapi.StartupError{Code: "repository_checkout_failed"}, failed: true},
		"provider waiting":     {state: "requested", runtimeErr: "no answer", startup: &cloudapi.StartupError{Code: "provider_unavailable"}},
		"provider gave up":     {state: "terminated", startup: &cloudapi.StartupError{Code: "provider_unavailable"}, failed: true},
	} {
		if _, failed := startFailure(tc.state, tc.runtimeErr, tc.connected, tc.startup); failed != tc.failed {
			t.Errorf("%s: failed = %v, want %v", name, failed, tc.failed)
		}
	}
}

// Q6: with CLI sign-ins turned off (a rollback), a CLI sign-in that needs
// renewing asks for `ao cloud login` (exit 3), which signs in the old way.
func TestCloudCLIAuthDisabledOnRefreshAsksToSignInAgain(t *testing.T) {
	f := signedIn(t)
	f.mu.Lock()
	f.cliAuth = false
	f.mu.Unlock()
	_, _, err := runCloud(t, "cloud", "project", "ls")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "CLI_AUTH_DISABLED") || !strings.Contains(err.Error(), "run `ao cloud login`") {
		t.Fatalf("exit %d, err %v", ExitCode(err), err)
	}
}

// Q8: the organization's or a key's own limits exit 3 and say whose limit,
// how much is in use and when it frees up.
func TestCloudLimitRefusalsNeedTheUser(t *testing.T) {
	for name, tc := range map[string]struct {
		code    string
		details map[string]any
		want    []string
	}{
		"active": {"ACTIVE_SESSION_LIMIT_REACHED", map[string]any{"scope": "org", "limit": 3, "active": 3},
			[]string{"the organization's limit of 3 active sessions is reached (3 active)", "ao cloud session kill", "ao cloud limits set"}},
		"minutes": {"DAILY_MINUTES_LIMIT_REACHED", map[string]any{"scope": "service_key", "limit": 600, "used": 612, "resetsAt": "2026-12-06T00:00:00Z"},
			[]string{"this service key's limit of 600 session minutes a day is used (612 used)", "resets at 2026-12-06T00:00:00Z", "ao cloud key create"}},
	} {
		t.Run(name, func(t *testing.T) {
			f := signedIn(t)
			f.route("POST "+orgBase+"/sessions", func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Retry-After", "3600")
				fakeError(w, http.StatusTooManyRequests, tc.code, tc.details)
			})
			_, _, err := runCloud(t, "cloud", "session", "create", "--project", fakeProjectID, "--agent", "codex", "--prompt", "go")
			if ExitCode(err) != exitNeedsInput {
				t.Fatalf("exit %d (%v), want 3", ExitCode(err), err)
			}
			for _, want := range tc.want {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("err %q lacks %q", err, want)
				}
			}
		})
	}
}

// Q9: key --json prints the contract's fields as AO Cloud returns them.
func TestCloudKeyJSONKeepsEveryField(t *testing.T) {
	f := signedIn(t)
	key := map[string]any{"id": fakeKeyID, "name": "ci", "last4": "cdef", "createdBy": "u-1", "createdByName": "Ada", "createdAt": "2026-12-05T10:00:00Z",
		"expiresAt": "2027-03-05T10:00:00Z", "lastUsedAt": nil, "revokedAt": nil, "limits": map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil}}
	f.json("GET "+orgBase+"/service-keys", 200, map[string]any{"keys": []any{key}})
	f.json("POST "+orgBase+"/service-keys", 201, map[string]any{"key": key, "secret": fakeServiceKy})
	for _, args := range [][]string{{"ls"}, {"create", "--name", "ci"}} {
		out, _, err := runCloud(t, append([]string{"cloud", "key", "--json"}, args...)...)
		if err != nil {
			t.Fatal(err)
		}
		var got map[string]any
		if err := json.Unmarshal([]byte(out), &got); err != nil {
			t.Fatal(err)
		}
		k, _ := got["key"].(map[string]any)
		if keys, ok := got["keys"].([]any); ok && len(keys) == 1 {
			k, _ = keys[0].(map[string]any)
		}
		limits, _ := k["limits"].(map[string]any)
		_, hasLastUsed := k["lastUsedAt"]
		_, hasRevoked := k["revokedAt"]
		_, hasMax := limits["maxActiveSessions"]
		if k["createdByName"] != "Ada" || !hasLastUsed || !hasRevoked || !hasMax {
			t.Errorf("%v: key = %v", args, k)
		}
	}
}

// Q12: Cobra turns `quoted` text in a flag's usage into its value name, so no
// flag's usage may hold a backtick.
func TestNoFlagUsageHasBackticks(t *testing.T) {
	var walk func(*cobra.Command)
	walk = func(cmd *cobra.Command) {
		check := func(flag *pflag.Flag) {
			if strings.Contains(flag.Usage, "`") {
				t.Errorf("%s --%s: usage %q has a backtick", cmd.CommandPath(), flag.Name, flag.Usage)
			}
		}
		cmd.LocalFlags().VisitAll(check)
		cmd.PersistentFlags().VisitAll(check)
		for _, child := range cmd.Commands() {
			walk(child)
		}
	}
	walk(NewRootCommand(Deps{}))
}

// Q13: with --json an error is one JSON object on stderr and stdout stays
// empty; the exit code does not change.
func TestCloudJSONErrors(t *testing.T) {
	f := signedIn(t)
	f.route("GET "+orgBase+"/sessions/"+fakeSessionID, func(w http.ResponseWriter, _ *http.Request) {
		fakeError(w, http.StatusNotFound, "SESSION_NOT_FOUND", map[string]any{"sessionId": fakeSessionID})
	})
	for _, tc := range []struct {
		args       []string
		exit       int
		code       string
		requestID  string
		hasDetails bool
	}{
		{[]string{"cloud", "session", "get", fakeSessionID, "--json"}, 1, "SESSION_NOT_FOUND", "req-1", true},
		{[]string{"cloud", "session", "get", "not-a-uuid", "--json"}, 2, "USAGE_ERROR", "", false},
	} {
		out, _, err := executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return false }}, tc.args...)
		if ExitCode(err) != tc.exit || out != "" {
			t.Fatalf("%v: exit %d, stdout %q", tc.args, ExitCode(err), out)
		}
		var got struct {
			Error struct {
				Code      string         `json:"code"`
				Message   string         `json:"message"`
				RequestID string         `json:"requestId"`
				Details   map[string]any `json:"details"`
				ExitCode  int            `json:"exitCode"`
			} `json:"error"`
		}
		if jsonErr := json.Unmarshal([]byte(err.Error()), &got); jsonErr != nil {
			t.Fatalf("%v: stderr text %q is not JSON: %v", tc.args, err, jsonErr)
		}
		if got.Error.Code != tc.code || got.Error.RequestID != tc.requestID || (got.Error.Details != nil) != tc.hasDetails || got.Error.Message == "" || got.Error.ExitCode != tc.exit {
			t.Errorf("%v: error = %+v", tc.args, got.Error)
		}
	}
	// Without --json the error stays plain text.
	if _, _, err := executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return false }}, "cloud", "session", "get", "not-a-uuid"); err == nil || strings.HasPrefix(err.Error(), "{") {
		t.Fatalf("plain error = %v", err)
	}
}

// Q15: --type is checked against what the agent takes, before any request.
func TestCloudAccountConnectChecksTheTypePerAgent(t *testing.T) {
	f := signedIn(t)
	_, _, err := runCloudIn(t, "sk-ant-api-key", "cloud", "account", "connect", "claude-code", "--secret", "-", "--type", "anthropic_api_key")
	if ExitCode(err) != 2 || !strings.Contains(err.Error(), "claude-code takes --type oauth_token, api_key") {
		t.Fatalf("exit %d, err %v", ExitCode(err), err)
	}
	if _, _, err := runCloudIn(t, "key", "cloud", "account", "connect", "cursor", "--secret", "-", "--type", "auth_json"); ExitCode(err) != 2 {
		t.Fatalf("cursor auth_json: exit %d, err %v", ExitCode(err), err)
	}
	if n := len(f.requests); n != 0 {
		t.Fatalf("%d requests sent for a wrong --type", n)
	}
}

// Q16: an argument that is not a session id is a usage error, sent nowhere.
func TestCloudSessionIDsAreChecked(t *testing.T) {
	f := signedIn(t)
	for _, args := range [][]string{
		{"get", "not-a-uuid"}, {"send", "not-a-uuid", "hi"}, {"kill", "not-a-uuid"}, {"wait", "not-a-uuid"},
		{"interrupt", "not-a-uuid"}, {"transcript", "not-a-uuid"}, {"resume", "not-a-uuid"}, {"rename", "not-a-uuid", "x"}, {"open", "not-a-uuid"},
	} {
		_, _, err := runCloud(t, append([]string{"cloud", "session"}, args...)...)
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "not a session id") {
			t.Errorf("%v: exit %d, err %v", args, ExitCode(err), err)
		}
	}
	if _, _, err := runCloud(t, "cloud", "artifact", "ls", "not-a-uuid"); ExitCode(err) != 2 {
		t.Errorf("artifact ls: exit %d, err %v", ExitCode(err), err)
	}
	if n := len(f.requests); n != 0 {
		t.Fatalf("%d requests sent for bad ids", n)
	}
}

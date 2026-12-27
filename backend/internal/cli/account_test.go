package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

type accountServer struct {
	resumes  []usageLimitResume
	mu       sync.Mutex
	requests []string
	switches []switchSessionAccountRequest
	polls    int
	final    string
}

func (a *accountServer) log(r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.requests = append(a.requests, r.Method+" "+r.URL.RequestURI())
}

func newAccountServer(t *testing.T, final string) (*httptest.Server, *accountServer) {
	t.Helper()
	state := &accountServer{final: final}
	accounts := `{"accounts":[` +
		`{"id":"device-claude","provider":"claude","device":true,"email":"me@example.com","plan":"max","default":true,"signedIn":true,"loggedIn":true},` +
		`{"id":"work","provider":"claude","device":false,"email":"work@example.com","plan":"team","default":false,"signedIn":true,"loggedIn":true,"orgId":"org-team-1","orgName":"Team"},` +
		`{"id":"device-codex","provider":"codex","device":true,"default":true,"signedIn":false,"loggedIn":false},` +
		`{"id":"device-agy","provider":"agy","device":true,"default":false,"signedIn":true,"loggedIn":true},` +
		`{"id":"device-opencode","provider":"opencode","device":true,"plan":"OpenCode Go","default":true,"signedIn":true,"loggedIn":true}]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/telemetry/cli-invoked" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		state.log(r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/agents/accounts":
			_, _ = io.WriteString(w, accounts)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/accounts/work/default":
			switch final {
			case "missing":
				_, _ = io.WriteString(w, `{"accounts":[]}`)
			case "superseded":
				_, _ = io.WriteString(w, accounts)
			default:
				_, _ = io.WriteString(w, `{"accounts":[{"id":"work","provider":"claude","email":"work@example.com","default":true}]}`)
			}
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "idle", false)+`}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/ghost":
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"Unknown session"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/agents/accounts/sessions/demo-1":
			_, _ = io.WriteString(w, `{"claude":"work","codex":"device-codex","opencode":"device-opencode"}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/agents/accounts/sessions/demo-1":
			var req switchSessionAccountRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			state.mu.Lock()
			state.switches = append(state.switches, req)
			state.mu.Unlock()
			w.WriteHeader(http.StatusAccepted)
			phase := "requested"
			if final == "immediate" {
				phase = "recovery_required"
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","transition":{"id":"t-1","phase":`+jsonQuote(phase)+`,"targetAccountId":`+jsonQuote(req.AccountID)+`},"resumeTurnId":"turn-1","resumeHarness":"claude-code"}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/agents/accounts/sessions/demo-2":
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error":"conflict","code":"AGENT_ACCOUNT_UNCHANGED","message":"already on that account"}`)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/conversation/usage-limit/resume"):
			var req usageLimitResume
			_ = json.NewDecoder(r.Body).Decode(&req)
			state.mu.Lock()
			state.resumes = append(state.resumes, req)
			state.mu.Unlock()
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"turnId":"turn-2","state":"queued"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1/interface-transition":
			state.mu.Lock()
			state.polls++
			id, phase := "t-1", "draining"
			if state.polls > 1 {
				phase = state.final
			}
			if phase == "superseded" {
				id, phase = "t-2", "draining"
			}
			state.mu.Unlock()
			switch phase {
			case "refused":
				w.WriteHeader(http.StatusForbidden)
				_, _ = io.WriteString(w, `{"error":"forbidden","code":"GRANT_REFUSED","message":"read refused","requestId":"req-1"}`)
				return
			case "wrong":
				_, _ = io.WriteString(w, `{"transition":{"id":"t-1","phase":"completed","targetAccountId":"other"}}`)
				return
			}
			_, _ = io.WriteString(w, `{"supported":true,"targetMode":"chat","transition":{"id":"`+id+`","phase":"`+phase+`","errorDetail":"the account is signed out"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, state
}

func runAccountCLI(t *testing.T, final string, args ...string) (string, *accountServer, error) {
	t.Helper()
	cfg := setConfigEnv(t)
	srv, state := newAccountServer(t, final)
	writeRunFileFor(t, cfg, srv)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
	if err != nil {
		t.Logf("stderr: %s", errOut)
	}
	return out, state, err
}

func TestAccountListFiltersByAgent(t *testing.T) {
	out, _, err := runAccountCLI(t, "completed", "account", "ls", "--agent", "claude-code")
	if err != nil {
		t.Fatalf("account ls: %v", err)
	}
	for _, want := range []string{"device-claude", "me@example.com [this computer's login]", "signed in, default", "work@example.com"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "device-codex") || strings.Contains(out, "device-agy") || strings.Contains(out, "device-opencode") {
		t.Fatalf("non-claude account listed under --agent claude-code:\n%s", out)
	}
	agyOut, _, err := runAccountCLI(t, "completed", "account", "ls", "--agent", "agy")
	if err != nil {
		t.Fatalf("account ls --agent agy: %v", err)
	}
	if !strings.Contains(agyOut, "device-agy") || strings.Contains(agyOut, "device-claude") || strings.Contains(agyOut, "device-codex") || strings.Contains(agyOut, "device-opencode") {
		t.Fatalf("unexpected --agent agy output:\n%s", agyOut)
	}
	for _, agent := range []string{"opencode", "opencode-v2"} {
		opencodeOut, _, err := runAccountCLI(t, "completed", "account", "ls", "--agent", agent)
		if err != nil {
			t.Fatalf("account ls --agent %s: %v", agent, err)
		}
		if !strings.Contains(opencodeOut, "device-opencode") || !strings.Contains(opencodeOut, "OpenCode Go") {
			t.Fatalf("--agent %s output missing the OpenCode account:\n%s", agent, opencodeOut)
		}
		for _, other := range []string{"device-claude", "device-codex", "device-agy"} {
			if strings.Contains(opencodeOut, other) {
				t.Fatalf("--agent %s listed %s:\n%s", agent, other, opencodeOut)
			}
		}
	}
}

func TestAccountListTellsOrganizationsApart(t *testing.T) {
	accounts := []agentAccount{
		{ID: "acme-1", Provider: "claude", Email: "dev@example.com", Plan: "team", SignedIn: true, OrgID: "aaaaaaaa-1111", OrgName: "Acme"},
		{ID: "acme-2", Provider: "claude", Email: "Dev@example.com", Plan: "team", SignedIn: true, OrgID: "bbbbbbbb-2222", OrgName: "Acme"},
		{ID: "personal", Provider: "claude", Email: "dev@example.com", Plan: "max", SignedIn: true, OrgID: "cccccccc-3333", OrgName: "Personal"},
		{ID: "solo", Provider: "codex", SignedIn: true},
	}
	var out strings.Builder
	cmd := &cobra.Command{}
	cmd.SetOut(&out)
	if err := writeAccountList(cmd, accounts); err != nil {
		t.Fatal(err)
	}
	orgs := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n")[1:] {
		fields := strings.Split(line, "  ")
		var cells []string
		for _, field := range fields {
			if field = strings.TrimSpace(field); field != "" {
				cells = append(cells, field)
			}
		}
		orgs[cells[0]] = cells[3]
	}
	want := map[string]string{"acme-1": "Acme (aaaaaaaa)", "acme-2": "Acme (bbbbbbbb)", "personal": "Personal", "solo": "-"}
	if !reflect.DeepEqual(orgs, want) {
		t.Fatalf("ORG column = %#v, want %#v\n%s", orgs, want, out.String())
	}
}

func TestAccountListJSONKeepsOrganization(t *testing.T) {
	out, _, err := runAccountCLI(t, "completed", "account", "ls", "--json")
	if err != nil {
		t.Fatalf("account ls --json: %v", err)
	}
	var res agentAccountsResponse
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("decode %q: %v", out, err)
	}
	for _, account := range res.Accounts {
		if account.ID == "work" && (account.OrgID != "org-team-1" || account.OrgName != "Team") {
			t.Fatalf("work account lost its organization: %#v", account)
		}
	}
}

func TestAccountListRejectsUnknownAgent(t *testing.T) {
	if _, _, err := runAccountCLI(t, "completed", "account", "ls", "--agent", "aider"); err == nil {
		t.Fatal("account ls --agent aider succeeded")
	}
}

func TestAccountListAcceptsOpenCodeAgent(t *testing.T) {
	out, _, err := runAccountCLI(t, "completed", "account", "ls", "--agent", "opencode")
	if err != nil {
		t.Fatalf("account ls --agent opencode: %v", err)
	}
	if !strings.Contains(out, "device-opencode") {
		t.Fatalf("account ls --agent opencode did not list the OpenCode account:\n%s", out)
	}
	if _, err := accountProvider("opencode-v2"); err != nil {
		t.Fatalf("accountProvider(opencode-v2) = %v, want the shared opencode provider", err)
	}
	if got, err := accountProvider("opencode"); err != nil || got != "opencode" {
		t.Fatalf("accountProvider(opencode) = %q, %v, want opencode", got, err)
	}
	if _, err := accountProvider("aider"); err == nil || !strings.Contains(err.Error(), "claude-code, codex, agy, opencode, grok, or perplexity") {
		t.Fatalf("accountProvider(aider) err = %v, want the accepted agents listed", err)
	}
}

func TestAccountDefault(t *testing.T) {
	out, state, err := runAccountCLI(t, "completed", "account", "default", "work")
	if err != nil {
		t.Fatalf("account default: %v", err)
	}
	if !strings.Contains(out, "work (work@example.com) is now the default for new claude-code sessions") {
		t.Fatalf("unexpected output:\n%s", out)
	}
	if want := []string{"POST /api/v1/agents/accounts/work/default"}; !reflect.DeepEqual(state.requests, want) {
		t.Fatalf("requests = %#v, want %#v", state.requests, want)
	}
}

func TestAccountShowDefaultsToThisSession(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "demo-1")
	if _, state, err := runAccountCLI(t, "completed", "account", "show", " "); ExitCode(err) != 2 || len(state.requests) > 0 {
		t.Fatalf("blank id: requests=%v err=%v", state.requests, err)
	}
	out, _, err := runAccountCLI(t, "completed", "account", "show")
	if err != nil {
		t.Fatalf("account show: %v", err)
	}
	if out != "claude-code: work\ncodex: device-codex\nagy: -\nopencode: device-opencode\n" {
		t.Fatalf("unexpected output:\n%q", out)
	}
}

func TestAccountShowRefusesUnknownSession(t *testing.T) {
	out, state, err := runAccountCLI(t, "completed", "account", "show", "ghost", "--json")
	if err == nil || !strings.Contains(err.Error(), "Unknown session") {
		t.Fatalf("account show ghost: err = %v, out = %q", err, out)
	}
	if out != "" {
		t.Fatalf("printed accounts for an unknown session: %q", out)
	}
	if want := []string{"GET /api/v1/sessions/ghost"}; !reflect.DeepEqual(state.requests, want) {
		t.Fatalf("requests = %#v, want %#v", state.requests, want)
	}
}

func TestAccountSwitchStartsWithoutWaiting(t *testing.T) {
	out, state, err := runAccountCLI(t, "completed", "account", "switch", "demo-1", "work", "--stop-turn")
	if err != nil {
		t.Fatalf("account switch: %v", err)
	}
	if !strings.Contains(out, "moving demo-1 to work (transition t-1, requested)") {
		t.Fatalf("unexpected output:\n%s", out)
	}
	if want := []switchSessionAccountRequest{{AccountID: "work", StopTurn: true}}; !reflect.DeepEqual(state.switches, want) {
		t.Fatalf("switch bodies = %#v, want %#v", state.switches, want)
	}
	if state.polls != 0 {
		t.Fatalf("polled %d times without --wait", state.polls)
	}
}

func TestAccountSwitchWaits(t *testing.T) {
	old := accountSwitchPoll
	accountSwitchPoll = time.Millisecond
	t.Cleanup(func() { accountSwitchPoll = old })

	out, state, err := runAccountCLI(t, "completed", "account", "switch", "demo-1", "work", "--wait")
	if err != nil {
		t.Fatalf("account switch --wait: %v", err)
	}
	if !strings.Contains(out, "moved demo-1 to work") || state.polls != 2 {
		t.Fatalf("output %q after %d polls", out, state.polls)
	}

	_, _, err = runAccountCLI(t, "failed", "account", "switch", "demo-1", "work", "--wait")
	if err == nil || !strings.Contains(err.Error(), "ended failed: the account is signed out") {
		t.Fatalf("failed move error = %v", err)
	}
}

func TestAccountSwitchWaitStopsWhenSuperseded(t *testing.T) {
	old := accountSwitchPoll
	accountSwitchPoll = time.Millisecond
	t.Cleanup(func() { accountSwitchPoll = old })

	_, state, err := runAccountCLI(t, "superseded", "account", "switch", "demo-1", "work", "--wait", "--timeout", "5s")
	if err == nil || !strings.Contains(err.Error(), "later change (transition t-2) replaced it") {
		t.Fatalf("superseded move error = %v", err)
	}
	if state.polls != 2 {
		t.Fatalf("polled %d times, want 2", state.polls)
	}
}

func TestAccountSwitchResume(t *testing.T) {
	old := accountSwitchPoll
	accountSwitchPoll = time.Millisecond
	t.Cleanup(func() { accountSwitchPoll = old })
	resumed := func(state *accountServer, want ...usageLimitResume) bool { return slices.Equal(state.resumes, want) }
	out, state, err := runAccountCLI(t, "completed", "account", "switch", "demo-1", "work", "--resume")
	if err != nil || state.polls != 2 || !resumed(state, usageLimitResume{TurnID: "turn-1", AccountID: "work", Harness: "claude-code"}) || !reflect.DeepEqual(state.switches, []switchSessionAccountRequest{{AccountID: "work", Resume: true}}) || !strings.Contains(out, "moved demo-1 to work\nresumed") {
		t.Fatalf("resume after the move: out = %q requests = %v err = %v", out, state.requests, err)
	}
	_, state, err = runAccountCLI(t, "failed", "account", "switch", "demo-1", "work", "--resume")
	if err == nil || !resumed(state) {
		t.Fatalf("resume after a failed move: requests = %v err = %v", state.requests, err)
	}
	_, state, err = runAccountCLI(t, "completed", "account", "switch", "demo-2", "work", "--resume")
	if err != nil || !resumed(state, usageLimitResume{AccountID: "work"}) {
		t.Fatalf("rerun after the move: requests = %v err = %v", state.requests, err)
	}
	_, state, err = runAccountCLI(t, "completed", "account", "switch", "demo-1", "work", "--resume", "--stop-turn")
	if ExitCode(err) != 2 || len(state.switches) != 0 {
		t.Fatalf("--resume --stop-turn: requests = %v err = %v", state.requests, err)
	}
}

func TestAccountDefaultNeedsConfirmation(t *testing.T) {
	for _, final := range []string{"missing", "superseded"} {
		out, _, err := runAccountCLI(t, final, "account", "default", "work", "--json")
		if ExitCode(err) != 1 || out != "" || !strings.Contains(err.Error(), "ao account ls") {
			t.Fatalf("%s: out = %q, err = %v", final, out, err)
		}
	}
}

func TestAccountSwitchReportsLastConfirmedTransition(t *testing.T) {
	old := accountSwitchPoll
	accountSwitchPoll = time.Millisecond
	t.Cleanup(func() { accountSwitchPoll = old })
	for _, tc := range []struct {
		final, phase string
		flags        []string
		exit         int
	}{
		{"immediate", "recovery_required", nil, 1},
		{"failed", "failed", []string{"--wait"}, 1},
		{"superseded", "draining", []string{"--wait"}, 1},
		{"wrong", "draining", []string{"--wait"}, 1},
		{"refused", "draining", []string{"--wait"}, 5},
		{"completed", "completed", []string{"--wait"}, 0},
		{"refused", "draining", []string{"--resume"}, 5},
		{"completed", "completed", []string{"--resume"}, 0},
	} {
		t.Run(tc.final, func(t *testing.T) {
			out, _, err := runAccountCLI(t, tc.final, append([]string{"account", "switch", "demo-1", "work", "--json"}, tc.flags...)...)
			var got switchSessionAccountResponse
			if ExitCode(err) != tc.exit || json.Unmarshal([]byte(out), &got) != nil || got.Transition.ID != "t-1" || string(got.Transition.Phase) != tc.phase || got.Transition.TargetAccountID != "work" ||
				got.Resumed != (tc.exit == 0 && slices.Contains(tc.flags, "--resume")) {
				t.Fatalf("out = %q, exit = %d, err = %v", out, ExitCode(err), err)
			}
		})
	}
}

func TestAccountSwitchRejectsInvalidWaitBeforeMoving(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "demo-1")
	for _, flags := range [][]string{{"--wait"}, {"--timeout", "2s"}, {"--wait", "--stop-turn", "--timeout", "0s"}} {
		_, state, err := runAccountCLI(t, "completed", append([]string{"account", "switch", "demo-1", "work"}, flags...)...)
		if ExitCode(err) != 2 || len(state.switches) != 0 {
			t.Fatalf("%v: switches=%v err=%v", flags, state.switches, err)
		}
	}
}

func TestAccountSwitchTimeoutDuringPoll(t *testing.T) {
	cfg := setConfigEnv(t)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 1, Port: 1234, StartedAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		timeout, flag string
		polls         int
	}{{"500ms", "--wait", 0}, {"2s", "--wait", 1}, {"2s", "--resume", 1}} {
		synctest.Test(t, func(t *testing.T) {
			writes, polls := 0, 0
			recovering := false
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch r.URL.Path {
				case "/api/v1/agents/accounts/sessions/demo-1":
					writes++
					return jsonResponse(202, `{"ok":true,"sessionId":"demo-1","transition":{"id":"t-1","phase":"draining","targetAccountId":"work"}}`), nil
				case "/api/v1/access/actions/session.interface-transition":
					return jsonResponse(http.StatusOK, `{"action":{"id":"session.interface-transition","method":"GET","path":"/api/v1/sessions/{sessionId}/interface-transition","parameters":[{"name":"sessionId","in":"path"}]}}`), nil
				case "/api/v1/sessions/demo-1/interface-transition":
					if recovering && r.Method == http.MethodGet {
						return jsonResponse(http.StatusOK, `{"transition":{"id":"t-1","phase":"cancelled","targetAccountId":"work"}}`), nil
					}
					polls++
					<-r.Context().Done()
					return nil, r.Context().Err()
				case "/api/v1/sessions/demo-1/conversation/usage-limit/resume":
					t.Error("resumed before the move ended")
					return jsonResponse(404, ""), nil
				default:
					return jsonResponse(404, ""), nil
				}
			})
			deps := Deps{ProcessAlive: func(int) bool { return true }, HTTPClient: &http.Client{Transport: transport}}
			out, _, err := executeCLIRoot(t, deps, "account", "switch", "demo-1", "work", tc.flag, "--timeout", tc.timeout, "--json")
			var stderr strings.Builder
			if err != nil {
				PrintError(&stderr, err)
			}
			var failure struct{ Error cliErrorBody }
			var got switchSessionAccountResponse
			if ExitCode(err) != 4 || writes != 1 || polls != tc.polls ||
				json.Unmarshal([]byte(out), &got) != nil || got.Transition.ID != "t-1" || got.Transition.Phase != "draining" || got.Transition.TargetAccountID != "work" ||
				json.Unmarshal([]byte(stderr.String()), &failure) != nil || failure.Error.ExitCode != 4 || !strings.Contains(failure.Error.Hint, `ao call session.interface-transition --input '{"sessionId":"demo-1"}'`) || !strings.Contains(failure.Error.Hint, got.Transition.ID) {
				t.Fatalf("writes=%d polls=%d stdout=%s stderr=%s", writes, polls, out, stderr.String())
			}
			recovering = true
			out, _, err = executeCLIRoot(t, deps, "call", "session.interface-transition", "--input", `{"sessionId":"demo-1"}`)
			var status sessionTransitionStatus
			if err != nil || writes != 1 || json.Unmarshal([]byte(out), &status) != nil || status.Transition == nil || status.Transition.ID != got.Transition.ID || status.Transition.Phase != "cancelled" {
				t.Fatalf("recovery writes=%d out=%s err=%v", writes, out, err)
			}
		})
	}
}

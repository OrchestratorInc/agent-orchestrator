package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget/budgettest"
)

type budgetDaemon struct {
	asked  []domain.BudgetRequest
	caller string
	status int
	answer string
}

func newBudgetDaemon(t *testing.T, answer string) *budgetDaemon {
	t.Helper()
	d := &budgetDaemon{status: http.StatusOK, answer: answer}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var req domain.BudgetRequest
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/budget" || json.Unmarshal(body, &req) != nil {
			t.Errorf("hit %s %s %s", r.Method, r.URL.Path, body)
		}
		d.asked, d.caller = append(d.asked, req), r.Header.Get(caller.Header)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(d.status)
		_, _ = io.WriteString(w, d.answer)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, testConfig{runFile: os.Getenv("AO_RUN_FILE"), dataDir: os.Getenv("AO_DATA_DIR")}, srv)
	return d
}

func (d *budgetDaemon) run(t *testing.T, args ...string) (string, string, error) {
	t.Helper()
	return executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"budget"}, args...)...)
}

func TestBudgetPrintsWhatTheSharedPackageSays(t *testing.T) {
	previous := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = previous })
	setConfigEnv(t)
	for _, c := range budgettest.Cases(t) {
		d := newBudgetDaemon(t, c.JSON)
		if out, _, err := d.run(t); err != nil || out != c.LocalText {
			t.Errorf("%s: %v\n%s", c.Name, err, out)
		}
		if out, _, err := d.run(t, "--json"); err != nil || out != c.JSON {
			t.Errorf("%s --json: %v\n%s", c.Name, err, out)
		}
	}
}

func TestBudgetAsksForTheProjectAndNamesTheCaller(t *testing.T) {
	setConfigEnv(t)
	d := newBudgetDaemon(t, `{}`)
	t.Setenv("AO_SESSION_ID", "mer-orchestrator")
	for _, args := range [][]string{{"--project", "mer"}, {"--orchestrator", "mer"}, {"-p", "mer"}} {
		d.asked = nil
		if _, _, err := d.run(t, args...); err != nil || len(d.asked) != 1 || d.asked[0].ProjectID != "mer" || d.asked[0].CloudBilling != nil || d.asked[0].CloudBillingProblem != "" {
			t.Errorf("%v: %v, asked %+v; not signed in is not a problem", args, err, d.asked)
		}
	}
	if d.caller != "mer-orchestrator" {
		t.Errorf("caller = %q, so the daemon cannot tell a worker from its orchestrator", d.caller)
	}
	d.status, d.answer = http.StatusBadRequest, `{"error":"bad_request","code":"BUDGET_ORCHESTRATOR_REQUIRED","message":"Only an orchestrator can read the budget"}`
	if _, _, err := d.run(t); err == nil || !strings.Contains(err.Error(), "Only an orchestrator can read the budget") {
		t.Errorf("a refused worker sees %v", err)
	}
	if _, _, err := d.run(t, "extra"); ExitCode(err) != 2 {
		t.Errorf("an argument: %v, want a usage error", err)
	}
}

func TestBudgetReadsThePlanWithItsOwnSignIn(t *testing.T) {
	const summary = `{"enabled":true,"billingMode":"self_serve","plan":"pro","entitled":true}`
	cloud := newCloudFake(t)
	cloud.me = `{"user":{"id":"me"},"organizations":[{"id":"org_team","offering":{"kind":"b2b"}}]}`
	worker := func(id string, extra map[string]any) {
		s := cloudSessionJSON(id, "p1", "worker", map[string]any{"createdByUserId": "me", "observedState": "running"})
		for k, v := range extra {
			s[k] = v
		}
		cloud.sessions[id] = s
	}
	worker("idle", nil)
	worker("asleep", map[string]any{"observedState": "paused"})
	worker("working", map[string]any{"activityState": "active"})
	worker("between-turns", map[string]any{"activeTurn": map[string]any{"state": "running"}})
	worker("orchestrator", map[string]any{"kind": "orchestrator"})
	worker("someone-elses", map[string]any{"createdByUserId": "you"})
	billing := func(status int) {
		cloud.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
			if path != "/orgs/org_team/billing" {
				return false
			}
			w.WriteHeader(status)
			_, _ = io.WriteString(w, summary)
			return true
		}
	}
	billing(http.StatusOK)
	d := newBudgetDaemon(t, `{}`)
	if _, _, err := d.run(t); err != nil {
		t.Fatal(err)
	}
	got := d.asked[0].CloudBilling
	if got == nil || string(got.Summary) != summary || time.Since(got.ReadAt) > time.Minute || !got.MachinesRead || d.asked[0].CloudBillingProblem != "" {
		t.Fatalf("sent %+v", d.asked[0])
	}
	if len(got.Machines) != 1 || got.Machines[0].SessionID != "idle" || got.Machines[0].IdleSince.IsZero() || got.Machines[0].Harness != "codex" {
		t.Errorf("idle machines = %+v, want only the person's own idle worker", got.Machines)
	}

	for _, tc := range []struct {
		name    string
		set     func()
		problem string
		sent    bool
	}{
		{"the billing route fails", func() { billing(http.StatusBadGateway) }, orchestratorbudget.ProblemUnreachable, false},
		{"no account ID to tell whose sessions they are", func() {
			billing(http.StatusOK)
			cloud.me = `{"organizations":[{"id":"org_team","offering":{"kind":"b2b"}}]}`
		}, "", true},
		{"the sign-in expired", func() { cloud.refresh = "revoked" }, orchestratorbudget.ProblemSignInExpired, false},
	} {
		tc.set()
		d.asked = nil
		if _, _, err := d.run(t); err != nil || len(d.asked) != 1 {
			t.Fatalf("%s: %v, asked %+v", tc.name, err, d.asked)
		}
		if req := d.asked[0]; req.CloudBillingProblem != tc.problem || (req.CloudBilling != nil) != tc.sent || tc.sent && req.CloudBilling.MachinesRead {
			t.Errorf("%s: sent %+v", tc.name, req)
		}
	}
}

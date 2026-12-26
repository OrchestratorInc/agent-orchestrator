package budget

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudsuggest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
)

var now = time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

func in(d time.Duration) *time.Time { at := now.Add(d); return &at }
func ptr[T any](v T) *T             { return &v }

// fake is every reader the service has.
type fake struct {
	views     []agentaccounts.AccountView
	viewsErr  error
	history   domain.UsageLimitHistory
	used      []domain.UsageReportSession
	records   []domain.SessionRecord
	spans     []domain.TurnSpan
	reports   map[domain.SessionID]domain.ReportRecord
	processes []domain.SessionID
	memoryErr error
	report    *cloudsuggest.Report
	reported  time.Time
	projects  []domain.ProjectID
	mode      domain.OrchestratorMode
}

func (f *fake) GetProject(_ context.Context, id string) (domain.ProjectRecord, bool, error) {
	return domain.ProjectRecord{ID: id}, id == "mer", nil
}

func (f *fake) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	i := slices.IndexFunc(f.records, func(r domain.SessionRecord) bool { return r.ID == id })
	if i < 0 {
		return domain.SessionRecord{}, false, nil
	}
	return f.records[i], true, nil
}

func (f *fake) ListSessions(_ context.Context, project domain.ProjectID) ([]domain.SessionRecord, error) {
	f.projects = append(f.projects, project)
	return slices.Clone(f.records), nil
}

func (f *fake) ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	return f.ListSessions(ctx, "")
}

func (f *fake) ListTurnSpans(_ context.Context, ids []domain.SessionID, _ time.Time) ([]domain.TurnSpan, error) {
	return slices.DeleteFunc(slices.Clone(f.spans), func(s domain.TurnSpan) bool { return !slices.Contains(ids, s.SessionID) }), nil
}

func (f *fake) GetLatestReportBySession(_ context.Context, id domain.SessionID) (domain.ReportRecord, bool, error) {
	report, ok := f.reports[id]
	return report, ok, nil
}

func (f *fake) List(_ context.Context, refresh bool) ([]agentaccounts.AccountView, error) {
	if refresh {
		return nil, errors.New("a budget must not force a provider read")
	}
	return f.views, f.viewsErr
}

func (f *fake) History(context.Context, int) (domain.UsageLimitHistory, error) { return f.history, nil }

func (f *fake) Report(_ context.Context, _, _ int, _ string, project domain.ProjectID) (domain.UsageReport, error) {
	f.projects = append(f.projects, project)
	return domain.UsageReport{Since: now.Add(-24 * time.Hour), Until: now, Sessions: f.used}, nil
}

func (f *fake) ListMemory(_ context.Context, project domain.ProjectID) ([]domain.SessionMemory, error) {
	f.projects = append(f.projects, project)
	out := make([]domain.SessionMemory, len(f.processes))
	for i, id := range f.processes {
		out[i].SessionID = id
	}
	return out, f.memoryErr
}

func (f *fake) LastReport() (cloudsuggest.Report, time.Time, bool) {
	if f.report == nil {
		return cloudsuggest.Report{}, time.Time{}, false
	}
	return *f.report, f.reported, true
}

func (f *fake) read(req domain.BudgetRequest) (orchestratorbudget.Budget, error) {
	return New(Deps{
		Store: f, Logins: f, LimitHistory: f, Usage: f, Processes: f, App: f, Now: func() time.Time { return now },
		Mode: func(context.Context) domain.OrchestratorMode { return f.mode },
	}).Budget(context.Background(), req)
}

func (f *fake) budget(t *testing.T, req domain.BudgetRequest) orchestratorbudget.Budget {
	t.Helper()
	got, err := f.read(req)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func account(id string, provider domain.AgentAccountProvider, windows ...domain.AgentAccountLimitWindow) agentaccounts.AccountView {
	view := agentaccounts.AccountView{Account: domain.AgentAccount{ID: id, Provider: provider, Home: "/h/" + id, Email: id + "@example.test"}, SignedIn: true, LoggedIn: true}
	if windows != nil {
		view.Limits = &domain.AgentAccountLimits{Windows: windows, FetchedAt: now.Add(-3 * time.Minute)}
	}
	return view
}

func week(used float64, resetsIn time.Duration) domain.AgentAccountLimitWindow {
	return domain.AgentAccountLimitWindow{ID: "week", Label: "Weekly", UsedPercent: used, ResetsAt: in(resetsIn), DurationMinutes: 7 * 24 * 60}
}

func session(id string, activity domain.ActivityState, idle time.Duration) domain.SessionRecord {
	return domain.SessionRecord{
		ID: domain.SessionID(id), ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, DisplayName: "Task " + id,
		Activity: domain.Activity{State: activity, LastActivityAt: now.Add(-idle)},
	}
}

func TestLoginsSayWhatIsKnownAndNeverZeroForUnknown(t *testing.T) {
	stale := account("stale", domain.AgentAccountProviderCodex, week(20, 90*time.Hour))
	stale.Limits.FetchedAt = now.Add(-time.Hour)
	stale.LimitsProblem = domain.AgentAccountProblemRateLimited
	perToken := account("key", domain.AgentAccountProviderClaude)
	perToken.Account.Kind = domain.AgentAccountKindAPIKey
	signedOut := account("out", domain.AgentAccountProviderClaude)
	signedOut.SignedIn, signedOut.LoggedIn = false, false
	neverUsed := agentaccounts.AccountView{Account: domain.AgentAccount{ID: "device-agy", Provider: domain.AgentAccountProviderAgy}}
	notInstalled := agentaccounts.AccountView{Account: domain.AgentAccount{ID: "device-codex", Provider: domain.AgentAccountProviderCodex}, IdentityErr: "not found", IdentityProblem: domain.AgentAccountProblemCLIMissing}
	failing := account("failing", domain.AgentAccountProviderClaude)
	failing.SignedIn, failing.IdentityErr, failing.IdentityProblem = false, "exit 1", domain.AgentAccountProblemSlow
	stored := account("stored", domain.AgentAccountProviderClaude)
	paid := account("paid", domain.AgentAccountProviderClaude, week(10, 80*time.Hour))
	paid.Limits.ExtraUsage = &domain.AgentAccountExtraUsage{Enabled: true}
	blocked := account("blocked", domain.AgentAccountProviderCodex, week(30, 80*time.Hour))
	blocked.Limits.ReachedScopes = []string{""}
	hidden := account("hidden", domain.AgentAccountProviderCodex, week(30, 80*time.Hour))
	hidden.Limits.ReachedScopes = []string{"spark"}

	f := &fake{
		views: []agentaccounts.AccountView{
			account("reset", domain.AgentAccountProviderClaude, week(95, -time.Minute), week(61.04, 96*time.Hour)),
			stale, perToken, signedOut, neverUsed, notInstalled, failing, stored, account("silent", domain.AgentAccountProviderClaude), paid, blocked, hidden,
		},
		history: domain.UsageLimitHistory{Logins: []domain.UsageLimitLogin{{AccountID: "stored", Windows: []domain.UsageLimitSpan{
			{WindowID: "week", Label: "Weekly", DurationMinutes: 7 * 24 * 60, ResetsAt: *in(48 * time.Hour), PeakUsedPercent: 70, LastReadAt: *in(-2 * time.Hour), State: domain.UsageLimitSpanOpen},
			{WindowID: "5h", Label: "5-hour", ResetsAt: *in(-time.Hour), PeakUsedPercent: 100, LastReadAt: *in(-2 * time.Hour), State: domain.UsageLimitSpanFinal},
		}}}},
	}
	got := f.budget(t, domain.BudgetRequest{})
	byID := map[string]orchestratorbudget.Login{}
	for _, held := range got.Logins {
		byID[held.AccountID] = held
	}
	if len(got.Logins) != 10 || byID["device-agy"].AccountID != "" || byID["device-codex"].AccountID != "" {
		t.Fatalf("logins = %+v, want every account but the agents this computer lacks or never signed in to", got.Logins)
	}
	reset := byID["reset"]
	if w := reset.Windows[0]; w.State != orchestratorbudget.WindowUnknown || w.UsedPercent != nil || w.ResetsAt != nil {
		t.Errorf("a window that reset after the reading = %+v, want unknown with no value", w)
	}
	if w := reset.Windows[1]; w.State != orchestratorbudget.WindowOK || *w.UsedPercent != 61 || w.RunsOutAt == nil || w.RunsOutAt.Before(now) {
		t.Errorf("a known window = %+v", w)
	}
	if held := byID["stale"]; held.Status != orchestratorbudget.LoginKnown || !held.Stale || held.Problem != "rate_limited" || !held.ReadAt.Equal(now.Add(-time.Hour)) {
		t.Errorf("stale = %+v", held)
	}
	for id, status := range map[string]string{
		"key": orchestratorbudget.LoginPerToken, "out": orchestratorbudget.LoginSignedOut, "failing": orchestratorbudget.LoginNoReading, "silent": orchestratorbudget.LoginNoReading,
	} {
		if held := byID[id]; held.Status != status || held.ReadAt != nil || len(held.Windows) != 0 {
			t.Errorf("%s = %+v, want %s with no windows", id, held, status)
		}
	}
	if held := byID["failing"]; held.Problem != "slow" {
		t.Errorf("failing = %+v, want the problem named", held)
	}
	if held := byID["stored"]; held.Status != orchestratorbudget.LoginKnown || !held.Stale || len(held.Windows) != 1 || *held.Windows[0].UsedPercent != 70 {
		t.Errorf("stored = %+v, want the open window from the kept readings", held)
	}
	if !byID["paid"].PaidExtra || byID["reset"].PaidExtra {
		t.Error("paidExtra must name only the login whose paid use is on")
	}
	if w := byID["blocked"].Windows[0]; w.State != orchestratorbudget.WindowReached || w.RunsOutAt != nil {
		t.Errorf("a limit the provider calls reached = %+v", w)
	}
	if held := byID["hidden"]; !held.Incomplete || held.Windows[0].State != orchestratorbudget.WindowOK {
		t.Errorf("a reached limit with no window = %+v, want incomplete", held)
	}
}

func TestLoginsListOneRowPerLoginAndSayWhenTheyCouldNotBeRead(t *testing.T) {
	for _, savedIsDefault := range []bool{true, false} {
		device := account("device-claude", domain.AgentAccountProviderClaude, week(90, 80*time.Hour))
		device.Account.Home, device.SameLoginAs, device.Default = "", "saved", !savedIsDefault
		saved := account("saved", domain.AgentAccountProviderClaude, week(90, 80*time.Hour))
		saved.Default = savedIsDefault
		got := (&fake{views: []agentaccounts.AccountView{device, saved}}).budget(t, domain.BudgetRequest{})
		if len(got.Logins) != 1 || !got.Logins[0].Default {
			t.Errorf("saved default %v: %+v, want only the default row", savedIsDefault, got.Logins)
		}
		if len(got.Advice) != 1 || len(got.Advice[0].Options) != 1 || got.Advice[0].Options[0].Code != orchestratorbudget.WaitForReset {
			t.Errorf("advice = %+v; a login must not be offered as its own way out", got.Advice)
		}
	}
	got := (&fake{viewsErr: errors.New("boom"), memoryErr: procmem.ErrUnsupported}).budget(t, domain.BudgetRequest{})
	if want := []string{"logins", "processes", "cloud_machines"}; !slices.Equal(got.Unknown, want) {
		t.Errorf("unknown = %v, want %v", got.Unknown, want)
	}
}

const billing = `{"enabled":true,"billingMode":"self_serve","plan":"pro","entitled":true,"credits":{"enabled":true,"balanceMinutes":240},
"usage":{"windowHours":5,"windowUsedMinutes":90,"windowLimitMinutes":600,"weeklyUsedMinutes":1700,"weeklyLimitMinutes":2000,"weeklyResetsAt":"2026-12-26T12:00:00Z"}}`

func cloudBilling(age time.Duration, machines ...domain.CloudMachine) *domain.CloudBilling {
	return &domain.CloudBilling{ReadAt: now.Add(-age), Summary: []byte(billing), MachinesRead: true, Machines: machines}
}

func TestCloudPrefersTheCallersReadAndSaysWhyItIsUnknown(t *testing.T) {
	signedIn := func(billing *domain.CloudBilling) *cloudsuggest.Report {
		return &cloudsuggest.Report{Signals: cloudsuggest.Signals{SignedIn: true, FreeCloudMinutesLeft: ptr(12)}, Billing: billing}
	}
	broken, undated := cloudBilling(0), cloudBilling(0)
	broken.Summary, undated.ReadAt = []byte(`"soon"`), time.Time{}
	for _, tc := range []struct {
		name     string
		fake     fake
		req      domain.BudgetRequest
		status   string
		source   string
		stale    bool
		machines bool
	}{
		{"no app report and no sign-in", fake{}, domain.BudgetRequest{}, "open_app", "", false, false},
		{"expired sign-in and no app", fake{}, domain.BudgetRequest{CloudBillingProblem: "sign_in_expired"}, "open_app", "", false, false},
		{"app signed out", fake{report: &cloudsuggest.Report{}, reported: now}, domain.BudgetRequest{}, "not_signed_in", "app", false, true},
		{"app signed out but still holding a plan", fake{report: &cloudsuggest.Report{Billing: cloudBilling(0)}, reported: now}, domain.BudgetRequest{}, "not_signed_in", "app", false, true},
		{"an older app sends no plan", fake{report: signedIn(nil), reported: now}, domain.BudgetRequest{}, "not_reported", "app", false, false},
		{"app plan", fake{report: signedIn(cloudBilling(4 * time.Minute)), reported: now}, domain.BudgetRequest{}, "known", "app", false, true},
		{"app plan read long ago", fake{report: signedIn(cloudBilling(3 * time.Hour)), reported: now}, domain.BudgetRequest{}, "known", "app", true, true},
		{"app closed", fake{report: signedIn(cloudBilling(12 * time.Minute)), reported: now.Add(-10 * time.Minute)}, domain.BudgetRequest{}, "known", "app", false, false},
		{"app plan that is no summary", fake{report: signedIn(broken), reported: now}, domain.BudgetRequest{}, "not_reported", "app", false, false},
		{"own sign-in wins", fake{report: &cloudsuggest.Report{}, reported: now}, domain.BudgetRequest{CloudBilling: cloudBilling(0)}, "known", "login", false, true},
		{"own read with no time", fake{}, domain.BudgetRequest{CloudBilling: undated}, "open_app", "", false, false},
		{"own sign-in expired, app signed in", fake{report: signedIn(cloudBilling(0)), reported: now}, domain.BudgetRequest{CloudBillingProblem: "sign_in_expired"}, "known", "app", false, true},
	} {
		got := tc.fake.budget(t, tc.req)
		c := got.Cloud
		if c.Status != tc.status || c.Source != tc.source || c.Stale != tc.stale || c.Problem != tc.req.CloudBillingProblem {
			t.Errorf("%s: %+v", tc.name, c)
		}
		if slices.Contains(got.Unknown, orchestratorbudget.UnknownCloudMachines) == tc.machines {
			t.Errorf("%s: unknown = %v, machines known %v", tc.name, got.Unknown, tc.machines)
		}
		if known := tc.status == "known"; known != (len(c.Windows) == 2) || known != (c.CreditMinutesLeft != nil) || known != (c.Plan == "pro") {
			t.Errorf("%s: %+v, want the plan only when it is known", tc.name, c)
		}
	}
	if got := (&fake{report: signedIn(nil), reported: now}).budget(t, domain.BudgetRequest{}); got.Cloud.FreeMinutesLeft == nil || *got.Cloud.FreeMinutesLeft != 12 {
		t.Errorf("free minutes an older app reports = %+v", got.Cloud)
	}
	onPlan := signedIn(nil)
	onPlan.Signals.Entitled = ptr(true)
	if got := (&fake{report: onPlan, reported: now}).budget(t, domain.BudgetRequest{}); got.Cloud.FreeMinutesLeft != nil {
		t.Errorf("an older app on a paid plan has %d free minutes, want none", *got.Cloud.FreeMinutesLeft)
	}
}

func TestSessionsCombineTokensTurnsReportsAndProcesses(t *testing.T) {
	busy, quiet, done, ended, old, prep, orch := session("busy", domain.ActivityActive, 0), session("quiet", domain.ActivityIdle, 3*time.Hour), session("done", domain.ActivityIdle, 5*time.Minute),
		session("ended", domain.ActivityIdle, 3*time.Hour), session("old", domain.ActivityIdle, 90*time.Hour), session("prep", domain.ActivityActive, 0), session("orch", domain.ActivityIdle, 3*time.Hour)
	ended.IsTerminated, old.IsTerminated, prep.IsTaskPreparation, orch.Kind = true, true, true, domain.KindOrchestrator
	f := &fake{
		records: []domain.SessionRecord{busy, quiet, done, ended, old, prep, orch, session("no-process", domain.ActivityIdle, 3*time.Hour)},
		used: []domain.UsageReportSession{
			{SessionID: "quiet", ProjectID: "mer", Tokens: 500, Title: "x"}, {SessionID: "busy", ProjectID: "mer", Tokens: 9000}, {SessionID: "deleted", ProjectID: "mer", Tokens: 700, Title: "Gone"},
		},
		spans: []domain.TurnSpan{
			{SessionID: "busy", StartedAt: now.Add(-20 * time.Minute)},
			{SessionID: "done", StartedAt: now.Add(-15 * time.Minute), EndedAt: now.Add(-5 * time.Minute)},
			{SessionID: "prep", StartedAt: now.Add(-5 * time.Hour)},
		},
		reports: map[domain.SessionID]domain.ReportRecord{
			"done": {State: domain.ReportDone, CreatedAt: now.Add(-5 * time.Minute)}, "quiet": {State: domain.ReportBlocked, CreatedAt: now},
		},
		processes: []domain.SessionID{"busy", "quiet", "done", "ended", "orch"},
	}
	req := domain.BudgetRequest{ProjectID: "mer", CloudBilling: cloudBilling(0,
		domain.CloudMachine{SessionID: "cloud-old", Title: "Load test", Harness: "codex", IdleSince: now.Add(-5 * time.Hour)},
		domain.CloudMachine{SessionID: "cloud-new", IdleSince: now.Add(-time.Hour)},
		domain.CloudMachine{SessionID: "cloud-undated"},
	)}
	got := f.budget(t, req)
	var rows []string
	for _, row := range got.Usage.Sessions {
		tokens, minutes := int64(-1), -1
		if row.Tokens != nil {
			tokens = *row.Tokens
		}
		if row.WorkedMinutes != nil {
			minutes = *row.WorkedMinutes
		}
		rows = append(rows, fmt.Sprintf("%s/%s/%s/%s/%d/%d", row.SessionID, row.Title, row.Kind, row.Harness, tokens, minutes))
	}
	if want := []string{"busy/Task busy/worker/claude-code/9000/20", "deleted/Gone///700/-1", "quiet/Task quiet/worker/claude-code/500/-1", "done/Task done/worker/claude-code/-1/10"}; !slices.Equal(rows, want) {
		t.Errorf("rows = %q, want %q", rows, want)
	}
	quietIDs := func(b orchestratorbudget.Budget) string {
		var out []string
		for _, q := range b.Quiet {
			out = append(out, q.SessionID+":"+q.Holds+":"+q.Why)
		}
		return strings.Join(out, " ")
	}
	if want := "cloud-old:cloud_machine:idle quiet:process:idle done:process:done"; quietIDs(got) != want {
		t.Errorf("quiet = %s, want %s", quietIDs(got), want)
	}
	if slices.ContainsFunc(f.projects, func(p domain.ProjectID) bool { return p != "mer" }) || len(f.projects) != 3 {
		t.Errorf("read projects %q, want only mer", f.projects)
	}

	req.ProjectOnly = true
	if held := f.budget(t, req); strings.Contains(quietIDs(held), "cloud") || !slices.Contains(held.Unknown, orchestratorbudget.UnknownCloudMachines) {
		t.Errorf("a caller held to some projects sees %s, unknown %v", quietIDs(held), held.Unknown)
	}
	f.memoryErr = errors.New("ps failed")
	if blind := f.budget(t, req); quietIDs(blind) != "" || !slices.Contains(blind.Unknown, orchestratorbudget.UnknownProcesses) {
		t.Errorf("processes that could not be read: quiet %s, unknown %v", quietIDs(blind), blind.Unknown)
	}
}

func TestBudgetRefusesAnUnknownProject(t *testing.T) {
	if _, err := (&fake{}).read(domain.BudgetRequest{ProjectID: "nope"}); err == nil || !strings.Contains(err.Error(), "Unknown project") {
		t.Fatalf("err = %v", err)
	}
}

func TestOnlyAV2OrchestratorAndThePersonReadTheBudget(t *testing.T) {
	orchestrator, worker, helper := session("orch", domain.ActivityActive, 0), session("w", domain.ActivityActive, 0), session("helper", domain.ActivityActive, 0)
	orchestrator.Kind, helper.Kind = domain.KindOrchestrator, domain.KindSubagent
	records := []domain.SessionRecord{orchestrator, worker, helper}
	for _, tc := range []struct {
		caller  domain.SessionID
		mode    domain.OrchestratorMode
		refused string
	}{
		{"", domain.OrchestratorModeV1, ""},
		{"", domain.OrchestratorModeV2, ""},
		{"orch", domain.OrchestratorModeV2, ""},
		{"orch", domain.OrchestratorModeV1, "BUDGET_V2_ONLY"},
		{"w", domain.OrchestratorModeV2, "BUDGET_ORCHESTRATOR_REQUIRED"},
		{"w", domain.OrchestratorModeV1, "BUDGET_ORCHESTRATOR_REQUIRED"},
		{"helper", domain.OrchestratorModeV2, "BUDGET_ORCHESTRATOR_REQUIRED"},
		{"gone", domain.OrchestratorModeV2, "SESSION_NOT_FOUND"},
	} {
		f := &fake{records: records, mode: tc.mode}
		got, err := f.read(domain.BudgetRequest{Caller: tc.caller})
		var refused *apierr.Error
		if errors.As(err, &refused) != (tc.refused != "") || refused != nil && refused.Code != tc.refused {
			t.Errorf("%q in %s: %v, want %q", tc.caller, tc.mode, err, tc.refused)
		}
		if tc.refused != "" && len(f.projects) != 0 {
			t.Errorf("%q in %s: read %d things before it was refused", tc.caller, tc.mode, len(f.projects))
		}
		if tc.refused == "" && (got.ProjectID == "mer") != (tc.caller == "orch") {
			t.Errorf("%q in %s: project %q, want an orchestrator's own by default", tc.caller, tc.mode, got.ProjectID)
		}
	}
}

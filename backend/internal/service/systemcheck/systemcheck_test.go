package systemcheck

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"testing"

	agentsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/agent"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/shellterm"
)

type fakeHarnessCatalog struct {
	inventory   agentsvc.Inventory
	err         error
	calls       int
	binary      agentsvc.Info
	search      agentsvc.Presence
	binaryCalls int
}

type fakeCommandRunner struct {
	err     error
	errors  []error
	stderr  []string
	stdout  string
	argv    []string
	argvLog [][]string
	run     func(context.Context) error
}

type fakeGitHubAuthTerminalOpener struct {
	input shellterm.OpenCommandTerminalInput
}

func (f *fakeGitHubAuthTerminalOpener) OpenCommandTerminal(_ context.Context, input shellterm.OpenCommandTerminalInput) (shellterm.ShellTerminal, error) {
	f.input = input
	return shellterm.ShellTerminal{HandleID: "shellterm-github"}, nil
}

func (f *fakeCommandRunner) Run(ctx context.Context, argv []string, stdout, stderr io.Writer) error {
	if f.run != nil {
		return f.run(ctx)
	}
	f.argv = append([]string(nil), argv...)
	f.argvLog = append(f.argvLog, append([]string(nil), argv...))
	_, _ = io.WriteString(stdout, f.stdout)
	if index := len(f.argvLog) - 1; index < len(f.stderr) {
		_, _ = io.WriteString(stderr, f.stderr[index])
	}
	if index := len(f.argvLog) - 1; index < len(f.errors) {
		return f.errors[index]
	}
	return f.err
}

func (f *fakeHarnessCatalog) RefreshFresh(context.Context) (agentsvc.Inventory, error) {
	f.calls++
	return f.inventory, f.err
}

func (f *fakeHarnessCatalog) FindInstalledBinary(context.Context) (agentsvc.Info, agentsvc.Presence) {
	f.binaryCalls++
	return f.binary, f.search
}

func lookPathFound(paths map[string]string) func(string) (string, error) {
	return func(name string) (string, error) {
		if p, ok := paths[name]; ok {
			return p, nil
		}
		return "", errors.New("exec: " + name + ": executable file not found in $PATH")
	}
}

func TestCheck_AllSatisfied(t *testing.T) {
	catalog := &fakeHarnessCatalog{inventory: agentsvc.Inventory{
		Installed: []agentsvc.Info{{ID: "claude-code", Label: "Claude Code"}},
	}}
	svc := NewWithCommandRunner(catalog, executableFinderFunc(lookPathFound(map[string]string{
		"git": "/usr/bin/git",
		"gh":  "/usr/bin/gh",
	})), &fakeCommandRunner{stdout: `{"hosts":{"github.com":[{"active":true,"state":"success"}]}}`})

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true; requirements=%+v", report.Requirements)
	}
	if len(report.Requirements) != 4 {
		t.Fatalf("len(Requirements) = %d, want 4", len(report.Requirements))
	}
	wantOrder := []string{"git", "harness", "gh", "github-auth"}
	wantRequired := map[string]bool{"git": true, "harness": true, "gh": false, "github-auth": false}
	for i, id := range wantOrder {
		if report.Requirements[i].ID != id {
			t.Fatalf("Requirements[%d].ID = %q, want %q", i, report.Requirements[i].ID, id)
		}
		if !report.Requirements[i].Satisfied {
			t.Fatalf("Requirements[%d] (%s) not satisfied", i, id)
		}
		if report.Requirements[i].Required != wantRequired[id] {
			t.Fatalf("Requirements[%d] (%s).Required = %v, want %v", i, id, report.Requirements[i].Required, wantRequired[id])
		}
	}
}

func TestCheckStartup_SkipsAgentInventory(t *testing.T) {
	catalog := &fakeHarnessCatalog{
		err:    errors.New("agent auth probe must not run at startup"),
		binary: agentsvc.Info{ID: "claude-code", Label: "Claude Code"},
		search: agentsvc.PresenceFound,
	}
	runner := &fakeCommandRunner{err: errors.New("credential probe must not run at startup")}
	svc := NewWithCommandRunner(catalog, executableFinderFunc(lookPathFound(map[string]string{
		"git": "/usr/bin/git",
		"gh":  "/usr/bin/gh",
	})), runner)

	report, err := svc.CheckStartup(context.Background())
	if err != nil {
		t.Fatalf("CheckStartup() error = %v", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true; requirements=%+v", report.Requirements)
	}
	if catalog.calls != 0 {
		t.Fatalf("RefreshFresh calls = %d, want 0", catalog.calls)
	}
	if catalog.binaryCalls != 1 {
		t.Fatalf("FindInstalledBinary calls = %d, want 1", catalog.binaryCalls)
	}
	if runner.argv != nil {
		t.Fatalf("startup auth probe argv = %#v, want no command", runner.argv)
	}
	if len(report.Requirements) != 3 {
		t.Fatalf("len(Requirements) = %d, want 3", len(report.Requirements))
	}
	for i, want := range []string{"git", "harness", "gh"} {
		if report.Requirements[i].ID != want {
			t.Fatalf("Requirements[%d].ID = %q, want %q", i, report.Requirements[i].ID, want)
		}
	}
}

func TestCheckStartup_NoAgentBinaryBlocksReady(t *testing.T) {
	svc := NewWithLookPath(&fakeHarnessCatalog{search: agentsvc.PresenceMissing}, lookPathFound(map[string]string{
		"git": "/usr/bin/git",
	}))

	report, err := svc.CheckStartup(context.Background())
	if err != nil {
		t.Fatalf("CheckStartup() error = %v", err)
	}
	if report.Ready {
		t.Fatalf("Ready = true, want false")
	}
	if harness := requirementByID(t, report, "harness"); harness.Satisfied || !harness.Required {
		t.Fatalf("harness = %+v, want required unsatisfied requirement", harness)
	}
}

// A slow, failed, or unfinished agent check is not proof that no agent is
// installed. It must not show the blocking "No coding agent found" dialog.
func TestCheckStartup_UnconfirmedAgentPresenceDoesNotBlockReady(t *testing.T) {
	svc := NewWithLookPath(&fakeHarnessCatalog{search: agentsvc.PresenceUnconfirmed}, lookPathFound(map[string]string{
		"git": "/usr/bin/git",
	}))

	report, err := svc.CheckStartup(context.Background())
	if err != nil {
		t.Fatalf("CheckStartup() error = %v", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true; requirements=%+v", report.Requirements)
	}
	if harness := requirementByID(t, report, "harness"); harness.Satisfied || harness.Required || harness.Detail == "" {
		t.Fatalf("harness = %+v, want an unsatisfied, non-blocking requirement with a reason", harness)
	}
}

func TestCheck_GitMissing(t *testing.T) {
	catalog := &fakeHarnessCatalog{inventory: agentsvc.Inventory{
		Installed: []agentsvc.Info{{ID: "claude-code", Label: "Claude Code"}},
	}}
	svc := NewWithLookPath(catalog, lookPathFound(map[string]string{}))

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v", err)
	}
	if report.Ready {
		t.Fatalf("Ready = true, want false")
	}
	git := requirementByID(t, report, "git")
	if git.Satisfied {
		t.Fatalf("git.Satisfied = true, want false")
	}
	if git.Detail == "" {
		t.Fatalf("git.Detail is empty, want a not-found message")
	}
}

func TestCheck_NoHarnessInstalled(t *testing.T) {
	catalog := &fakeHarnessCatalog{inventory: agentsvc.Inventory{Installed: nil}}
	svc := NewWithLookPath(catalog, lookPathFound(map[string]string{
		"git": "/usr/bin/git",
	}))

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v", err)
	}
	if report.Ready {
		t.Fatalf("Ready = true, want false")
	}
	harness := requirementByID(t, report, "harness")
	if harness.Satisfied {
		t.Fatalf("harness.Satisfied = true, want false")
	}
	if harness.Detail == "" {
		t.Fatalf("harness.Detail is empty, want a not-found message")
	}
}

func TestCheck_HarnessCatalogError(t *testing.T) {
	catalog := &fakeHarnessCatalog{err: errors.New("probe boom")}
	svc := NewWithLookPath(catalog, lookPathFound(map[string]string{
		"git": "/usr/bin/git",
	}))

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v, want nil (harness errors fold into the requirement)", err)
	}
	if report.Ready {
		t.Fatalf("Ready = true, want false")
	}
	harness := requirementByID(t, report, "harness")
	if harness.Satisfied {
		t.Fatalf("harness.Satisfied = true, want false")
	}
	if harness.Detail != "probe boom" {
		t.Fatalf("harness.Detail = %q, want %q", harness.Detail, "probe boom")
	}
}

func TestCheck_GHPresent(t *testing.T) {
	catalog := &fakeHarnessCatalog{inventory: agentsvc.Inventory{
		Installed: []agentsvc.Info{{ID: "claude-code", Label: "Claude Code"}},
	}}
	svc := NewWithLookPath(catalog, lookPathFound(map[string]string{
		"git": "/usr/bin/git",
		"gh":  "/usr/bin/gh",
	}))

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true")
	}
	gh := requirementByID(t, report, "gh")
	if !gh.Satisfied {
		t.Fatalf("gh.Satisfied = false, want true")
	}
	if gh.Required {
		t.Fatalf("gh.Required = true, want false (gh is advisory)")
	}
	if gh.Detail == "" {
		t.Fatalf("gh.Detail is empty, want the resolved path")
	}
}

// TestCheck_GHMissing confirms gh being absent neither fails the requirement's
// sibling checks nor flips Ready — this is the whole point of gh being
// Required: false. Since git and harness are all satisfied here, this is
// also the "Ready stays true when ONLY gh is unsatisfied" case.
func TestCheck_GHMissing(t *testing.T) {
	catalog := &fakeHarnessCatalog{inventory: agentsvc.Inventory{
		Installed: []agentsvc.Info{{ID: "claude-code", Label: "Claude Code"}},
	}}
	svc := NewWithLookPath(catalog, lookPathFound(map[string]string{
		"git": "/usr/bin/git",
	}))

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true (gh is advisory and must not block readiness); requirements=%+v", report.Requirements)
	}
	gh := requirementByID(t, report, "gh")
	if gh.Satisfied {
		t.Fatalf("gh.Satisfied = true, want false")
	}
	if gh.Required {
		t.Fatalf("gh.Required = true, want false")
	}
	if gh.Detail == "" {
		t.Fatalf("gh.Detail is empty, want a not-found message")
	}
	if auth, err := svc.CheckGitHubAuth(context.Background()); err != nil || auth != gh {
		t.Fatalf("auth = %+v, err = %v, want the missing CLI requirement", auth, err)
	}
}

func TestCheckGitHubAuth_TimeoutIsNotSignOut(t *testing.T) {
	catalog := &fakeHarnessCatalog{binary: agentsvc.Info{ID: "claude-code", Label: "Claude Code"}, search: agentsvc.PresenceFound}
	runner := &fakeCommandRunner{err: context.DeadlineExceeded}
	svc := NewWithCommandRunner(catalog, executableFinderFunc(lookPathFound(map[string]string{
		"git": "/usr/bin/git", "gh": "/usr/bin/gh",
	})), runner)

	auth, err := svc.CheckGitHubAuth(context.Background())
	if err == nil || auth != (Requirement{}) {
		t.Fatalf("auth = %+v, err = %v, want a failed check without a sign-in requirement", auth, err)
	}
	wantCalls := [][]string{
		{"/usr/bin/gh", "auth", "status", "--active", "--json", "hosts"},
		{"/usr/bin/gh", "auth", "token"},
	}
	if len(runner.argvLog) != len(wantCalls) {
		t.Fatalf("auth probe argv = %#v, want %#v", runner.argvLog, wantCalls)
	}
	for i := range wantCalls {
		if !slices.Equal(runner.argvLog[i], wantCalls[i]) {
			t.Fatalf("auth probe argv = %#v, want %#v", runner.argvLog, wantCalls)
		}
	}
}

func TestCheckGitHubAuth_FallsBackForOlderGitHubCLI(t *testing.T) {
	runner := &fakeCommandRunner{errors: []error{errors.New("unknown flag: --json"), nil}}
	svc := NewWithCommandRunner(&fakeHarnessCatalog{}, executableFinderFunc(lookPathFound(map[string]string{
		"gh": "/usr/bin/gh",
	})), runner)

	auth, err := svc.CheckGitHubAuth(context.Background())
	if err != nil {
		t.Fatalf("CheckGitHubAuth() error = %v", err)
	}
	if !auth.Satisfied {
		t.Fatalf("github-auth = %+v, want local token fallback to satisfy auth", auth)
	}
	wantCalls := [][]string{
		{"/usr/bin/gh", "auth", "status", "--active", "--json", "hosts"},
		{"/usr/bin/gh", "auth", "token"},
	}
	if len(runner.argvLog) != len(wantCalls) {
		t.Fatalf("auth probe argv = %#v, want %#v", runner.argvLog, wantCalls)
	}
	for i := range wantCalls {
		if !slices.Equal(runner.argvLog[i], wantCalls[i]) {
			t.Fatalf("auth probe argv = %#v, want %#v", runner.argvLog, wantCalls)
		}
	}
}

func TestCheckGitHubAuth_OlderCLIRequiresExplicitSignOut(t *testing.T) {
	const noHosts = "You are not logged into any GitHub hosts. To log in, run: gh auth login\n"
	for _, tc := range []struct {
		flag, status string
		signedOut    bool
	}{
		{"--active", noHosts, true},
		{"--json", noHosts, true},
		{"--active", "github.com\n  X Failed to log in to github.com", false},
		{"--json", "", false},
	} {
		runner := &fakeCommandRunner{
			err:    errors.New("exit status 1"),
			stderr: []string{"unknown flag: " + tc.flag + "\n\nUsage: gh auth status [flags]", "no oauth token found for github.com", tc.status},
		}
		svc := NewWithCommandRunner(&fakeHarnessCatalog{}, executableFinderFunc(lookPathFound(map[string]string{"gh": "/usr/bin/gh"})), runner)
		auth, err := svc.CheckGitHubAuth(context.Background())
		if tc.signedOut {
			if err != nil || auth.ID != "github-auth" || auth.Satisfied || auth.Required {
				t.Fatalf("%s: auth = %+v, err = %v, want signed out", tc.flag, auth, err)
			}
		} else if err == nil || auth != (Requirement{}) {
			t.Fatalf("status %q: auth = %+v, err = %v, want inconclusive", tc.status, auth, err)
		}
		if len(runner.argvLog) != 3 || !slices.Equal(runner.argvLog[2], []string{"/usr/bin/gh", "auth", "status"}) {
			t.Fatalf("calls = %v, want plain status after token failure", runner.argvLog)
		}
	}
}

func TestCheckGitHubAuth_LocalTokenIsFloor(t *testing.T) {
	for _, output := range []string{
		`{"hosts":{"github.com":[{"active":true,"state":"error","error":"proxyconnect tcp: connection refused"}]}}`,
		`{"hosts":{"github.com":[{"active":true,"state":"failure"}]}}`,
		`invalid json`,
		`{"hosts":null}`,
	} {
		for _, hasToken := range []bool{true, false} {
			t.Run(output+fmt.Sprint(hasToken), func(t *testing.T) {
				var tokenErr error
				if !hasToken {
					tokenErr = errors.New("credential store locked")
				}
				runner := &fakeCommandRunner{stdout: output, errors: []error{nil, tokenErr}}
				svc := NewWithCommandRunner(&fakeHarnessCatalog{}, executableFinderFunc(lookPathFound(map[string]string{"gh": "/usr/bin/gh"})), runner)
				auth, err := svc.CheckGitHubAuth(context.Background())
				if (err == nil) != hasToken || auth.Satisfied != hasToken {
					t.Fatalf("auth = %+v, err = %v, want satisfied=%v", auth, err, hasToken)
				}
				if len(runner.argvLog) != 2 || !slices.Equal(runner.argvLog[1], []string{"/usr/bin/gh", "auth", "token"}) {
					t.Fatalf("calls = %v", runner.argvLog)
				}
			})
		}
	}
}

func TestCheckGitHubAuth_AcceptsActiveEnterpriseHost(t *testing.T) {
	runner := &fakeCommandRunner{stdout: `{"hosts":{"github.example.com":[{"active":true,"state":"success"}]}}`}
	svc := NewWithCommandRunner(&fakeHarnessCatalog{}, executableFinderFunc(lookPathFound(map[string]string{
		"gh": "/usr/bin/gh",
	})), runner)

	auth, err := svc.CheckGitHubAuth(context.Background())
	if err != nil {
		t.Fatalf("CheckGitHubAuth() error = %v", err)
	}
	if !auth.Satisfied {
		t.Fatalf("github-auth = %+v, want satisfied for active Enterprise host", auth)
	}
}

func TestCheckGitHubAuth_MissingCommandRunnerDoesNotReportAuthenticated(t *testing.T) {
	svc := NewWithLookPath(&fakeHarnessCatalog{}, lookPathFound(map[string]string{"gh": "/usr/bin/gh"}))

	auth, err := svc.CheckGitHubAuth(context.Background())
	if err == nil || auth != (Requirement{}) {
		t.Fatalf("auth = %+v, err = %v, want a failed check", auth, err)
	}
}

func TestOpenGitHubAuthTerminalUsesTrustedCommand(t *testing.T) {
	svc := NewWithLookPath(&fakeHarnessCatalog{}, lookPathFound(map[string]string{"gh": "/usr/local/bin/gh"}))
	opener := &fakeGitHubAuthTerminalOpener{}
	svc.SetGitHubAuthTerminalOpener(opener)

	terminal, err := svc.OpenGitHubAuthTerminal(context.Background())
	if err != nil {
		t.Fatalf("OpenGitHubAuthTerminal() error = %v", err)
	}
	if terminal.HandleID != "shellterm-github" {
		t.Fatalf("terminal handle = %q, want shellterm-github", terminal.HandleID)
	}
	if got, want := opener.input.Argv, []string{"/usr/local/bin/gh", "auth", "login"}; !slices.Equal(got, want) {
		t.Fatalf("terminal argv = %#v, want %#v", got, want)
	}
	if opener.input.Title != "Connect GitHub" {
		t.Fatalf("terminal title = %q, want Connect GitHub", opener.input.Title)
	}
}

func TestCheck_ContextAlreadyDone(t *testing.T) {
	catalog := &fakeHarnessCatalog{}
	svc := NewWithLookPath(catalog, lookPathFound(nil))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err := svc.Check(ctx)
	if err == nil {
		t.Fatalf("Check() error = nil, want context.Canceled")
	}
}

func requirementByID(t *testing.T, report Report, id string) Requirement {
	t.Helper()
	for _, req := range report.Requirements {
		if req.ID == id {
			return req
		}
	}
	t.Fatalf("no requirement with id %q in %+v", id, report.Requirements)
	return Requirement{}
}

// The first subprocess consumes its entire budget; fallback must still be able
// to read credentials, without extending a caller's own cancellation deadline.
func TestCheckGitHubAuth_FallbackHasFreshDeadline(t *testing.T) {
	calls := 0
	runner := &fakeCommandRunner{run: func(ctx context.Context) error {
		calls++
		if calls == 1 {
			<-ctx.Done()
			return ctx.Err()
		}
		if err := ctx.Err(); err != nil {
			t.Fatalf("fallback started with expired context: %v", err)
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("fallback has no deadline")
		}
		return nil
	}}
	svc := NewWithCommandRunner(&fakeHarnessCatalog{}, executableFinderFunc(lookPathFound(map[string]string{"gh": "/usr/bin/gh"})), runner)
	auth, err := svc.CheckGitHubAuth(context.Background())
	if err != nil || !auth.Satisfied || calls != 2 {
		t.Fatalf("auth = %+v, err = %v, calls = %d", auth, err, calls)
	}
}

func TestCheckGitHubAuth_EmptyHostsIsSignedOut(t *testing.T) {
	runner := &fakeCommandRunner{stdout: `{"hosts":{}}`}
	svc := NewWithCommandRunner(&fakeHarnessCatalog{}, executableFinderFunc(lookPathFound(map[string]string{"gh": "/usr/bin/gh"})), runner)
	auth, err := svc.CheckGitHubAuth(context.Background())
	if err != nil || auth.Satisfied || auth.Required || auth.ID != "github-auth" {
		t.Fatalf("auth = %+v, err = %v", auth, err)
	}
	if len(runner.argvLog) != 1 {
		t.Fatalf("unexpected token fallback: %v", runner.argvLog)
	}
}

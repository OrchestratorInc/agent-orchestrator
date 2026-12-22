package systemcheck

import (
	"context"
	"errors"

	"io"
	"runtime"

	"testing"

	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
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

func (f *fakeCommandRunner) Run(ctx context.Context, argv []string, stdout, _ io.Writer) error {
	if f.run != nil {
		return f.run(ctx)
	}
	f.argv = append([]string(nil), argv...)
	f.argvLog = append(f.argvLog, append([]string(nil), argv...))
	_, _ = io.WriteString(stdout, f.stdout)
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
		"git":  "/usr/bin/git",
		"tmux": "/usr/bin/tmux",
		"gh":   "/usr/bin/gh",
	})), &fakeCommandRunner{stdout: `{"hosts":{"github.com":[{"active":true,"state":"success"}]}}`})

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true; requirements=%+v", report.Requirements)
	}
	if len(report.Requirements) != 3 {
		t.Fatalf("len(Requirements) = %d, want 3", len(report.Requirements))
	}
	wantOrder := []string{"git", "tmux", "harness"}
	wantRequired := map[string]bool{"git": true, "tmux": false, "harness": false}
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
		"git":  "/usr/bin/git",
		"tmux": "/usr/bin/tmux",
		"gh":   "/usr/bin/gh",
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
	for i, want := range []string{"git", "tmux", "harness"} {
		if report.Requirements[i].ID != want {
			t.Fatalf("Requirements[%d].ID = %q, want %q", i, report.Requirements[i].ID, want)
		}
	}
}

func TestCheckStartup_NoAgentBinaryIsAdvisory(t *testing.T) {
	svc := NewWithLookPath(&fakeHarnessCatalog{search: agentsvc.PresenceMissing}, lookPathFound(map[string]string{
		"git":  "/usr/bin/git",
		"tmux": "/usr/bin/tmux",
	}))

	report, err := svc.CheckStartup(context.Background())
	if err != nil {
		t.Fatalf("CheckStartup() error = %v", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true")
	}
	if harness := requirementByID(t, report, "harness"); harness.Satisfied || harness.Required {
		t.Fatalf("harness = %+v, want advisory unsatisfied requirement", harness)
	}
}

// A slow, failed, or unfinished agent check is not proof that no agent is
// installed. It must not show the blocking "No coding agent found" dialog.
func TestCheckStartup_UnconfirmedAgentPresenceDoesNotBlockReady(t *testing.T) {
	svc := NewWithLookPath(&fakeHarnessCatalog{search: agentsvc.PresenceUnconfirmed}, lookPathFound(map[string]string{
		"git":  "/usr/bin/git",
		"tmux": "/usr/bin/tmux",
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
	svc := NewWithLookPath(catalog, lookPathFound(map[string]string{
		"tmux": "/usr/bin/tmux",
	}))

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
	if tmux := requirementByID(t, report, "tmux"); !tmux.Satisfied {
		t.Fatalf("tmux.Satisfied = false, want true")
	}
}

func TestCheck_TmuxMissing(t *testing.T) {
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
		t.Fatalf("Ready = false, want true")
	}
	tmux := requirementByID(t, report, "tmux")
	if tmux.Satisfied {
		t.Fatalf("tmux.Satisfied = true, want false")
	}
	if tmux.Detail == "" {
		t.Fatalf("tmux.Detail is empty, want a not-found message")
	}
}

func TestCheck_UsesBundledTmuxOverride(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("tmux is not required on Windows")
	}
	const bundled = "/opt/ao/resources/tmux/bin/tmux"
	t.Setenv("AO_TMUX_BINARY", bundled)
	catalog := &fakeHarnessCatalog{inventory: agentsvc.Inventory{
		Installed: []agentsvc.Info{{ID: "claude-code", Label: "Claude Code"}},
	}}
	var requested string
	svc := NewWithLookPath(catalog, func(name string) (string, error) {
		if name == "git" {
			return "/usr/bin/git", nil
		}
		if name == bundled {
			requested = name
			return bundled, nil
		}
		return "", errors.New("not found")
	})

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v", err)
	}
	if requested != bundled {
		t.Fatalf("tmux lookup = %q, want bundled path %q", requested, bundled)
	}
	if tmux := requirementByID(t, report, "tmux"); !tmux.Satisfied || tmux.Detail != bundled {
		t.Fatalf("tmux requirement = %+v, want satisfied bundled path", tmux)
	}
}

func TestCheck_NoHarnessInstalled(t *testing.T) {
	catalog := &fakeHarnessCatalog{inventory: agentsvc.Inventory{Installed: nil}}
	svc := NewWithLookPath(catalog, lookPathFound(map[string]string{
		"git":  "/usr/bin/git",
		"tmux": "/usr/bin/tmux",
	}))

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true")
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
		"git":  "/usr/bin/git",
		"tmux": "/usr/bin/tmux",
	}))

	report, err := svc.Check(context.Background())
	if err != nil {
		t.Fatalf("Check() error = %v, want nil (harness errors fold into the requirement)", err)
	}
	if !report.Ready {
		t.Fatalf("Ready = false, want true")
	}
	harness := requirementByID(t, report, "harness")
	if harness.Satisfied {
		t.Fatalf("harness.Satisfied = true, want false")
	}
	if harness.Detail != "probe boom" {
		t.Fatalf("harness.Detail = %q, want %q", harness.Detail, "probe boom")
	}
}

func TestLocalRequirementsNeverAuthenticate(t *testing.T) {
	service := NewWithLookPath(&fakeHarnessCatalog{}, func(name string) (string, error) {
		if name == "gh" || name == "glab" {
			t.Fatalf("unexpected SCM lookup: %s", name)
		}
		if name == "git" {
			return "/usr/bin/git", nil
		}
		return "", errors.New("absent")
	})
	opener := &fakeGitHubAuthTerminalOpener{}
	service.SetGitHubAuthTerminalOpener(opener)
	for _, run := range []func(context.Context) (Report, error){service.CheckStartup, service.Check} {
		result, err := run(t.Context())
		if err != nil || !result.Ready || len(result.Requirements) != 3 {
			t.Fatalf("local checks failed: %+v %v", result, err)
		}
		for _, req := range result.Requirements {
			if req.Required != (req.ID == "git") {
				t.Fatalf("unexpected prerequisite: %+v", req)
			}
		}
	}
	if _, err := service.CheckGitHubAuth(t.Context()); err == nil {
		t.Fatal("legacy authentication probe succeeded")
	}
	if _, err := service.OpenGitHubAuthTerminal(t.Context()); err == nil || opener.input.Argv != nil {
		t.Fatal("opened an SCM login terminal")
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

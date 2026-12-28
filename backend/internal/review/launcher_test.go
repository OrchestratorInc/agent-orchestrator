package review

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	codexreview "github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer/codex"
	opencodev2review "github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer/opencodev2"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

type fakeReviewer struct {
	gotInv           ports.ReviewInvocation
	workingDirectory string
	env              map[string]string
	argv             []string
}

type recordingReviewChatStop struct {
	ReviewerChatController
	stopped      string
	interrupted  string
	interruptErr error
}

func (c *recordingReviewChatStop) StopReviewChat(_ context.Context, reviewID string) error {
	c.stopped = reviewID
	return nil
}

func (c *recordingReviewChatStop) InterruptReviewChat(_ context.Context, reviewID string) error {
	c.interrupted = reviewID
	return c.interruptErr
}

func TestCancelReviewerChatInterruptsWithoutStoppingItsController(t *testing.T) {
	for _, harness := range []domain.ReviewerHarness{domain.ReviewerCodex, domain.ReviewerClaudeCode} {
		t.Run(string(harness), func(t *testing.T) {
			chat := &recordingReviewChatStop{}
			launcher := NewLauncher(fakeReviewerResolver{}, &fakeRuntime{}, t.TempDir(), WithReviewerChat(chat))
			if err := launcher.Cancel(context.Background(), "review-chat:review-1", harness); err != nil {
				t.Fatalf("Cancel: %v", err)
			}
			if chat.stopped != "" || chat.interrupted != "review-1" {
				t.Fatalf("reviewer Chat cancel: stopped=%q interrupted=%q", chat.stopped, chat.interrupted)
			}
		})
	}
}

func TestCancelReviewerChatPreservesInterruptFailure(t *testing.T) {
	want := errors.New("provider interrupt failed")
	chat := &recordingReviewChatStop{interruptErr: want}
	launcher := NewLauncher(fakeReviewerResolver{}, &fakeRuntime{}, t.TempDir(), WithReviewerChat(chat))
	if err := launcher.Cancel(context.Background(), "review-chat:review-1", domain.ReviewerCodex); !errors.Is(err, want) {
		t.Fatalf("Cancel = %v, want %v", err, want)
	}
	if chat.stopped != "" {
		t.Fatal("failed cancellation must not tear down the controller")
	}
}

func (f *fakeReviewer) ReviewCommand(_ context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	f.gotInv = inv
	argv := f.argv
	if argv == nil {
		argv = []string{"greptile", "review"}
	}
	return ports.ReviewCommandSpec{Argv: argv, Env: f.env, WorkingDirectory: f.workingDirectory}, nil
}
func (f *fakeReviewer) ReviewMessage(_ context.Context, inv ports.ReviewInvocation) (string, error) {
	f.gotInv = inv
	return inv.Prompt, nil
}

func TestLauncherSpawnEnvCannotOverrideWorkerContext(t *testing.T) {
	reviewer := &fakeReviewer{env: map[string]string{
		sessionmanager.EnvSessionID: "hacked-session",
		sessionmanager.EnvProjectID: "hacked-project",
		sessionmanager.EnvDataDir:   "hacked-data",
		"AO_REVIEW_SESSION_ID":      "hacked-review",
		EnvRunFile:                  "hacked-run-file",
		"REVIEW_ONLY":               "1",
		"SHARED":                    "adapter",
	}}
	rt := &fakeRuntime{}
	dataDir := t.TempDir()
	runFile := filepath.Join(t.TempDir(), "running.json")
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, dataDir, WithRunFilePath(runFile))

	spec := launchSpec()
	spec.ProjectEnv = map[string]string{"PROJECT_TOKEN": "review-value", "SHARED": "project"}
	if _, err := l.Spawn(context.Background(), spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}

	if rt.createCfg.Env["REVIEW_ONLY"] != "1" {
		t.Fatalf("reviewer env dropped adapter value: %v", rt.createCfg.Env)
	}
	if rt.createCfg.Env["PROJECT_TOKEN"] != "review-value" || rt.createCfg.Env["SHARED"] != "adapter" {
		t.Fatalf("reviewer env did not preserve project values and adapter precedence: %#v", rt.createCfg.Env)
	}
	if _, ok := rt.createCfg.Env[sessionmanager.EnvSessionID]; ok {
		t.Fatalf("reviewer env must not set worker %s: %v", sessionmanager.EnvSessionID, rt.createCfg.Env)
	}
	if rt.createCfg.Env["AO_REVIEW_SESSION_ID"] != "review-1" {
		t.Fatalf("AO_REVIEW_SESSION_ID = %q, want review-1", rt.createCfg.Env["AO_REVIEW_SESSION_ID"])
	}
	if rt.createCfg.Env["AO_REVIEW_WORKER_SESSION_ID"] != "mer-1" {
		t.Fatalf("AO_REVIEW_WORKER_SESSION_ID = %q, want mer-1", rt.createCfg.Env["AO_REVIEW_WORKER_SESSION_ID"])
	}
	if rt.createCfg.Env["AO_REVIEW_HARNESS"] != string(domain.ReviewerClaudeCode) {
		t.Fatalf("AO_REVIEW_HARNESS = %q, want %q", rt.createCfg.Env["AO_REVIEW_HARNESS"], domain.ReviewerClaudeCode)
	}
	if rt.createCfg.Env[sessionmanager.EnvProjectID] != "mer" {
		t.Fatalf("%s = %q, want mer", sessionmanager.EnvProjectID, rt.createCfg.Env[sessionmanager.EnvProjectID])
	}
	if rt.createCfg.Env[sessionmanager.EnvDataDir] != dataDir {
		t.Fatalf("%s = %q, want %q", sessionmanager.EnvDataDir, rt.createCfg.Env[sessionmanager.EnvDataDir], dataDir)
	}
	if rt.createCfg.Env[EnvRunFile] != runFile {
		t.Fatalf("%s = %q, want %q", EnvRunFile, rt.createCfg.Env[EnvRunFile], runFile)
	}
}

func TestLauncherSpawnWithholdsKeysTheReviewerHarnessNeverReceives(t *testing.T) {
	dataDir := t.TempDir()
	// The daemon exports AO's stored keys to itself; reviewers inherit that.
	t.Setenv("ANTHROPIC_API_KEY", "ao-key")
	if err := providerkeys.Save(context.Background(), dataDir, "ANTHROPIC_API_KEY", "ao-key"); err != nil {
		t.Fatal(err)
	}
	spawn := func() map[string]string {
		t.Helper()
		rt := &fakeRuntime{}
		l := NewLauncher(fakeReviewerResolver{reviewer: &fakeReviewer{}, ok: true}, rt, dataDir)
		if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
			t.Fatalf("Spawn: %v", err)
		}
		return rt.createCfg.Env
	}
	// Saved from another harness's panel: a Claude Code reviewer must not
	// bill the API account instead of the subscription.
	if value, ok := spawn()["ANTHROPIC_API_KEY"]; !ok || value != "" {
		t.Fatalf("reviewer ANTHROPIC_API_KEY = %q (set %v), want blanked", value, ok)
	}
	if err := providerkeys.ClaimForHarness(context.Background(), dataDir, "ANTHROPIC_API_KEY", string(domain.ReviewerClaudeCode)); err != nil {
		t.Fatal(err)
	}
	if value, ok := spawn()["ANTHROPIC_API_KEY"]; ok {
		t.Fatalf("Claude Code's own key was withheld from its reviewer: %q", value)
	}
}

type fakeReviewerAccounts struct {
	accountID     string
	env           map[string]string
	gotSession    domain.SessionID
	gotHarness    domain.AgentHarness
	gotHistoryDir string
}

func (f *fakeReviewerAccounts) ReviewerLaunchEnv(_ context.Context, id domain.SessionID, h domain.AgentHarness) (map[string]string, error) {
	f.gotSession, f.gotHarness = id, h
	if f.accountID == "" {
		return nil, nil
	}
	return f.env, nil
}

func (f *fakeReviewerAccounts) ReviewerLaunchEnvForHistory(_ context.Context, id domain.SessionID, h domain.AgentHarness, historyDir string) (map[string]string, error) {
	f.gotSession, f.gotHarness, f.gotHistoryDir = id, h, historyDir
	if f.accountID == "" {
		return nil, nil
	}
	out := make(map[string]string, len(f.env))
	for k, v := range f.env {
		out[k] = v
	}
	return out, nil
}

func TestLauncherSpawnUsesHistoryAwareAccountEnvAndAutoMemoryDir(t *testing.T) {
	deviceHome := t.TempDir()
	projectPath := filepath.Join(t.TempDir(), "repo")
	historyDir := filepath.Join(t.TempDir(), "claude-history")
	isoHome := filepath.Join(historyDir, "accounts", "acct-1")
	t.Setenv("CLAUDE_CONFIG_DIR", deviceHome)
	reviewer := &fakeReviewer{}
	rt := &fakeRuntime{}
	accounts := &fakeReviewerAccounts{accountID: "acct-1", env: map[string]string{"CLAUDE_CONFIG_DIR": isoHome, "CLAUDE_SECURESTORAGE_CONFIG_DIR": "/accounts/acct-1"}}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, t.TempDir(),
		WithAccountEnv(accounts),
		WithClaudeAutoMemory(func(env map[string]string, _, _ string) {
			env["AO_CLAUDE_AUTO_MEMORY_DIR"] = filepath.Join(deviceHome, "projects", "repo", "memory")
		}),
	)

	spec := launchSpec()
	spec.Harness = domain.ReviewerClaudeCode
	spec.ProjectPath = projectPath
	spec.ClaudeHistoryDir = historyDir
	if _, err := l.Spawn(context.Background(), spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if accounts.gotHistoryDir != historyDir {
		t.Fatalf("historyDir = %q, want %q", accounts.gotHistoryDir, historyDir)
	}
	if rt.createCfg.Env["CLAUDE_CONFIG_DIR"] != isoHome {
		t.Fatalf("CLAUDE_CONFIG_DIR = %q, want %q", rt.createCfg.Env["CLAUDE_CONFIG_DIR"], isoHome)
	}
	if got := rt.createCfg.Env["AO_CLAUDE_AUTO_MEMORY_DIR"]; !strings.HasPrefix(got, filepath.Join(deviceHome, "projects")) {
		t.Fatalf("AO_CLAUDE_AUTO_MEMORY_DIR = %q, want path under %q", got, filepath.Join(deviceHome, "projects"))
	}
}

// #11139: a native review must run under the worker session's saved account,
// not the daemon's device login, and a project value must not quietly send it
// to a different login.
func TestLauncherSpawnRunsUnderTheWorkerAccount(t *testing.T) {
	reviewer := &fakeReviewer{env: map[string]string{"CLAUDE_CONFIG_DIR": "/adapter/home"}}
	rt := &fakeRuntime{}
	accounts := &fakeReviewerAccounts{accountID: "saved-1", env: map[string]string{"CLAUDE_CONFIG_DIR": "/accounts/saved-1"}}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, t.TempDir(), WithAccountEnv(accounts))

	spec := launchSpec()
	spec.ProjectEnv = map[string]string{"CLAUDE_CONFIG_DIR": "/project/home"}
	if runtime.GOOS == "windows" {
		spec.ProjectEnv = map[string]string{"claude_config_dir": "/project/home"}
	}
	if _, err := l.Spawn(context.Background(), spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}

	if accounts.gotSession != "mer-1" || accounts.gotHarness != domain.AgentHarness(domain.ReviewerClaudeCode) {
		t.Fatalf("resolved account for session=%q harness=%q, want the worker session and its reviewer harness", accounts.gotSession, accounts.gotHarness)
	}
	if _, exists := rt.createCfg.Env["claude_config_dir"]; exists {
		t.Fatal("project spelling of CLAUDE_CONFIG_DIR survived the account overlay")
	}
	if got := rt.createCfg.Env["CLAUDE_CONFIG_DIR"]; got != "/accounts/saved-1" {
		t.Fatalf("CLAUDE_CONFIG_DIR = %q, want the worker's saved account to win over the project and adapter values", got)
	}
}

// A worker on the device login (no saved account) adds no account env, so the
// reviewer keeps launching as the daemon does today.
func TestLauncherSpawnOnDeviceLoginAddsNoAccountEnv(t *testing.T) {
	reviewer := &fakeReviewer{}
	rt := &fakeRuntime{}
	accounts := &fakeReviewerAccounts{accountID: "", env: map[string]string{"CLAUDE_CONFIG_DIR": "/accounts/should-not-apply"}}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, t.TempDir(), WithAccountEnv(accounts))

	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if _, ok := rt.createCfg.Env["CLAUDE_CONFIG_DIR"]; ok {
		t.Fatalf("device-login reviewer should set no CLAUDE_CONFIG_DIR: %v", rt.createCfg.Env["CLAUDE_CONFIG_DIR"])
	}
}

func TestLauncherSpawnPinsPATHToAOExecutable(t *testing.T) {
	aoDir := t.TempDir()
	aoExe := filepath.Join(aoDir, "ao")
	reviewer := &fakeReviewer{env: map[string]string{"PATH": "/reviewer/bin"}}
	rt := &fakeRuntime{}
	l := NewLauncher(
		fakeReviewerResolver{reviewer: reviewer, ok: true},
		rt,
		t.TempDir(),
		WithExecutable(func() (string, error) { return aoExe, nil }),
	)

	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}

	parts := strings.Split(rt.createCfg.Env["PATH"], string(os.PathListSeparator))
	if len(parts) < 2 || parts[0] != aoDir || parts[1] != "/reviewer/bin" {
		t.Fatalf("reviewer PATH = %q, want AO dir before adapter PATH", rt.createCfg.Env["PATH"])
	}
	if env := rt.createCfg.Env; runtime.GOOS != "windows" && (env["AO_PATH_PIN"] != aoDir || env["ZDOTDIR"] == "" || env["BASH_ENV"] == "") {
		t.Fatalf("reviewer env = %v, want the login-shell re-pin for %s", env, aoDir)
	}
}

func TestLauncherSpawnCreatesAOShimWhenExecutableIsNotNamedAO(t *testing.T) {
	dataDir := t.TempDir()
	exe := filepath.Join(t.TempDir(), "ao-dev-daemon")
	reviewer := &fakeReviewer{env: map[string]string{"PATH": "/reviewer/bin"}}
	rt := &fakeRuntime{}
	l := NewLauncher(
		fakeReviewerResolver{reviewer: reviewer, ok: true},
		rt,
		dataDir,
		WithExecutable(func() (string, error) { return exe, nil }),
	)

	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}

	shimDir := filepath.Join(dataDir, "reviewer-runtime", "bin")
	parts := strings.Split(rt.createCfg.Env["PATH"], string(os.PathListSeparator))
	if len(parts) < 2 || parts[0] != shimDir || parts[1] != "/reviewer/bin" {
		t.Fatalf("reviewer PATH = %q, want shim dir before adapter PATH", rt.createCfg.Env["PATH"])
	}
	shimPath := filepath.Join(shimDir, "ao")
	if runtime.GOOS == "windows" {
		shimPath += ".cmd"
	}
	shim, err := os.ReadFile(shimPath)
	if err != nil {
		t.Fatalf("read AO shim: %v", err)
	}
	if !strings.Contains(string(shim), exe) {
		t.Fatalf("AO shim = %q, want executable %q", shim, exe)
	}
}

func TestLauncherSpawnWarnsWhenPATHPinAndShimFail(t *testing.T) {
	reviewer := &fakeReviewer{env: map[string]string{"PATH": "/reviewer/bin"}}
	rt := &fakeRuntime{}
	calls := 0
	l := NewLauncher(
		fakeReviewerResolver{reviewer: reviewer, ok: true},
		rt,
		t.TempDir(),
		WithExecutable(func() (string, error) {
			calls++
			if calls == 1 {
				return filepath.Join(t.TempDir(), "ao-dev-daemon"), nil
			}
			return "", errors.New("executable unavailable")
		}),
	)

	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if !rt.created {
		t.Fatal("runtime.Create was not called")
	}
	if rt.createCfg.Env["PATH"] != "/reviewer/bin" {
		t.Fatalf("PATH = %q, want original reviewer PATH", rt.createCfg.Env["PATH"])
	}
	warning := rt.createCfg.Env[EnvAOCommandWarning]
	if !strings.Contains(warning, "PATH pin failed") || !strings.Contains(warning, "Orchestrator shim fallback failed") || !strings.Contains(warning, "executable unavailable") {
		t.Fatalf("%s = %q, want combined PATH/shim warning", EnvAOCommandWarning, warning)
	}
}

func TestLauncherSpawnPrependsNodeRuntimeForNodeShimReviewer(t *testing.T) {
	emptyPath := t.TempDir()
	home := t.TempDir()
	binDir := filepath.Join(home, "reviewer", "bin")
	nodeDir := filepath.Join(home, ".nvm", "versions", "node", "v24.12.0", "bin")
	reviewerBin := filepath.Join(binDir, "codex")
	nodeBin := filepath.Join(nodeDir, "node")
	for _, path := range []string{reviewerBin, nodeBin} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		contents := "#!/bin/sh\n"
		if path == reviewerBin {
			contents = "#!/usr/bin/env node\n"
		}
		if err := os.WriteFile(path, []byte(contents), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)
	t.Setenv("PATH", emptyPath)
	t.Setenv("VOLTA_HOME", filepath.Join(home, ".volta"))
	t.Setenv("FNM_DIR", filepath.Join(home, ".fnm"))

	reviewer := &fakeReviewer{}
	reviewer.env = map[string]string{"PATH": emptyPath}
	reviewerCommand := func(_ context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
		reviewer.gotInv = inv
		return ports.ReviewCommandSpec{Argv: []string{reviewerBin, "--review"}, Env: reviewer.env}, nil
	}
	reviewerWithCommand := reviewerCommandFunc{reviewer: reviewer, reviewCommand: reviewerCommand}
	rt := &fakeRuntime{}
	dataDir := t.TempDir()
	exe := filepath.Join(t.TempDir(), "ao")
	l := NewLauncher(
		fakeReviewerResolver{reviewer: reviewerWithCommand, ok: true},
		rt,
		dataDir,
		WithExecutable(func() (string, error) { return exe, nil }),
	)

	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	// The daemon-dir pin stays at the head: the reviewer binary is invoked by
	// absolute path, and `env node` skips the daemon dir (which holds `ao`, not
	// `node`) to reach the node dir behind it.
	parts := strings.Split(rt.createCfg.Env["PATH"], string(os.PathListSeparator))
	if len(parts) < 3 || parts[0] != filepath.Dir(exe) || parts[1] != binDir || parts[2] != nodeDir {
		t.Fatalf("runtime PATH = %q, want daemon dir, reviewer bin, then node dir", rt.createCfg.Env["PATH"])
	}
}

// A foreign `ao` beside the reviewer binary must not win a bare `ao` typed into
// a reviewer pane: the launch-binary prepend puts that directory in front of
// the pin, and the pin has to be moved back. Same failure as #3562, one context
// over.
func TestLauncherSpawnKeepsDaemonAOAheadOfLaunchBinaryDir(t *testing.T) {
	home := t.TempDir()
	binDir := filepath.Join(home, "reviewer", "bin")
	reviewerBin := filepath.Join(binDir, "codex")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{reviewerBin, filepath.Join(binDir, "ao")} {
		if err := os.WriteFile(name, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// binDir is deliberately NOT on the inherited PATH, which is what makes the
	// launch-binary prepend happen at all (a GUI-launched app does not see the
	// npm global bin the agent CLI and the legacy `ao` share).
	basePath := t.TempDir()
	t.Setenv("PATH", basePath)

	reviewer := &fakeReviewer{env: map[string]string{"PATH": basePath}}
	reviewerCommand := func(_ context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
		reviewer.gotInv = inv
		return ports.ReviewCommandSpec{Argv: []string{reviewerBin, "--review"}, Env: reviewer.env}, nil
	}
	rt := &fakeRuntime{}
	exe := filepath.Join(t.TempDir(), "ao")
	l := NewLauncher(
		fakeReviewerResolver{reviewer: reviewerCommandFunc{reviewer: reviewer, reviewCommand: reviewerCommand}, ok: true},
		rt,
		t.TempDir(),
		WithExecutable(func() (string, error) { return exe, nil }),
	)

	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	parts := strings.Split(rt.createCfg.Env["PATH"], string(os.PathListSeparator))
	if len(parts) == 0 || parts[0] != filepath.Dir(exe) {
		t.Fatalf("reviewer PATH = %q, want the daemon dir %q first", rt.createCfg.Env["PATH"], filepath.Dir(exe))
	}
}

type reviewerCommandFunc struct {
	reviewer      *fakeReviewer
	reviewCommand func(context.Context, ports.ReviewInvocation) (ports.ReviewCommandSpec, error)
}

func (f reviewerCommandFunc) ReviewCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	return f.reviewCommand(ctx, inv)
}

func (f reviewerCommandFunc) ReviewMessage(ctx context.Context, inv ports.ReviewInvocation) (string, error) {
	return f.reviewer.ReviewMessage(ctx, inv)
}

type fakePreLaunchReviewer struct {
	fakeReviewer
	prelaunched bool
	gotPre      ports.ReviewInvocation
}

func (f *fakePreLaunchReviewer) PreLaunch(_ context.Context, inv ports.ReviewInvocation) error {
	f.prelaunched = true
	f.gotPre = inv
	return nil
}

type fakeCancellableReviewer struct {
	fakeReviewer
	cancelled  bool
	cancelErr  error
	mode       ports.ReviewCancelMode
	interrupts int
	message    string
	input      string
	inputs     []string
}

type fakeRestoringReviewer struct {
	fakeReviewer
	restored    bool
	gotRestore  ports.ReviewInvocation
	restoreSpec ports.ReviewCommandSpec
	restoreOK   bool
	restoreErr  error
}

func (f *fakeRestoringReviewer) ReviewRestoreCommand(_ context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, bool, error) {
	f.restored = true
	f.gotRestore = inv
	if f.restoreErr != nil {
		return ports.ReviewCommandSpec{}, false, f.restoreErr
	}
	if !f.restoreOK {
		return ports.ReviewCommandSpec{}, false, nil
	}
	if len(f.restoreSpec.Argv) > 0 || f.restoreSpec.InitialMessage != "" || f.restoreSpec.AgentSessionID != "" || f.restoreSpec.NativeResumed {
		return f.restoreSpec, true, nil
	}
	return ports.ReviewCommandSpec{
		Argv:          []string{"agent", "resume", inv.AgentSessionID},
		NativeResumed: true,
	}, true, nil
}

func (f *fakeCancellableReviewer) ReviewCancel(context.Context) (ports.ReviewCancelSpec, error) {
	f.cancelled = true
	if f.cancelErr != nil {
		return ports.ReviewCancelSpec{}, f.cancelErr
	}
	mode := f.mode
	if mode == "" {
		mode = ports.ReviewCancelInterrupt
	}
	return ports.ReviewCancelSpec{Mode: mode, Interrupts: f.interrupts, Message: f.message, Input: f.input, Inputs: f.inputs}, nil
}

type fakeReviewerForPreflight struct {
	CommandErr error
	Argv       []string
	Preflight  func(context.Context, string) error
}

type fakeReviewerWithLaunchSpec struct {
	spec  ports.ReviewCommandSpec
	hints ports.PromptReadinessHints
}

func (f *fakeReviewerWithLaunchSpec) ReviewCommand(context.Context, ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	return f.spec, nil
}
func (f *fakeReviewerWithLaunchSpec) ReviewMessage(_ context.Context, inv ports.ReviewInvocation) (string, error) {
	return inv.Prompt, nil
}
func (f *fakeReviewerWithLaunchSpec) ReviewPromptReadinessHints(context.Context) (ports.PromptReadinessHints, error) {
	return f.hints, nil
}

func (f *fakeReviewerForPreflight) ReviewCommand(_ context.Context, _ ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	if f.CommandErr != nil {
		return ports.ReviewCommandSpec{}, f.CommandErr
	}
	return ports.ReviewCommandSpec{Argv: f.Argv}, nil
}

func (f *fakeReviewerForPreflight) ReviewMessage(_ context.Context, _ ports.ReviewInvocation) (string, error) {
	return "", nil
}

func (f *fakeReviewerForPreflight) ReviewPreflight(ctx context.Context, workspacePath string) error {
	if f.Preflight == nil {
		return nil
	}
	return f.Preflight(ctx, workspacePath)
}

type fakeReviewerResolver struct {
	reviewer ports.Reviewer
	ok       bool
}

func (f fakeReviewerResolver) Reviewer(domain.ReviewerHarness) (ports.Reviewer, bool) {
	return f.reviewer, f.ok
}

type fakeAgentAuthResolver struct {
	status ports.AgentAuthStatus
	ok     bool
	err    error
}

func (f fakeAgentAuthResolver) AuthStatus(context.Context, domain.ReviewerHarness) (ports.AgentAuthStatus, bool, error) {
	return f.status, f.ok, f.err
}

type fakeRuntime struct {
	createCfg         ports.RuntimeConfig
	createErr         error
	createHandleID    string
	sentMsg           string
	sentMsgs          []string
	sentInput         string
	sentInputs        []string
	sentTo            string
	alive             bool
	unsupervisedAlive bool
	supervisedRecord  bool
	interrupt         string
	interrupts        int
	destroyed         string
	destroyBefore     bool
	cleanupErr        error
	created           bool
	output            string
	outputReads       int
	exactRef          ports.SupervisedProcessRef
}

func (f *fakeRuntime) Create(_ context.Context, cfg ports.RuntimeConfig) (ports.RuntimeHandle, error) {
	f.createCfg = cfg
	f.created = true
	if f.createErr != nil {
		return ports.RuntimeHandle{}, f.createErr
	}
	if f.createHandleID != "" {
		return ports.RuntimeHandle{ID: f.createHandleID}, nil
	}
	return ports.RuntimeHandle{ID: string(cfg.SessionID)}, nil
}

func TestLauncherRedactsProjectEnvFromRuntimeError(t *testing.T) {
	rt := &fakeRuntime{createErr: errors.New("failed with project-secret")}
	l := newTestLauncher(t, &fakeReviewer{}, rt)
	spec := launchSpec()
	spec.ProjectEnv = map[string]string{"PROJECT_TOKEN": "project-secret"}
	_, err := l.Spawn(context.Background(), spec)
	if err == nil || strings.Contains(err.Error(), "project-secret") {
		t.Fatalf("reviewer exposed project env value: %v", err)
	}
}
func (f *fakeRuntime) Destroy(_ context.Context, handle ports.RuntimeHandle) error {
	if f.created && f.cleanupErr != nil {
		err := f.cleanupErr
		f.cleanupErr = nil
		return err
	}
	f.destroyed = handle.ID
	if !f.created {
		f.destroyBefore = true
	}
	return nil
}
func (f *fakeRuntime) IsAlive(_ context.Context, _ ports.RuntimeHandle) (bool, error) {
	return f.alive, nil
}
func (f *fakeRuntime) IsChildAlive(_ context.Context, _ ports.RuntimeHandle) (bool, error) {
	return f.alive, nil
}
func (f *fakeRuntime) IsUnsupervisedReviewerAlive(_ context.Context, _ ports.RuntimeHandle) (bool, error) {
	return f.unsupervisedAlive, nil
}
func (f *fakeRuntime) IsExactSupervisedProcessAlive(_ context.Context, _ ports.RuntimeHandle, ref ports.SupervisedProcessRef) (bool, error) {
	f.exactRef = ref
	return f.alive, nil
}
func (f *fakeRuntime) HasSupervisedProcessRecord(_ context.Context, _ ports.RuntimeHandle) (bool, error) {
	return f.supervisedRecord, nil
}
func (f *fakeRuntime) GetOutput(_ context.Context, _ ports.RuntimeHandle, _ int) (string, error) {
	f.outputReads++
	return f.output, nil
}
func (f *fakeRuntime) Interrupt(_ context.Context, handle ports.RuntimeHandle) error {
	f.interrupt = handle.ID
	f.interrupts++
	return nil
}
func (f *fakeRuntime) SendInput(_ context.Context, handle ports.RuntimeHandle, input string) error {
	f.sentTo = handle.ID
	f.sentInput = input
	f.sentInputs = append(f.sentInputs, input)
	return nil
}
func (f *fakeRuntime) SendMessage(_ context.Context, handle ports.RuntimeHandle, msg string) error {
	f.sentTo = handle.ID
	f.sentMsg = msg
	f.sentMsgs = append(f.sentMsgs, msg)
	return nil
}

func launchSpec() LaunchSpec {
	return LaunchSpec{
		RunID: "run-1", BatchID: "batch-1", ReviewSessionID: "review-1", WorkerID: "mer-1", ProjectID: "mer", Harness: domain.ReviewerClaudeCode,
		WorkspacePath: "/ws/mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
	}
}

func newTestLauncher(t *testing.T, reviewer ports.Reviewer, rt reviewerRuntime) Launcher {
	t.Helper()
	return NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, t.TempDir())
}

func TestLauncherSpawnReturnsStableHandle(t *testing.T) {
	reviewer := &fakeReviewer{}
	rt := &fakeRuntime{}
	dataDir := t.TempDir()
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, dataDir)

	launch, err := l.Spawn(context.Background(), launchSpec())
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if launch.HandleID != "review-mer-1" {
		t.Fatalf("handle = %q, want review-mer-1", launch.HandleID)
	}
	if rt.createCfg.WorkspacePath != "/ws/mer-1" || len(rt.createCfg.Argv) == 0 || rt.createCfg.Argv[0] != "greptile" {
		t.Fatalf("create cfg = %+v", rt.createCfg)
	}
	if _, ok := rt.createCfg.Env[sessionmanager.EnvSessionID]; ok {
		t.Fatalf("reviewer env must not set worker %s: %v", sessionmanager.EnvSessionID, rt.createCfg.Env)
	}
	if rt.createCfg.Env["AO_REVIEW_SESSION_ID"] != "review-1" {
		t.Fatalf("reviewer AO_REVIEW_SESSION_ID = %q, want review-1", rt.createCfg.Env["AO_REVIEW_SESSION_ID"])
	}
	if rt.createCfg.Env["AO_REVIEW_WORKER_SESSION_ID"] != "mer-1" {
		t.Fatalf("reviewer AO_REVIEW_WORKER_SESSION_ID = %q, want mer-1", rt.createCfg.Env["AO_REVIEW_WORKER_SESSION_ID"])
	}
	if rt.createCfg.Env[sessionmanager.EnvProjectID] != "mer" {
		t.Fatalf("reviewer %s = %q, want mer", sessionmanager.EnvProjectID, rt.createCfg.Env[sessionmanager.EnvProjectID])
	}
	if rt.createCfg.Env[sessionmanager.EnvDataDir] != dataDir {
		t.Fatalf("reviewer %s = %q, want %q", sessionmanager.EnvDataDir, rt.createCfg.Env[sessionmanager.EnvDataDir], dataDir)
	}
	if reviewer.gotInv.RunID != "run-1" || reviewer.gotInv.TargetSHA != "sha1" || reviewer.gotInv.ReviewerID != "review-mer-1" || reviewer.gotInv.DataDir != dataDir {
		t.Fatalf("invocation = %+v", reviewer.gotInv)
	}
	if !strings.HasPrefix(reviewer.gotInv.Prompt, reviewerTaskMessagePrefix) || reviewer.gotInv.SystemPrompt != "" || reviewer.gotInv.SystemPromptFile == "" || reviewer.gotInv.TaskPromptFile == "" {
		t.Fatalf("hidden prompt invocation = %+v", reviewer.gotInv)
	}
	promptRoot := filepath.Join(dataDir, "prompts", "mer-1", "reviewer")
	taskPath := filepath.Join(promptRoot, "requests", "batch-1", "run-1", "task.md")
	if reviewer.gotInv.TaskPromptFile != taskPath || reviewer.gotInv.TaskPromptRoot != promptRoot {
		t.Fatalf("task prompt file = %q", reviewer.gotInv.TaskPromptFile)
	}
	task, err := os.ReadFile(taskPath)
	if err != nil {
		t.Fatalf("read task prompt: %v", err)
	}
	if !strings.Contains(string(task), "https://github.com/o/r/pull/1") || strings.Contains(reviewer.gotInv.Prompt, "https://github.com/o/r/pull/1") {
		t.Fatalf("task file = %q, visible prompt = %q", task, reviewer.gotInv.Prompt)
	}
	system, err := os.ReadFile(reviewer.gotInv.SystemPromptFile)
	if err != nil {
		t.Fatalf("read system prompt: %v", err)
	}
	if !strings.Contains(string(system), "Code reviewer role") || !strings.Contains(string(system), "exact file path in that request") || strings.Contains(string(system), filepath.ToSlash(taskPath)) {
		t.Fatalf("system prompt = %q", system)
	}
}

func TestLauncherDottedWorkerHandleSurvivesSpawnAndRestore(t *testing.T) {
	spec := launchSpec()
	spec.WorkerID = "memron.ai-2"
	spec.ProjectID = "memron.ai"
	for _, restoring := range []bool{false, true} {
		rt := &fakeRuntime{}
		l := newTestLauncher(t, &fakeReviewer{}, rt)
		var (
			launch LaunchResult
			err    error
		)
		if restoring {
			launch, err = l.RestoreTerminal(context.Background(), spec)
		} else {
			launch, err = l.Spawn(context.Background(), spec)
		}
		if err != nil {
			t.Fatalf("restoring=%v: %v", restoring, err)
		}
		const want = "review-memron.ai-2"
		if launch.HandleID != want || string(rt.createCfg.SessionID) != want || rt.destroyed != want {
			t.Fatalf("restoring=%v: handle=%q created=%q destroyed=%q, want %q", restoring, launch.HandleID, rt.createCfg.SessionID, rt.destroyed, want)
		}
	}
}

func TestLauncherUsesReviewerNeutralWorkingDirectory(t *testing.T) {
	reviewer := &fakeReviewer{workingDirectory: "/ao/reviewer-runtime/review-mer-1/workspace"}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatal(err)
	}
	if rt.createCfg.WorkspacePath != reviewer.workingDirectory {
		t.Fatalf("runtime working directory = %q, want %q", rt.createCfg.WorkspacePath, reviewer.workingDirectory)
	}
}

// Spawn must replace any stale pane on the stable per-worker handle before
// creating the new one — otherwise a reviewer-harness switch either collides
// with the old pane's session name or leaves it serving under the old
// harness's sandbox/permissions/env (which are applied only at Create).
func TestLauncherSpawnReplacesStalePane(t *testing.T) {
	for _, tc := range []struct{ name, previousHandle, destroyed string }{
		{"stable fallback", "", "review-mer-1"},
		{"native pane", "ptyhost-v1:review-mer-1", "ptyhost-v1:review-mer-1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rt := &fakeRuntime{}
			l := newTestLauncher(t, &fakeReviewer{}, rt)
			spec := launchSpec()
			spec.ReplaceTerminalHandleID = tc.previousHandle
			if _, err := l.Spawn(t.Context(), spec); err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			if rt.destroyed != tc.destroyed || !rt.destroyBefore || rt.createCfg.SessionID != "review-mer-1" {
				t.Fatalf("destroyed %q before create: %v; created %q; want destroy %q before creating review-mer-1", rt.destroyed, rt.destroyBefore, rt.createCfg.SessionID, tc.destroyed)
			}
		})
	}
}

func TestLauncherRestoreTerminalStartsIdlePane(t *testing.T) {
	reviewer := &fakeReviewer{}
	rt := &fakeRuntime{}
	dataDir := t.TempDir()
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, dataDir)
	spec := launchSpec()
	spec.PreviousRuns = []domain.ReviewRun{{
		ID:             "run-1",
		PRURL:          "https://github.com/o/r/pull/1",
		TargetSHA:      "sha1",
		Status:         domain.ReviewRunCompleted,
		Verdict:        domain.VerdictChangesRequested,
		Body:           "Fix the restore path.",
		GithubReviewID: "484",
	}}

	launch, err := l.RestoreTerminal(context.Background(), spec)
	if err != nil {
		t.Fatalf("RestoreTerminal: %v", err)
	}
	if launch.HandleID != "review-mer-1" || rt.createCfg.SessionID != "review-mer-1" {
		t.Fatalf("handle=%q runtime session=%q, want review-mer-1", launch.HandleID, rt.createCfg.SessionID)
	}
	if rt.destroyed != "review-mer-1" || !rt.destroyBefore {
		t.Fatalf("stale pane replacement destroyed=%q before=%v", rt.destroyed, rt.destroyBefore)
	}
	for _, want := range []string{
		"Previous review runs",
		"https://github.com/o/r/pull/1",
		"verdict: changes_requested",
		"GitHub review: 484",
		"Fix the restore path.",
		"Wait for Orchestrator to send the next review task",
	} {
		if !strings.Contains(reviewer.gotInv.Prompt, want) {
			t.Fatalf("restore prompt missing %q: %q", want, reviewer.gotInv.Prompt)
		}
	}
	if reviewer.gotInv.RunID != "" || reviewer.gotInv.PRURL != "" || reviewer.gotInv.TargetSHA != "" {
		t.Fatalf("restore invocation should not start review work: %+v", reviewer.gotInv)
	}
	if reviewer.gotInv.DataDir != dataDir {
		t.Fatalf("restore invocation data dir = %q, want %q", reviewer.gotInv.DataDir, dataDir)
	}
}

func TestLauncherRestoreTerminalUsesReviewerRestoreCommandWhenAvailable(t *testing.T) {
	aoDir := t.TempDir()
	aoExe := filepath.Join(aoDir, "ao")
	reviewer := &fakeRestoringReviewer{
		restoreOK: true,
		restoreSpec: ports.ReviewCommandSpec{
			Argv:           []string{"agent", "resume", "native-reviewer-1"},
			Env:            map[string]string{"PATH": "/restore/bin"},
			NativeResumed:  true,
			InitialMessage: "restored task",
		},
	}
	rt := &fakeRuntime{}
	dataDir := t.TempDir()
	runFile := filepath.Join(t.TempDir(), "running.json")
	l := NewLauncher(
		fakeReviewerResolver{reviewer: reviewer, ok: true},
		rt,
		dataDir,
		WithRunFilePath(runFile),
		WithExecutable(func() (string, error) { return aoExe, nil }),
	)
	spec := launchSpec()
	spec.AgentSessionID = "native-reviewer-1"

	launch, err := l.RestoreTerminal(context.Background(), spec)
	if err != nil {
		t.Fatalf("RestoreTerminal: %v", err)
	}
	if launch.HandleID != "review-mer-1" {
		t.Fatalf("handle = %q, want review-mer-1", launch.HandleID)
	}
	if !launch.NativeResumed {
		t.Fatal("native reviewer restore was not reported")
	}
	if !reviewer.restored {
		t.Fatal("restore command was not used")
	}
	if reviewer.gotRestore.AgentSessionID != "native-reviewer-1" {
		t.Fatalf("restore invocation agent session id = %q", reviewer.gotRestore.AgentSessionID)
	}
	if reviewer.gotRestore.DataDir != dataDir {
		t.Fatalf("restore invocation data dir = %q, want %q", reviewer.gotRestore.DataDir, dataDir)
	}
	if strings.Join(rt.createCfg.Argv, " ") != "agent resume native-reviewer-1" {
		t.Fatalf("runtime argv = %#v", rt.createCfg.Argv)
	}
	parts := strings.Split(rt.createCfg.Env["PATH"], string(os.PathListSeparator))
	if len(parts) < 2 || parts[0] != aoDir || parts[1] != "/restore/bin" {
		t.Fatalf("restore PATH = %q, want AO dir before restore command PATH", rt.createCfg.Env["PATH"])
	}
	if rt.createCfg.Env[EnvRunFile] != runFile {
		t.Fatalf("restore %s = %q, want %q", EnvRunFile, rt.createCfg.Env[EnvRunFile], runFile)
	}
	if rt.sentMsg != "restored task" {
		t.Fatalf("initial message = %q, want restored task", rt.sentMsg)
	}
}

func TestLauncherRestoreTerminalFallsBackToFreshCommand(t *testing.T) {
	reviewer := &fakeRestoringReviewer{}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	launch, err := l.RestoreTerminal(context.Background(), launchSpec())
	if err != nil {
		t.Fatalf("RestoreTerminal: %v", err)
	}
	if !reviewer.restored {
		t.Fatal("expected restore command to be requested")
	}
	if got := rt.createCfg.Argv; len(got) != 2 || got[0] != "greptile" || got[1] != "review" {
		t.Fatalf("fallback argv = %#v", got)
	}
	if launch.NativeResumed {
		t.Fatal("fresh-command fallback reported a native resume")
	}
}

func TestLauncherSpawnResumesRecordedNativeConversationWithNewTask(t *testing.T) {
	reviewer := &fakeRestoringReviewer{
		restoreOK: true,
		restoreSpec: ports.ReviewCommandSpec{
			Argv:           []string{"agent", "resume", "native-reviewer-1", "--", "new task"},
			AgentSessionID: "native-reviewer-1",
			NativeResumed:  true,
		},
	}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)
	spec := launchSpec()
	spec.AgentSessionID = "native-reviewer-1"

	launch, err := l.Spawn(context.Background(), spec)
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if !reviewer.restored || !launch.NativeResumed {
		t.Fatalf("recorded conversation was not resumed: reviewer=%+v launch=%+v", reviewer, launch)
	}
	if reviewer.gotRestore.RunID != spec.RunID || !strings.HasPrefix(reviewer.gotRestore.Prompt, reviewerTaskMessagePrefix) {
		t.Fatalf("restore invocation lost new review task: %+v", reviewer.gotRestore)
	}
	if got := strings.Join(rt.createCfg.Argv, " "); got != "agent resume native-reviewer-1 -- new task" {
		t.Fatalf("runtime argv = %q", got)
	}
}

func TestLauncherSpawnWithoutNativeConversationUsesFreshCommand(t *testing.T) {
	reviewer := &fakeRestoringReviewer{restoreOK: true}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	launch, err := l.Spawn(context.Background(), launchSpec())
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if reviewer.restored {
		t.Fatal("first launch attempted a native restore")
	}
	if launch.NativeResumed {
		t.Fatal("first launch reported a native resume")
	}
	if got := rt.createCfg.Argv; len(got) != 2 || got[0] != "greptile" || got[1] != "review" {
		t.Fatalf("fresh argv = %#v", got)
	}
}

func TestLauncherSpawnPropagatesRestoreErrorWithoutFreshFallback(t *testing.T) {
	reviewer := &fakeRestoringReviewer{restoreErr: errors.New("Session ID is already in use")}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)
	spec := launchSpec()
	spec.AgentSessionID = "native-reviewer-1"

	_, err := l.Spawn(context.Background(), spec)
	if err == nil || !strings.Contains(err.Error(), "already in use") {
		t.Fatalf("Spawn error = %v, want live-duplicate error", err)
	}
	if rt.created {
		t.Fatal("restore error was masked by a fresh reviewer launch")
	}
}

func TestLauncherSpawnRunsReviewerPreLaunch(t *testing.T) {
	reviewer := &fakePreLaunchReviewer{}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if !reviewer.prelaunched {
		t.Fatal("expected reviewer pre-launch to run")
	}
	if reviewer.gotPre.ReviewerID != "review-mer-1" || reviewer.gotPre.WorkspacePath != "/ws/mer-1" || reviewer.gotPre.DataDir == "" {
		t.Fatalf("prelaunch invocation = %+v", reviewer.gotPre)
	}
	if rt.createCfg.WorkspacePath == "" {
		t.Fatal("runtime should still be created after pre-launch")
	}
}

func TestLauncherNotifySendsMessageToHandle(t *testing.T) {
	reviewer := &fakeReviewer{}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	if err := l.Notify(context.Background(), "review-mer-1", launchSpec()); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	if rt.sentTo != "review-mer-1" || !strings.HasPrefix(rt.sentMsg, reviewerTaskMessagePrefix) {
		t.Fatalf("sent to %q msg %q", rt.sentTo, rt.sentMsg)
	}
	if strings.Contains(reviewer.gotInv.Prompt, reviewer.gotInv.PRURL) || reviewer.gotInv.SystemPromptFile == "" || reviewer.gotInv.TaskPromptFile == "" {
		t.Fatalf("visible invocation = %+v", reviewer.gotInv)
	}
}

func TestLauncherNotifyHonorsCancelledContextBeforePromptWrites(t *testing.T) {
	dataDir := t.TempDir()
	l := NewLauncher(fakeReviewerResolver{reviewer: &fakeReviewer{}, ok: true}, &fakeRuntime{}, dataDir)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	err := l.Notify(ctx, "review-mer-1", launchSpec())
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Notify error = %v, want context cancellation", err)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "prompts")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("prompt directory created after cancellation: %v", statErr)
	}
}

func TestLauncherNotifyKeepsEarlierTaskReferenceImmutable(t *testing.T) {
	reviewer := &fakeReviewer{}
	rt := &fakeRuntime{}
	dataDir := t.TempDir()
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, dataDir)

	first := launchSpec()
	if err := l.Notify(context.Background(), "review-mer-1", first); err != nil {
		t.Fatalf("first Notify: %v", err)
	}
	second := launchSpec()
	second.BatchID = "batch-2"
	second.RunID = "run-2"
	second.PRURL = "https://github.com/o/r/pull/2"
	second.TargetSHA = "sha2"
	if err := l.Notify(context.Background(), "review-mer-1", second); err != nil {
		t.Fatalf("second Notify: %v", err)
	}

	promptRoot := filepath.Join(dataDir, "prompts", "mer-1", "reviewer")
	firstPath := filepath.Join(promptRoot, "requests", "batch-1", "run-1", "task.md")
	secondPath := filepath.Join(promptRoot, "requests", "batch-2", "run-2", "task.md")
	if len(rt.sentMsgs) != 2 || !strings.Contains(rt.sentMsgs[0], filepath.ToSlash(firstPath)) || !strings.Contains(rt.sentMsgs[1], filepath.ToSlash(secondPath)) {
		t.Fatalf("review messages = %#v", rt.sentMsgs)
	}
	firstTask, err := os.ReadFile(firstPath)
	if err != nil {
		t.Fatalf("read first task: %v", err)
	}
	secondTask, err := os.ReadFile(secondPath)
	if err != nil {
		t.Fatalf("read second task: %v", err)
	}
	if !strings.Contains(string(firstTask), first.PRURL) || strings.Contains(string(firstTask), second.PRURL) {
		t.Fatalf("first task changed after second notification: %q", firstTask)
	}
	if !strings.Contains(string(secondTask), second.PRURL) || strings.Contains(string(secondTask), first.PRURL) {
		t.Fatalf("second task = %q", secondTask)
	}
}

func TestLauncherAlive(t *testing.T) {
	rt := &fakeRuntime{alive: true, supervisedRecord: true, unsupervisedAlive: true}
	l := NewLauncher(fakeReviewerResolver{ok: true}, rt, t.TempDir())
	if ok, _ := l.Alive(context.Background(), "review-mer-1", ""); !ok {
		t.Fatal("want live legacy reviewer")
	}
	rt.unsupervisedAlive = false
	if ok, err := l.Alive(context.Background(), "review-mer-1", ""); ok || err != nil {
		t.Fatalf("legacy reviewer on retained shell = (%t, %v); want exited", ok, err)
	}
	if ok, _ := l.Alive(context.Background(), "review-mer-1", "launch-1"); !ok {
		t.Fatal("want supervised reviewer alive")
	}
	if rt.exactRef.SessionID != "review-mer-1" || rt.exactRef.LaunchID != "launch-1" {
		t.Fatalf("exact process ref = %+v", rt.exactRef)
	}
	if ok, _ := l.Alive(context.Background(), "", ""); ok {
		t.Fatal("empty handle should not be alive")
	}
}

func TestLauncherAliveFallsBackForLegacyReviewerLaunch(t *testing.T) {
	rt := &fakeRuntime{alive: true, unsupervisedAlive: true}
	l := NewLauncher(fakeReviewerResolver{ok: true}, rt, t.TempDir())
	if alive, err := l.Alive(context.Background(), "review-mer-1", "launch-1"); err != nil || !alive {
		t.Fatalf("Alive() = (%v, %v), want legacy child alive", alive, err)
	}
	if rt.exactRef.LaunchID != "" {
		t.Fatalf("exact supervised probe used for legacy launch: %+v", rt.exactRef)
	}
}

func TestLauncherAliveDoesNotTreatReviewerExitSinkAsAlive(t *testing.T) {
	rt := &fakeRuntime{alive: true, supervisedRecord: false, unsupervisedAlive: false}
	l := NewLauncher(fakeReviewerResolver{ok: true}, rt, t.TempDir())
	if alive, err := l.Alive(context.Background(), "review-mer-1", "launch-1"); err != nil || alive {
		t.Fatalf("Alive() = (%v, %v), want exited reviewer", alive, err)
	}
}

func TestLauncherSupervisesReviewerLaunch(t *testing.T) {
	rt := &fakeRuntime{}
	l := NewLauncher(
		fakeReviewerResolver{reviewer: &fakeReviewer{}, ok: true},
		rt,
		t.TempDir(),
		WithExecutable(func() (string, error) { return "/usr/local/bin/ao", nil }),
	)
	spec := launchSpec()
	spec.LaunchID = "launch-1"
	if _, err := l.Spawn(context.Background(), spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	want := "/usr/local/bin/ao agent-process supervise --session review-mer-1 --activity-review review-1 --launch launch-1 -- greptile review"
	if got := strings.Join(rt.createCfg.Argv, " "); got != want {
		t.Fatalf("runtime argv = %q, want %q", got, want)
	}
	if rt.createCfg.Env[sessionmanager.EnvRuntimeLaunchID] != "launch-1" {
		t.Fatalf("supervisor env = %#v", rt.createCfg.Env)
	}
}

// Windows applies an env prefix only when it leads the runtime argv, so the
// supervisor must not sit in front of it.
func TestLauncherSupervisorKeepsReviewerEnvPrefixInFront(t *testing.T) {
	rt := &fakeRuntime{}
	l := NewLauncher(
		fakeReviewerResolver{reviewer: &fakeReviewer{argv: []string{"env", "OPENCODE_CONFIG_CONTENT={}", "opencode", "--standalone"}}, ok: true},
		rt,
		t.TempDir(),
		WithExecutable(func() (string, error) { return "/usr/local/bin/ao", nil }),
	)
	spec := launchSpec()
	spec.LaunchID = "launch-1"
	if _, err := l.Spawn(context.Background(), spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	want := "env OPENCODE_CONFIG_CONTENT={} /usr/local/bin/ao agent-process supervise --session review-mer-1 --activity-review review-1 --launch launch-1 -- opencode --standalone"
	if got := strings.Join(rt.createCfg.Argv, " "); got != want {
		t.Fatalf("runtime argv = %q, want %q", got, want)
	}
}

func TestLauncherCancelUsesReviewerCancelMode(t *testing.T) {
	reviewer := &fakeCancellableReviewer{interrupts: 2}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	if err := l.Cancel(context.Background(), "review-mer-1", domain.ReviewerClaudeCode); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if !reviewer.cancelled {
		t.Fatal("expected reviewer cancel hook to run")
	}
	if rt.interrupt != "review-mer-1" {
		t.Fatalf("interrupt handle = %q, want review-mer-1", rt.interrupt)
	}
	if rt.interrupts != 2 {
		t.Fatalf("interrupt count = %d, want 2", rt.interrupts)
	}
}

func TestLauncherCancelSendsEscapeForPi(t *testing.T) {
	reviewer := &fakeCancellableReviewer{mode: ports.ReviewCancelInput, input: "\x1b"}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	if err := l.Cancel(context.Background(), "review-mer-1", domain.ReviewerPi); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if rt.sentTo != "review-mer-1" || rt.sentInput != "\x1b" {
		t.Fatalf("native input = %q to %q, want Escape to review-mer-1", rt.sentInput, rt.sentTo)
	}
	if rt.interrupts != 0 {
		t.Fatalf("Pi cancel sent %d Ctrl-C interrupts", rt.interrupts)
	}
}

func TestLauncherCancelSendsEscapeForKiro(t *testing.T) {
	reviewer := &fakeCancellableReviewer{mode: ports.ReviewCancelInput, input: "\x1b"}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)
	if err := l.Cancel(context.Background(), "review-mer-1", domain.ReviewerKiro); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if rt.sentTo != "review-mer-1" || rt.sentInput != "\x1b" || rt.interrupts != 0 {
		t.Fatalf("native input = %q to %q, interrupts=%d", rt.sentInput, rt.sentTo, rt.interrupts)
	}
}

func TestLauncherSpawnUsesReviewerWorkingDirectoryAndInitialMessage(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{spec: ports.ReviewCommandSpec{
		Argv: []string{"kiro-cli", "chat"}, WorkingDirectory: "/ao/reviewer", InitialMessage: "task ref",
	}}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)
	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rt.createCfg.WorkspacePath != "/ao/reviewer" || rt.sentMsg != "task ref" {
		t.Fatalf("create = %+v, sent = %q", rt.createCfg, rt.sentMsg)
	}
}

func TestLauncherSpawnCanDeferReviewerInitialMessage(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{spec: ports.ReviewCommandSpec{
		Argv: []string{"kiro-cli", "chat"}, InitialMessage: "task ref",
	}}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)
	spec := launchSpec()
	spec.DeferInitialMessage = true
	if _, err := l.Spawn(context.Background(), spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rt.sentMsg != "" {
		t.Fatalf("deferred launch sent %q, want no initial message", rt.sentMsg)
	}
}

func TestLauncherWaitsForReviewerPromptMarkerBeforeInitialMessage(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Second, Lines: 20,
		},
	}
	rt := &fakeRuntime{output: "banner\nREADY>"}
	l := newTestLauncher(t, reviewer, rt)
	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rt.outputReads == 0 || rt.sentMsg != "task ref" {
		t.Fatalf("output reads = %d, sent = %q", rt.outputReads, rt.sentMsg)
	}
}

type fakeStyledRuntime struct {
	*fakeRuntime
	styled      string
	styledErr   error
	styledReads int
}

func (f *fakeStyledRuntime) GetStyledOutput(_ context.Context, _ ports.RuntimeHandle, _ int) (string, error) {
	f.styledReads++
	return f.styled, f.styledErr
}

func TestLauncherReadsRenderedScreenForReviewerPromptMarker(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"Ao-Review-"}, PollInterval: time.Millisecond, Timeout: time.Second, Lines: 20,
			RenderedScreen: true,
		},
	}
	// The marker is styled per cell on the rendered screen and absent from
	// the raw completed-line output.
	rt := &fakeStyledRuntime{fakeRuntime: &fakeRuntime{output: "banner"}, styled: "\x1b[1mAo\x1b[0m\x1b[1m-Review-\x1b[0mMer-1"}
	l := newTestLauncher(t, reviewer, rt)
	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rt.styledReads == 0 || rt.outputReads != 0 || rt.sentMsg != "task ref" {
		t.Fatalf("styled reads = %d, raw reads = %d, sent = %q", rt.styledReads, rt.outputReads, rt.sentMsg)
	}
}

func TestOutputContainsAnyStripsEachEscapeSequence(t *testing.T) {
	for name, output := range map[string]string{
		"sgr split":             "\x1b[1mAo\x1b[0m\x1b[1m-Review-\x1b[0mMer-1",
		"between st-ended osc":  "\x1b]0;title\x1b\\\x1b[1mAo\x1b[0m-Review-Mer-1\x1b]8;;\x1b\\",
		"between bel-ended osc": "\x1b]0;title\x07\x1b[1mAo\x1b[0m-Review-Mer-1\x1b]8;;\x07",
	} {
		if !outputContainsAny(output, []string{"Ao-Review-"}) {
			t.Errorf("%s: marker in %q not found", name, output)
		}
	}
}

func TestLauncherFallsBackToRawOutputWithoutRenderedScreen(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Second, Lines: 20,
			RenderedScreen: true,
		},
	}
	rt := &fakeStyledRuntime{fakeRuntime: &fakeRuntime{output: "READY>"}, styledErr: ports.ErrStyledTerminalOutputUnavailable}
	l := newTestLauncher(t, reviewer, rt)
	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rt.outputReads == 0 || rt.sentMsg != "task ref" {
		t.Fatalf("raw reads = %d, sent = %q", rt.outputReads, rt.sentMsg)
	}
}

// lateReadyRuntime shows its readiness marker only once ready is set, and
// records messages under a lock because delivery may run in the background.
type lateReadyRuntime struct {
	*fakeRuntime
	mu      sync.Mutex
	ready   bool
	sent    []string
	sendErr error
	// blocked shows a footer where the marker is up but Enter does not send.
	blocked bool
}

func (f *lateReadyRuntime) GetOutput(context.Context, ports.RuntimeHandle, int) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ready && f.blocked {
		return "READY> │ No provider\n selected", nil
	}
	if f.ready {
		return "READY>", nil
	}
	return "starting", nil
}

func (f *lateReadyRuntime) setBlocked(blocked bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.blocked = blocked
}

func (f *lateReadyRuntime) SendMessage(_ context.Context, _ ports.RuntimeHandle, msg string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, msg)
	return nil
}

func (f *lateReadyRuntime) setReady() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ready = true
}

func (f *lateReadyRuntime) messages() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.sent...)
}

func TestLauncherFinishesReadinessAfterCallerDeadline(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}}
	l := newTestLauncher(t, reviewer, rt)
	// The caller's deadline leaves no time to wait, as a trigger request does
	// when the reviewer TUI starts slowly.
	ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
	defer cancel()
	if _, err := l.Spawn(ctx, launchSpec()); err != nil {
		t.Fatalf("Spawn: %v, want the launch to return before the caller's deadline", err)
	}
	if sent := rt.messages(); len(sent) != 0 {
		t.Fatalf("sent %q before the reviewer was ready", sent)
	}
	rt.setReady()
	deadline := time.Now().Add(5 * time.Second)
	for len(rt.messages()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if sent := rt.messages(); len(sent) != 1 || sent[0] != "task ref" {
		t.Fatalf("sent = %q, want the task once the reviewer is ready", sent)
	}
}

func TestLauncherBoundsInlineReadinessWithoutCallerDeadline(t *testing.T) {
	budget := reviewerInlineReadinessBudget
	reviewerInlineReadinessBudget = 20 * time.Millisecond
	t.Cleanup(func() { reviewerInlineReadinessBudget = budget })
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, RequireReady: true, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}}
	l := newTestLauncher(t, reviewer, rt)
	// Auto-review launches with no deadline, under the worker's review lock.
	started := time.Now()
	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v, want the launch to return after the inline budget", err)
	}
	if elapsed := time.Since(started); elapsed > 10*time.Second {
		t.Fatalf("Spawn waited %v inline, want it bounded by the inline budget", elapsed)
	}
	if sent := rt.messages(); len(sent) != 0 {
		t.Fatalf("sent %q before the reviewer was ready", sent)
	}
	rt.setReady()
	deadline := time.Now().Add(5 * time.Second)
	for len(rt.messages()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if sent := rt.messages(); len(sent) != 1 || sent[0] != "task ref" {
		t.Fatalf("sent = %q, want the task once the late marker shows", sent)
	}
}

func TestLauncherDropsLateTaskForReplacedReviewer(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: 200 * time.Millisecond, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: false}}
	l := newTestLauncher(t, reviewer, rt)
	ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
	defer cancel()
	if _, err := l.Spawn(ctx, launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	rt.setReady()
	time.Sleep(300 * time.Millisecond)
	if sent := rt.messages(); len(sent) != 0 {
		t.Fatalf("sent %q to a reviewer that is no longer running", sent)
	}
}

type cancellableLaunchSpecReviewer struct {
	*fakeReviewerWithLaunchSpec
}

func (f cancellableLaunchSpecReviewer) ReviewCancel(context.Context) (ports.ReviewCancelSpec, error) {
	return ports.ReviewCancelSpec{Mode: ports.ReviewCancelInput, Inputs: []string{"\x1b"}}, nil
}

func TestLauncherDropsPendingTaskWhenReviewerWorkChanges(t *testing.T) {
	for name, change := range map[string]func(context.Context, Launcher, LaunchResult) error{
		"cancel": func(ctx context.Context, l Launcher, launch LaunchResult) error {
			return l.Cancel(ctx, launch.HandleID, domain.ReviewerClaudeCode)
		},
		"destroy": func(ctx context.Context, l Launcher, launch LaunchResult) error {
			return l.Destroy(ctx, launch.HandleID)
		},
		"relaunch": func(ctx context.Context, l Launcher, _ LaunchResult) error {
			spec := launchSpec()
			spec.DeferInitialMessage = true
			_, err := l.Spawn(ctx, spec)
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			reviewer := cancellableLaunchSpecReviewer{&fakeReviewerWithLaunchSpec{
				spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
				hints: ports.PromptReadinessHints{
					Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
				},
			}}
			rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true}}
			l := newTestLauncher(t, reviewer, rt)
			ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
			defer cancel()
			launch, err := l.Spawn(ctx, launchSpec())
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			if err := change(context.Background(), l, launch); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			rt.setReady()
			time.Sleep(100 * time.Millisecond)
			for _, msg := range rt.messages() {
				if msg == "task ref" {
					t.Fatalf("typed the superseded task after %s: %q", name, rt.messages())
				}
			}
		})
	}
}

func TestLauncherNotifyWaitsForReviewerStillStarting(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}}
	l := newTestLauncher(t, reviewer, rt)
	ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
	defer cancel()
	launch, err := l.Spawn(ctx, launchSpec())
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	next := launchSpec()
	next.RunID = "run-2"
	if err := l.Notify(context.Background(), launch.HandleID, next); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	// The reviewer has not loaded its configuration yet, so the new task waits
	// for readiness instead of running on the default agent.
	if sent := rt.messages(); len(sent) != 0 {
		t.Fatalf("sent %q before the reviewer was ready", sent)
	}
	rt.setReady()
	deadline := time.Now().Add(5 * time.Second)
	for len(rt.messages()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	sent := rt.messages()
	if len(sent) != 1 || !strings.Contains(sent[0], "run-2") {
		t.Fatalf("sent = %q, want only the newer task once the reviewer is ready", sent)
	}
	// Once the pending task is typed, a later task goes straight to the pane.
	later := launchSpec()
	later.RunID = "run-3"
	if err := l.Notify(context.Background(), launch.HandleID, later); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	if sent := rt.messages(); len(sent) != 2 || !strings.Contains(sent[1], "run-3") {
		t.Fatalf("sent = %q, want the later task delivered directly", sent)
	}
}

// A task for another PR arriving while the first is still pending queues
// behind it: each run has its own task file, so typing only the newest task
// would leave the first run running with no task.
func TestLauncherNotifyQueuesOtherPRBehindPendingTask(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}}
	l := newTestLauncher(t, reviewer, rt)
	ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
	defer cancel()
	launch, err := l.Spawn(ctx, launchSpec())
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	stacked := launchSpec()
	stacked.RunID = "run-2"
	stacked.PRURL = "https://github.com/o/r/pull/2"
	if err := l.Notify(context.Background(), launch.HandleID, stacked); err != nil {
		t.Fatalf("Notify PR 2: %v", err)
	}
	newerHead := launchSpec()
	newerHead.RunID = "run-3"
	newerHead.PRURL = "https://github.com/o/r/pull/2"
	if err := l.Notify(context.Background(), launch.HandleID, newerHead); err != nil {
		t.Fatalf("Notify PR 2 newer head: %v", err)
	}
	if sent := rt.messages(); len(sent) != 0 {
		t.Fatalf("sent %q before the reviewer was ready", sent)
	}
	rt.setReady()
	deadline := time.Now().Add(5 * time.Second)
	for len(rt.messages()) < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	sent := rt.messages()
	if len(sent) != 2 || sent[0] != "task ref" || !strings.Contains(sent[1], "run-3") {
		t.Fatalf("sent = %q, want PR 1's task, then PR 2's newest task", sent)
	}
}

// A pending task covering several PRs is never replaced by a newer head on
// one of them: that would drop the other PRs' work. The newer task queues
// behind it instead.
func TestLauncherNotifyKeepsMultiPRTaskOnSamePRHead(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "batch task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}}
	l := newTestLauncher(t, reviewer, rt)
	ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
	defer cancel()
	batch := launchSpec()
	batch.ReviewQueue = []ports.ReviewTask{
		{RunID: "run-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1"},
		{RunID: "run-b", PRURL: "https://github.com/o/r/pull/2", TargetSHA: "sha-b"},
	}
	launch, err := l.Spawn(ctx, batch)
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	newerHead := launchSpec()
	newerHead.RunID = "run-2"
	newerHead.TargetSHA = "sha2"
	if err := l.Notify(context.Background(), launch.HandleID, newerHead); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	rt.setReady()
	deadline := time.Now().Add(5 * time.Second)
	for len(rt.messages()) < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	sent := rt.messages()
	if len(sent) != 2 || sent[0] != "batch task ref" || !strings.Contains(sent[1], "run-2") {
		t.Fatalf("sent = %q, want the two-PR task, then PR 1's newer head", sent)
	}
}

// A send failing midway through the queue reports only the runs whose tasks
// were not typed, so the runs the reviewer already received keep going.
func TestPendingDeliveryReportsOnlyUnsentRuns(t *testing.T) {
	var p pendingDeliveries
	_, delivery := p.start(context.Background(), "review-mer-1", "pr-1", "task 1", []string{"run-1"})
	p.enqueue("review-mer-1", "pr-2", "task 2", []string{"run-2"})
	p.enqueue("review-mer-1", "pr-3", "task 3", []string{"run-3"})
	var typed []string
	sent, unsent, err := p.deliver("review-mer-1", delivery, func(message string) error {
		if message == "task 2" {
			return errors.New("terminal host stopped reading")
		}
		typed = append(typed, message)
		return nil
	})
	if !sent || err == nil {
		t.Fatalf("deliver = %v, %v; want a reported send failure", sent, err)
	}
	if len(typed) != 1 || typed[0] != "task 1" {
		t.Fatalf("typed = %q, want only the first task", typed)
	}
	if len(unsent) != 2 || unsent[0] != "run-2" || unsent[1] != "run-3" {
		t.Fatalf("unsent = %q, want run-2 and run-3", unsent)
	}
}

func TestLauncherDeferredReplacementTaskWaitsForReadiness(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}}
	l := newTestLauncher(t, reviewer, rt)
	spec := launchSpec()
	spec.DeferInitialMessage = true
	launch, err := l.Spawn(context.Background(), spec)
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	// The engine stops the previous reviewer, then hands the replacement its
	// task while the replacement is still starting.
	if err := l.Notify(context.Background(), launch.HandleID, launchSpec()); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	if sent := rt.messages(); len(sent) != 0 {
		t.Fatalf("sent %q before the replacement reviewer was ready", sent)
	}
	rt.setReady()
	deadline := time.Now().Add(5 * time.Second)
	for len(rt.messages()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if sent := rt.messages(); len(sent) != 1 || !strings.Contains(sent[0], "run-1") {
		t.Fatalf("sent = %q, want the replacement task once the reviewer is ready", sent)
	}
}

func TestLauncherDeferredReplacementReadyBeforeTaskSendsDirectly(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true}}
	rt.setReady()
	l := newTestLauncher(t, reviewer, rt)
	spec := launchSpec()
	spec.DeferInitialMessage = true
	launch, err := l.Spawn(context.Background(), spec)
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	// The gate retires once the reviewer is ready and holds no task.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !l.(*agentLauncher).pending.enqueue(launch.HandleID, "", "", nil) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := l.Notify(context.Background(), launch.HandleID, launchSpec()); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	if sent := rt.messages(); len(sent) != 1 || !strings.Contains(sent[0], "run-1") {
		t.Fatalf("sent = %q, want the task delivered directly to a ready reviewer", sent)
	}
}

func blockingReviewer(timeout time.Duration) *fakeReviewerWithLaunchSpec {
	return &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, BlockingPatterns: []string{"No provider selected"},
			PollInterval: time.Millisecond, Timeout: timeout, Lines: 20,
		},
	}
}

func TestLauncherHoldsTaskWhileBlockingPatternShows(t *testing.T) {
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true}, ready: true, blocked: true}
	l := newTestLauncher(t, blockingReviewer(time.Minute), rt)
	go func() {
		time.Sleep(50 * time.Millisecond)
		// The marker was up the whole time; only the blocking footer delayed it.
		if got := rt.messages(); len(got) != 0 {
			t.Errorf("task typed while the footer still read No provider selected: %q", got)
		}
		rt.setBlocked(false)
	}()
	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if got := rt.messages(); len(got) != 1 || got[0] != "task ref" {
		t.Fatalf("messages = %q, want the task once the blocking footer cleared", got)
	}
}

func TestLauncherFailsLaunchWhenStillBlockedAtTimeout(t *testing.T) {
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true}, ready: true, blocked: true}
	l := newTestLauncher(t, blockingReviewer(20*time.Millisecond), rt)
	if _, err := l.Spawn(context.Background(), launchSpec()); err == nil {
		t.Fatal("Spawn succeeded while the reviewer was still blocked; want a launch failure")
	}
	if got := rt.messages(); len(got) != 0 {
		t.Fatalf("task typed into a blocked terminal: %q", got)
	}
}

func TestLauncherReportsBackgroundTaskStillBlocked(t *testing.T) {
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}}
	l := newTestLauncher(t, blockingReviewer(reviewerReadinessDeadlineReserve+300*time.Millisecond), rt)
	failures := make(chan string, 1)
	l.(*agentLauncher).OnDeliveryFailure(func(_ context.Context, _ domain.SessionID, launchID string, _ []string, _ error) {
		failures <- launchID
	})
	spec := launchSpec()
	spec.LaunchID = "launch-1"
	ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
	defer cancel()
	if _, err := l.Spawn(ctx, spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	rt.setBlocked(true)
	rt.setReady()
	select {
	case got := <-failures:
		if got != "launch-1" {
			t.Fatalf("failure reported for launch %q, want launch-1", got)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("a background task abandoned in a blocked terminal was not reported")
	}
	if got := rt.messages(); len(got) != 0 {
		t.Fatalf("task typed into a blocked terminal: %q", got)
	}
}

func requireReadyReviewer(timeout time.Duration) *fakeReviewerWithLaunchSpec {
	return &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, RequireReady: true,
			PollInterval: time.Millisecond, Timeout: timeout, Lines: 20,
		},
	}
}

func TestLauncherTypesTaskAfterBestEffortTimeout(t *testing.T) {
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true}}
	reviewer := requireReadyReviewer(20 * time.Millisecond)
	reviewer.hints.RequireReady = false
	l := newTestLauncher(t, reviewer, rt)
	if _, err := l.Spawn(context.Background(), launchSpec()); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if got := rt.messages(); len(got) != 1 || got[0] != "task ref" {
		t.Fatalf("messages = %q, want best-effort readiness to type the task", got)
	}
}

func TestLauncherFailsLaunchWhenRequiredMarkerNeverShows(t *testing.T) {
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true}}
	l := newTestLauncher(t, requireReadyReviewer(20*time.Millisecond), rt)
	if _, err := l.Spawn(context.Background(), launchSpec()); err == nil {
		t.Fatal("Spawn succeeded without the required readiness marker; want a launch failure")
	}
	if got := rt.messages(); len(got) != 0 {
		t.Fatalf("task typed without the required readiness marker: %q", got)
	}
}

func TestLauncherReportsBackgroundTaskNeverReady(t *testing.T) {
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}}
	l := newTestLauncher(t, requireReadyReviewer(reviewerReadinessDeadlineReserve+300*time.Millisecond), rt)
	failures := make(chan []string, 1)
	l.(*agentLauncher).OnDeliveryFailure(func(_ context.Context, _ domain.SessionID, _ string, runIDs []string, _ error) {
		failures <- runIDs
	})
	spec := launchSpec()
	spec.LaunchID = "launch-1"
	ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
	defer cancel()
	if _, err := l.Spawn(ctx, spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	select {
	case got := <-failures:
		if len(got) != 1 || got[0] != spec.RunID {
			t.Fatalf("failed runs = %q, want [%s]", got, spec.RunID)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("a background task abandoned without the readiness marker was not reported")
	}
	if got := rt.messages(); len(got) != 0 {
		t.Fatalf("task typed without the required readiness marker: %q", got)
	}
}

func TestLauncherReportsFailedBackgroundDelivery(t *testing.T) {
	reviewer := &fakeReviewerWithLaunchSpec{
		spec: ports.ReviewCommandSpec{Argv: []string{"agent"}, InitialMessage: "task ref"},
		hints: ports.PromptReadinessHints{
			Patterns: []string{"READY>"}, PollInterval: time.Millisecond, Timeout: time.Minute, Lines: 20,
		},
	}
	rt := &lateReadyRuntime{fakeRuntime: &fakeRuntime{alive: true, unsupervisedAlive: true}, sendErr: errors.New("host gone")}
	l := newTestLauncher(t, reviewer, rt)
	type failure struct {
		worker domain.SessionID
		launch string
	}
	failures := make(chan failure, 1)
	l.(*agentLauncher).OnDeliveryFailure(func(_ context.Context, workerID domain.SessionID, launchID string, _ []string, _ error) {
		failures <- failure{workerID, launchID}
	})
	spec := launchSpec()
	spec.LaunchID = "launch-1"
	ctx, cancel := context.WithTimeout(context.Background(), reviewerReadinessDeadlineReserve)
	defer cancel()
	if _, err := l.Spawn(ctx, spec); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	rt.setReady()
	select {
	case got := <-failures:
		if got.worker != "mer-1" || got.launch != "launch-1" {
			t.Fatalf("failure reported for %+v, want worker mer-1 launch launch-1", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a failed background delivery was not reported")
	}
}

func TestLauncherCancelCanSendReviewerMessage(t *testing.T) {
	reviewer := &fakeCancellableReviewer{mode: ports.ReviewCancelMessage, message: "stop reviewing"}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	if err := l.Cancel(context.Background(), "review-mer-1", domain.ReviewerCodex); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if !reviewer.cancelled {
		t.Fatal("expected reviewer cancel hook to run")
	}
	if rt.interrupts != 0 {
		t.Fatalf("interrupt count = %d, want 0", rt.interrupts)
	}
	if len(rt.sentMsgs) != 1 || rt.sentMsgs[0] != "stop reviewing" {
		t.Fatalf("sent messages = %#v, want cancel message", rt.sentMsgs)
	}
}

func TestLauncherCancelCanSendReviewerInput(t *testing.T) {
	reviewer := &fakeCancellableReviewer{mode: ports.ReviewCancelInput, inputs: []string{"\x1b", "\x1b"}}
	rt := &fakeRuntime{}
	l := newTestLauncher(t, reviewer, rt)

	if err := l.Cancel(context.Background(), "review-mer-1", domain.ReviewerOpenCode); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if !reviewer.cancelled {
		t.Fatal("expected reviewer cancel hook to run")
	}
	if rt.interrupts != 0 {
		t.Fatalf("interrupt count = %d, want 0", rt.interrupts)
	}
	if len(rt.sentMsgs) != 0 {
		t.Fatalf("sent messages = %#v, want none", rt.sentMsgs)
	}
	if rt.sentTo != "review-mer-1" || len(rt.sentInputs) != 2 || rt.sentInputs[0] != "\x1b" || rt.sentInputs[1] != "\x1b" {
		t.Fatalf("sent input to %q inputs=%#v, want double escape", rt.sentTo, rt.sentInputs)
	}
}

func TestLauncherCancelRequiresReviewerSupport(t *testing.T) {
	l := newTestLauncher(t, &fakeReviewer{}, &fakeRuntime{})

	if err := l.Cancel(context.Background(), "review-mer-1", domain.ReviewerClaudeCode); err == nil || !strings.Contains(err.Error(), "does not support cancellation") {
		t.Fatalf("err = %v, want unsupported cancellation", err)
	}
}

func TestLauncherSpawnNoAdapter(t *testing.T) {
	l := NewLauncher(fakeReviewerResolver{ok: false}, &fakeRuntime{}, t.TempDir())
	if _, err := l.Spawn(context.Background(), launchSpec()); err == nil || !strings.Contains(err.Error(), "no reviewer adapter") {
		t.Fatalf("err = %v, want no-adapter", err)
	}
}

func TestLauncherPreflightResolvesAdapter(t *testing.T) {
	called := false
	reviewer := &fakeReviewerForPreflight{
		Argv: []string{"go"},
		Preflight: func(_ context.Context, workspacePath string) error {
			called = true
			if workspacePath != "/ws/mer-1" {
				t.Fatalf("workspace = %q", workspacePath)
			}
			return nil
		},
	}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, &fakeRuntime{}, "")
	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); err != nil {
		t.Fatalf("Preflight: %v", err)
	}
	if !called {
		t.Fatal("adapter compatibility preflight was not called")
	}
}

func TestLauncherPreflightUsesAgentAuthCatalogForReviewerAuth(t *testing.T) {
	reviewer := &fakeReviewerForPreflight{
		Argv: []string{"go"},
		Preflight: func(context.Context, string) error {
			return errors.New("reviewer auth failed: please login")
		},
	}
	l := NewLauncher(
		fakeReviewerResolver{reviewer: reviewer, ok: true},
		&fakeRuntime{},
		"",
		WithAgentAuth(fakeAgentAuthResolver{status: ports.AgentAuthStatusAuthorized, ok: true}),
	)

	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); err != nil {
		t.Fatalf("Preflight: %v", err)
	}
}

func TestLauncherPreflightAgentAuthUnauthorizedBlocksReviewer(t *testing.T) {
	reviewer := &fakeReviewerForPreflight{Argv: []string{"go"}}
	l := NewLauncher(
		fakeReviewerResolver{reviewer: reviewer, ok: true},
		&fakeRuntime{},
		"",
		WithAgentAuth(fakeAgentAuthResolver{status: ports.AgentAuthStatusUnauthorized, ok: true}),
	)

	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); !errors.Is(err, ports.ErrChatAuthRequired) {
		t.Fatalf("err = %v, want ErrChatAuthRequired", err)
	}
}

func TestLauncherPreflightNoAdapter(t *testing.T) {
	l := NewLauncher(fakeReviewerResolver{ok: false}, &fakeRuntime{}, "")
	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); err == nil || !strings.Contains(err.Error(), "no reviewer adapter") {
		t.Fatalf("err = %v, want 'no reviewer adapter'", err)
	}
}

func TestLauncherPreflightReviewCommandError(t *testing.T) {
	reviewer := &fakeReviewerForPreflight{CommandErr: errors.New("reviewer unavailable")}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, &fakeRuntime{}, "")
	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); err == nil || !strings.Contains(err.Error(), "reviewer unavailable") {
		t.Fatalf("err = %v, want containing 'reviewer unavailable'", err)
	}
}

func TestLauncherPreflightEmptyArgv(t *testing.T) {
	reviewer := &fakeReviewerForPreflight{}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, &fakeRuntime{}, "")
	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); err == nil || !strings.Contains(err.Error(), "empty command") {
		t.Fatalf("err = %v, want 'empty command'", err)
	}
}

func TestLauncherPreflightBinaryNotFound(t *testing.T) {
	reviewer := &fakeReviewerForPreflight{Argv: []string{"this-binary-does-not-exist-12345"}}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, &fakeRuntime{}, "")
	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("err = %v, want 'not found'", err)
	}
}

func TestLauncherPreflightSkipsEnvPrefix(t *testing.T) {
	reviewer := &fakeReviewerForPreflight{Argv: []string{"env", "OPENCODE_CONFIG_CONTENT=cfg", "go"}}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, &fakeRuntime{}, "")
	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); err != nil {
		t.Fatalf("Preflight: %v", err)
	}
}

func TestLauncherPreflightEnvPrefixWithMissingBinary(t *testing.T) {
	reviewer := &fakeReviewerForPreflight{Argv: []string{"env", "KEY=val", "nonexistent-binary-999"}}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, &fakeRuntime{}, "")
	if err := l.Preflight(context.Background(), domain.ReviewerClaudeCode, "/ws/mer-1"); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("err = %v, want 'not found'", err)
	}
}

func TestDeferredCodexTerminalDispatchesTaskOnlyOnNotify(t *testing.T) {
	t.Setenv("AO_DATA_DIR", t.TempDir())
	t.Setenv("AO_RUN_FILE", filepath.Join(t.TempDir(), "running.json"))
	// Resolve a harmless binary; no provider process is started by fakeRuntime.
	bin := filepath.Join(t.TempDir(), "codex")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", filepath.Dir(bin)+string(os.PathListSeparator)+os.Getenv("PATH"))
	rt := &fakeRuntime{}
	l := newTestLauncher(t, codexreview.New(), rt)
	spec := launchSpec()
	spec.Harness = domain.ReviewerCodex
	spec.WorkspacePath = t.TempDir()
	spec.InterfaceMode = domain.ReviewerInterfaceTUI
	spec.DeferInitialMessage = true
	result, err := l.Spawn(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	for _, arg := range rt.createCfg.Argv {
		if strings.Contains(arg, "Read and follow the AO review task") {
			t.Fatal("deferred replacement received task in argv")
		}
	}
	if rt.sentMsg != "" {
		t.Fatal("deferred replacement received initial message")
	}
	if err := l.Notify(context.Background(), result.HandleID, spec); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(rt.sentMsg, "Read and follow the AO review task") {
		t.Fatal("notification omitted review task")
	}
}

type recordingReviewBatch struct {
	ReviewerChatController
	reviewID, batchID string
}

func (c *recordingReviewBatch) SendReviewChat(_ context.Context, reviewID, _ string, batchID string) error {
	c.reviewID, c.batchID = reviewID, batchID
	return nil
}

func TestNotifyReviewerChatCarriesItsBatch(t *testing.T) {
	chat := &recordingReviewBatch{}
	launcher := NewLauncher(fakeReviewerResolver{reviewer: &fakeReviewer{}, ok: true}, &fakeRuntime{}, t.TempDir(), WithReviewerChat(chat))
	if err := launcher.Notify(context.Background(), "review-chat:review-1", LaunchSpec{ReviewSessionID: "review-1", WorkerID: "worker-1", BatchID: "batch-1", RunID: "run-1", Harness: domain.ReviewerCodex, WorkspacePath: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	if chat.reviewID != "review-1" || chat.batchID != "batch-1" {
		t.Fatalf("review notification: %+v", chat)
	}
}

type testScreenRestoringReviewer struct {
	*fakeReviewerWithLaunchSpec
	restored bool
}

func (f *testScreenRestoringReviewer) ReviewRestoreCommand(context.Context, ports.ReviewInvocation) (ports.ReviewCommandSpec, bool, error) {
	f.restored = true
	return f.spec, true, nil
}

func TestRestoredOpenCodeReviewerRequiresCurrentPromptFooter(t *testing.T) {
	ctx := context.Background()
	hints, err := opencodev2review.New().ReviewPromptReadinessHints(ctx)
	if err != nil {
		t.Fatal(err)
	}
	hints.InitialDelay, hints.PollInterval, hints.Timeout = 0, time.Millisecond, 16*time.Millisecond
	const ready = "  ┃  Ao-Review-Mer-1 · Test model\n  ╹▀▀▀▀▀▀\n  commands"
	for _, tc := range []struct {
		name, screen string
		screenErr    error
		wantSent     bool
	}{
		{name: "stale transcript only", screen: "  Ao-Review-Mer-1 · Test model"},
		{name: "non-reviewer selected", screen: "  ┃  Build · Test model\n  ╹▀▀▀▀▀▀\n  commands"},
		{name: "different reviewer selected", screen: "  ┃  Ao-Review-Other · Test model\n  ╹▀▀▀▀▀▀\n  commands"},
		{name: "no rendered viewport", screenErr: ports.ErrStyledTerminalOutputUnavailable},
		{name: "active reviewer selected", screen: strings.Replace(ready, "Ao-Review", "\x1b[1mAo\x1b[0m-Review", 1), wantSent: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reviewer := &testScreenRestoringReviewer{fakeReviewerWithLaunchSpec: &fakeReviewerWithLaunchSpec{
				spec:  ports.ReviewCommandSpec{Argv: []string{"inert-terminal-fixture"}, InitialMessage: "inert-test-message"},
				hints: hints,
			}}
			rt := &fakeStyledRuntime{fakeRuntime: &fakeRuntime{output: ready}, styled: tc.screen, styledErr: tc.screenErr}
			spec := launchSpec()
			spec.AgentSessionID = "fixture-native-id"
			_, err := newTestLauncher(t, reviewer, rt).Spawn(ctx, spec)
			if !reviewer.restored || rt.styledReads == 0 || rt.outputReads != 0 {
				t.Fatalf("restored=%v rendered=%d raw=%d", reviewer.restored, rt.styledReads, rt.outputReads)
			}
			if tc.wantSent {
				if err != nil || len(rt.sentMsgs) != 1 || rt.sentMsgs[0] != "inert-test-message" {
					t.Fatalf("active reviewer: err=%v sent=%q", err, rt.sentMsg)
				}
				t.Log("Active reviewer confirmed. Inert message delivered once.")
			} else {
				if !errors.Is(err, errReviewerPromptNotReady) || len(rt.sentMsgs) != 0 {
					t.Fatalf("expected fail-closed: err=%v sent=%q", err, rt.sentMsg)
				}
				t.Log("Not ready. Zero messages delivered.")
			}
		})
	}
}

func TestLauncherDeferredOpenCodeReviewerRechecksAfterEmptyGateExpires(t *testing.T) {
	ctx := context.Background()
	hints, err := opencodev2review.New().ReviewPromptReadinessHints(ctx)
	if err != nil {
		t.Fatal(err)
	}
	hints.InitialDelay, hints.PollInterval, hints.Timeout = 0, time.Millisecond, 16*time.Millisecond
	reviewer := &fakeReviewerWithLaunchSpec{spec: ports.ReviewCommandSpec{Argv: []string{"inert-terminal-fixture"}}, hints: hints}
	const ready = "  ┃  Ao-Review-Mer-1 · Test model\n  ╹▀▀▀▀▀▀"
	rt := &fakeStyledRuntime{fakeRuntime: &fakeRuntime{alive: true, output: ready}, styled: "starting"}
	l := newTestLauncher(t, reviewer, rt)
	spec := launchSpec()
	spec.DeferInitialMessage = true
	launch, err := l.Spawn(ctx, spec)
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	pending := &l.(*agentLauncher).pending
	for pending.enqueue(launch.HandleID, "", "", nil) {
		if time.Now().After(deadline) {
			t.Fatal("empty readiness gate did not expire")
		}
		time.Sleep(time.Millisecond)
	}
	if err := l.Notify(ctx, launch.HandleID, spec); !errors.Is(err, errReviewerPromptNotReady) || len(rt.sentMsgs) != 0 {
		t.Fatalf("unready reviewer: err=%v sends=%d, want readiness refusal and no sends", err, len(rt.sentMsgs))
	}
	rt.styled = ready + "\nNo provider selected"
	if err := l.Notify(ctx, launch.HandleID, spec); !errors.Is(err, errReviewerPromptBlocked) || len(rt.sentMsgs) != 0 {
		t.Fatalf("no provider: err=%v sends=%d, want blocked startup and no sends", err, len(rt.sentMsgs))
	}
	rt.styled = ready
	if err := l.Notify(ctx, launch.HandleID, spec); err != nil || len(rt.sentMsgs) != 1 || rt.outputReads != 0 {
		t.Fatalf("ready reviewer: err=%v sends=%d raw=%d, want one send and rendered-only evidence", err, len(rt.sentMsgs), rt.outputReads)
	}
}

type fakeVersionedReviewer struct {
	*fakeReviewer
	policyVersion string
}

func (f *fakeVersionedReviewer) ReviewPolicyVersion() string { return f.policyVersion }

func TestLauncherPolicyVersionPersistsAcrossRestart(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	reviewer := &fakeVersionedReviewer{fakeReviewer: &fakeReviewer{}, policyVersion: "agy-settings-v1"}
	rt := &fakeRuntime{alive: true, createHandleID: "ptyhost-v1:review-mer-1"}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, dataDir, WithExecutable(func() (string, error) { return "/bin/ao", nil })).(*agentLauncher)

	// Pre-upgrade live pane has no recorded policy stamp.
	if l.PolicyCurrent(ctx, domain.ReviewerAgy, "review-mer-1", "launch-old") {
		t.Fatal("expected missing stamp to report outdated policy")
	}

	spec := launchSpec()
	spec.Harness = domain.ReviewerAgy
	spec.LaunchID = "launch-new"
	launch, err := l.Spawn(ctx, spec)
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}

	// Simulate a daemon restart with a fresh launcher sharing dataDir.
	restarted := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, dataDir).(*agentLauncher)
	if !restarted.PolicyCurrent(ctx, domain.ReviewerAgy, launch.HandleID, "launch-new") {
		t.Fatal("expected stamped launch to remain current across restart")
	}
	if restarted.PolicyCurrent(ctx, domain.ReviewerAgy, launch.HandleID, "launch-old") {
		t.Fatal("expected mismatched launch ID to report outdated policy")
	}

	// Policy version bump invalidates panes launched under the older version.
	reviewer.policyVersion = "agy-settings-v2"
	if restarted.PolicyCurrent(ctx, domain.ReviewerAgy, launch.HandleID, "launch-new") {
		t.Fatal("expected older policy version stamp to report outdated policy")
	}

	// Destroying the pane removes the recorded policy stamp.
	reviewer.policyVersion = "agy-settings-v1"
	stampPath := l.launchPolicyPath(launch.HandleID)
	if strings.Contains(filepath.Base(stampPath), ":") {
		t.Fatalf("native reviewer policy path is invalid on Windows: %s", stampPath)
	}
	if _, err := os.Stat(stampPath); err != nil {
		t.Fatalf("expected policy stamp file at %s before Destroy: %v", stampPath, err)
	}
	if err := l.Destroy(ctx, launch.HandleID); err != nil {
		t.Fatalf("Destroy: %v", err)
	}
	if _, err := os.Stat(stampPath); !os.IsNotExist(err) {
		t.Fatalf("expected policy stamp file removed after Destroy, got err=%v", err)
	}
	if restarted.PolicyCurrent(ctx, domain.ReviewerAgy, launch.HandleID, "launch-new") {
		t.Fatal("expected Destroy to clear on-disk policy stamp")
	}
}

func TestLauncherDestroysUnstampedPaneWhenPolicyWriteFails(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	// A file where the stamp directory belongs makes persisting the stamp fail.
	if err := os.MkdirAll(filepath.Join(dataDir, "reviewer-runtime"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "reviewer-runtime", "launch-policies"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	reviewer := &fakeVersionedReviewer{fakeReviewer: &fakeReviewer{}, policyVersion: "agy-settings-v1"}
	rt := &fakeRuntime{createHandleID: "ptyhost-v1:review-mer-1"}
	l := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, dataDir, WithExecutable(func() (string, error) { return "/bin/ao", nil })).(*agentLauncher)

	spec := launchSpec()
	spec.Harness = domain.ReviewerAgy
	spec.LaunchID = "launch-new"
	if _, err := l.Spawn(ctx, spec); err == nil || !strings.Contains(err.Error(), "record reviewer launch policy") {
		t.Fatalf("Spawn error = %v, want policy registration failure", err)
	}
	if !rt.created || rt.destroyed != rt.createHandleID || l.PolicyCurrent(ctx, domain.ReviewerAgy, rt.createHandleID, "launch-new") {
		t.Fatalf("launch created=%v destroyed=%q, want newly created unstamped native pane destroyed", rt.created, rt.destroyed)
	}

	t.Run("trigger retries cleanup after the launcher fails to destroy the pane", func(t *testing.T) {
		executable, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		reviewer := &fakeVersionedReviewer{fakeReviewer: &fakeReviewer{argv: []string{executable}}, policyVersion: "agy-settings-v1"}
		rt := &fakeRuntime{createHandleID: "ptyhost-v1:review-mer-1", cleanupErr: errors.New("runtime busy")}
		launcher := NewLauncher(fakeReviewerResolver{reviewer: reviewer, ok: true}, rt, dataDir, WithExecutable(func() (string, error) { return "/bin/ao", nil }))
		worker := liveWorker()
		worker.ReviewerHarness = domain.ReviewerAgy
		store := &fakeStore{}
		engine := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
		if _, err := trigger(t.Context(), engine, worker.ID, "", domain.AgentConfig{}); err == nil || !strings.Contains(err.Error(), "record reviewer launch policy") {
			t.Fatalf("Trigger error = %v, want policy registration failure", err)
		}
		if rt.destroyed != rt.createHandleID || len(store.runs) != 1 || store.runs[0].Status != domain.ReviewRunFailed {
			t.Fatalf("destroyed %q, runs=%+v, want unstamped pane destroyed and pass failed", rt.destroyed, store.runs)
		}
	})
}

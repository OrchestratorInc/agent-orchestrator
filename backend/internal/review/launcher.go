package review

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	claudecodeagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

const cancelInterruptDelay = 150 * time.Millisecond

const defaultReviewerInitialDelay = 500 * time.Millisecond

// reviewerReadinessDeadlineReserve is the part of the caller's deadline a
// readiness wait leaves for finishing the launch.
const reviewerReadinessDeadlineReserve = 5 * time.Second

// reviewerInlineReadinessBudget bounds how long a launch waits inline for the
// reviewer's readiness marker, whatever the caller's deadline. The launch runs
// under the worker's review lock, and auto-review calls it with no deadline, so
// a slow reviewer start would otherwise hold the lock for the whole readiness
// timeout. Past the budget the wait finishes in the background.
var reviewerInlineReadinessBudget = 10 * time.Second

// readinessOutputEscape strips CSI and OSC sequences so a marker drawn with
// styling (rendered screens, colored footers) still matches as plain text. An
// OSC payload stops at its first terminator, so text between two
// ST-terminated sequences survives.
var readinessOutputEscape = regexp.MustCompile(`\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\][^\x07\x1b]*(?:\x07|\x1b\\))`)

const reviewerTaskMessagePrefix = "Read and follow the AO review task in `"

// EnvRunFile points reviewer-local AO CLI calls at the live daemon run-file.
const EnvRunFile = "AO_RUN_FILE"

// EnvAOCommandWarning records why AO could not guarantee a reviewer-local `ao`
// command. Review launch remains best-effort so provider reviews can still be
// posted and later reconciled, but this makes the degraded path diagnosable.
const EnvAOCommandWarning = "AO_REVIEW_AO_COMMAND_WARNING"

// Launcher spawns, re-notifies, and probes a reviewer over a worker's worktree.
// It is the side of the engine that talks to the reviewer registry and runtime;
// the engine owns the orchestration and persistence.
type Launcher interface {
	// InterfaceMode reports the durable surface Spawn and RestoreTerminal will use.
	InterfaceMode(harness domain.ReviewerHarness) domain.ReviewerInterfaceMode
	// Preflight checks whether the reviewer for the given harness is available
	// to run (binary on PATH, etc.) without starting a runtime pane. It runs
	// only when a reviewer launch is actually required, after ReviewRun rows
	// have been created. On failure the engine's Trigger() calls failRuns() to
	// mark those rows as failed, matching the existing Spawn failure semantics.
	Preflight(ctx context.Context, harness domain.ReviewerHarness, workspacePath string, mode ...domain.ReviewerInterfaceMode) error
	// live pane (stable per worker, reused across passes) plus any native agent
	// session id known at launch time.
	Spawn(ctx context.Context, spec LaunchSpec) (LaunchResult, error)
	// RestoreTerminal launches an idle reviewer pane for a worker that already
	// has review history, without creating or starting a new review run.
	RestoreTerminal(ctx context.Context, spec LaunchSpec) (LaunchResult, error)
	// Notify asks an already-running reviewer pane to review a new commit.
	Notify(ctx context.Context, handleID string, spec LaunchSpec) error
	// Alive reports whether the exact reviewer process is still running.
	Alive(ctx context.Context, handleID, launchID string) (bool, error)
	// Reusable reports whether the harness accepts another review task in its
	// existing TUI. Reviewers with launch-fixed context return false.
	Reusable(harness domain.ReviewerHarness) bool
	// Cancel interrupts reviewer work while keeping its Chat or terminal alive.
	Cancel(ctx context.Context, handleID string, harness domain.ReviewerHarness) error
	// Destroy tears down a reviewer pane entirely. This is used when the owning
	// worker session itself is torn down, not for user-facing review cancellation.
	Destroy(ctx context.Context, handleID string) error
}

// LaunchSpec is the engine's request to (re)launch a reviewer for one pass.
type LaunchSpec struct {
	RunID            string
	BatchID          string
	ReviewSessionID  string
	LaunchID         string
	WorkerID         domain.SessionID
	ProjectID        domain.ProjectID
	ProjectEnv       map[string]string
	ProjectPath      string
	ClaudeHistoryDir string
	ReviewerRules    string
	Harness          domain.ReviewerHarness
	AgentConfig      domain.AgentConfig
	WorkspacePath    string
	AgentSessionID   string
	// ProviderConversationID is the typed Chat driver's stable conversation id.
	// Terminal reviewers continue to use AgentSessionID.
	ProviderConversationID string
	RequireNativeHistory   bool
	PreviousRuns           []domain.ReviewRun
	PRURL                  string
	TargetSHA              string
	ReviewQueue            []ports.ReviewTask
	ReviewIndex            int
	InterfaceMode          domain.ReviewerInterfaceMode

	ReplaceTerminalHandleID string
	// DeferInitialMessage starts the reviewer without dispatching its review
	// prompt. The engine uses this while replacing a live reviewer so the old
	// process can be stopped before the replacement receives executable work.
	DeferInitialMessage bool
}

// LaunchResult is the terminal/runtime state created by a reviewer launch.
type LaunchResult struct {
	// HandleID can accompany an error when the new pane still needs cleanup.
	HandleID       string
	LaunchID       string
	AgentSessionID string
	// NativeResumed reports whether the launch resumed the provider-native
	// conversation instead of falling back to a fresh reviewer process.
	NativeResumed bool
}

// ReviewerChatStart is the transport-neutral typed reviewer launch request.
type ReviewerChatStart struct {
	BatchID                string
	ReviewID               string
	WorkerID               domain.SessionID
	ProjectID              domain.ProjectID
	Harness                domain.AgentHarness
	Model                  string
	Effort                 string
	DataDir                string
	WorkspacePath          string
	Env                    map[string]string
	Prompt                 string
	SystemPrompt           string
	ProviderConversationID string
}

// ReviewerChatController is the narrow bridge from the review engine to the
// typed Chat service. It deliberately excludes HTTP and renderer concerns.
type ReviewerChatController interface {
	SupportsReviewChat(domain.AgentHarness) bool
	PreflightReviewChat(context.Context, domain.AgentHarness, string) error
	StartReviewChat(context.Context, ReviewerChatStart) (string, error)
	RestoreReviewChat(context.Context, ReviewerChatStart) (string, error)
	SendReviewChat(context.Context, string, string, string) error
	ReviewChatAlive(string) bool
	InterruptReviewChat(context.Context, string) error
	StopReviewChat(context.Context, string) error
}

const reviewerChatHandlePrefix = "review-chat:"

// reviewerRuntime is the runtime surface the launcher needs: create a pane,
// inject a message into a running pane, and probe liveness. The tmux runtime
// satisfies it.
type reviewerRuntime interface {
	Create(ctx context.Context, cfg ports.RuntimeConfig) (ports.RuntimeHandle, error)
	Destroy(ctx context.Context, handle ports.RuntimeHandle) error
	Interrupt(ctx context.Context, handle ports.RuntimeHandle) error
	SendInput(ctx context.Context, handle ports.RuntimeHandle, input string) error
	IsChildAlive(ctx context.Context, handle ports.RuntimeHandle) (bool, error)
	IsExactSupervisedProcessAlive(ctx context.Context, handle ports.RuntimeHandle, ref ports.SupervisedProcessRef) (bool, error)
	HasSupervisedProcessRecord(ctx context.Context, handle ports.RuntimeHandle) (bool, error)
	SendMessage(ctx context.Context, handle ports.RuntimeHandle, message string) error
	GetOutput(ctx context.Context, handle ports.RuntimeHandle, lines int) (string, error)
}

// agentLauncher resolves a reviewer adapter from the registry and drives the
// runtime. The reviewer reuses the worker's worktree (a fresh session worktree
// would branch off the default branch and so would not contain the PR changes).
type agentLauncher struct {
	reviewers  ports.ReviewerResolver
	runtime    reviewerRuntime
	dataDir    string
	runFile    string
	auth       agentAuthResolver
	executable func() (string, error)
	chat       ReviewerChatController
	forceStop  forceStopHooks
	stops      forceStopState
	// pending holds review tasks still waiting for their reviewer to become
	// ready after the launch returned.
	pending pendingDeliveries
	// deliveryFailed reports a background task send that failed after the
	// launch or Notify had already returned, naming the runs whose tasks were
	// never typed (empty means every run of the launch). Set once by the
	// engine.
	deliveryFailed func(ctx context.Context, workerID domain.SessionID, launchID string, runIDs []string, err error)
	// accountEnv resolves the saved agent-account environment of the worker
	// session under review, so the reviewer runs under the same login the
	// worker does rather than the daemon's device login. Nil on a build with
	// no account providers (self-hosted), where device login is all there is.
	accountEnv ReviewerAccountEnv
}

// ReviewerAccountEnv reads a worker session's agent-account launch environment
// so a reviewer can inherit it. It is the narrow part of the daemon's agent
// account service the launcher needs, and binds nothing: a review must not
// change the worker session's account.
type ReviewerAccountEnv interface {
	ReviewerLaunchEnv(context.Context, domain.SessionID, domain.AgentHarness) (map[string]string, error)
}

type historyAwareReviewerAccountEnv interface {
	ReviewerLaunchEnvForHistory(context.Context, domain.SessionID, domain.AgentHarness, string) (map[string]string, error)
}

// deliveryFailureReporter lets the engine fail the runs whose task a
// background delivery could not type.
type deliveryFailureReporter interface {
	OnDeliveryFailure(func(ctx context.Context, workerID domain.SessionID, launchID string, runIDs []string, err error))
}

// OnDeliveryFailure registers the handler for background task send failures.
func (l *agentLauncher) OnDeliveryFailure(fn func(ctx context.Context, workerID domain.SessionID, launchID string, runIDs []string, err error)) {
	l.deliveryFailed = fn
}

type preLaunchReviewer interface {
	PreLaunch(ctx context.Context, inv ports.ReviewInvocation) error
}

type preflightReviewer interface {
	ReviewPreflight(ctx context.Context, workspacePath string) error
}

type agentAuthResolver interface {
	AuthStatus(ctx context.Context, harness domain.ReviewerHarness) (ports.AgentAuthStatus, bool, error)
}

// LauncherOption configures reviewer launcher behavior.
type LauncherOption func(*agentLauncher)

// WithReviewerChat enables typed reviewer conversations for supporting
// adapters. A nil controller intentionally keeps every reviewer on TUI.
func WithReviewerChat(chat ReviewerChatController) LauncherOption {
	return func(l *agentLauncher) { l.chat = chat }
}

// WithAgentAuth lets reviewer preflight reuse the agent auth catalog for the
// same harness. Reviewer-specific auth probes must not be stricter than the
// normal agent's local auth status.
func WithAgentAuth(auth agentAuthResolver) LauncherOption {
	return func(l *agentLauncher) {
		l.auth = auth
	}
}

// WithExecutable overrides os.Executable for reviewer PATH pinning. Production
// leaves this unset; tests use it to model the daemon binary that should make a
// bare `ao review submit` available inside reviewer panes.
func WithExecutable(executable func() (string, error)) LauncherOption {
	return func(l *agentLauncher) {
		l.executable = executable
	}
}

// WithAccountEnv lets the reviewer inherit the worker session's saved
// agent-account environment, so a native review runs under the account the
// worker uses rather than the daemon's device login (#11139).
func WithAccountEnv(accounts ReviewerAccountEnv) LauncherOption {
	return func(l *agentLauncher) {
		l.accountEnv = accounts
	}
}

// WithRunFilePath pins reviewer-local AO CLI calls to this daemon's run-file.
// This is intentionally separate from AO_DATA_DIR: the CLI discovers the live
// daemon from AO_RUN_FILE, not from the durable data directory.
func WithRunFilePath(path string) LauncherOption {
	return func(l *agentLauncher) {
		l.runFile = path
	}
}

// NewLauncher builds the production reviewer launcher.
func NewLauncher(reviewers ports.ReviewerResolver, rt reviewerRuntime, dataDir string, opts ...LauncherOption) Launcher {
	l := &agentLauncher{reviewers: reviewers, runtime: rt, dataDir: dataDir, executable: agentlaunch.Executable}
	for _, opt := range opts {
		opt(l)
	}
	return l
}

// Preflight checks whether the reviewer for the given harness can be launched
// without starting a runtime pane. It uses the same source of truth as Spawn:
// resolve the adapter, build the real ReviewCommand, and validate the
// executable. The only difference from Spawn is that Preflight stops before
// runtime.Create().
func (l *agentLauncher) Preflight(ctx context.Context, harness domain.ReviewerHarness, workspacePath string, mode ...domain.ReviewerInterfaceMode) error {
	reviewer, ok := l.reviewers.Reviewer(harness)
	if !ok {
		return errors.Errorf("no reviewer adapter for harness %q", harness)
	}
	if profile, ok := reviewer.(ports.ReviewerChatProfile); ok && (len(mode) == 0 || mode[0] != domain.ReviewerInterfaceTUI) && l.reviewChatSupported(profile) {
		return l.chat.PreflightReviewChat(ctx, profile.ReviewChatHarness(), workspacePath)
	}
	cmd, err := reviewer.ReviewCommand(ctx, ports.ReviewInvocation{WorkspacePath: workspacePath})
	if err != nil {
		return errors.Errorf("reviewer command: %w", err)
	}
	if len(cmd.Argv) == 0 {
		return errors.Errorf("reviewer produced empty command")
	}
	// Unwrap any leading env KEY=value ... prefix so the real binary is
	// validated. Mirrors launchBinary in the session manager, which already
	// skips the same prefix to validate the worker agent binary.
	bin := cmd.Argv[0]
	if filepath.Base(bin) == "env" {
		for _, arg := range cmd.Argv[1:] {
			if !strings.Contains(arg, "=") {
				bin = arg
				break
			}
		}
	}
	if _, err := exec.LookPath(bin); err != nil {
		return errors.Errorf("reviewer binary %q not found: %w", bin, err)
	}
	authStatus, authKnown, err := l.agentAuthStatus(ctx, harness)
	if err != nil {
		return err
	}
	if authKnown && authStatus == ports.AgentAuthStatusUnauthorized {
		return errors.Errorf("reviewer harness %q: %w", harness, ports.ErrChatAuthRequired)
	}
	if pf, ok := reviewer.(preflightReviewer); ok {
		if err := pf.ReviewPreflight(ctx, workspacePath); err != nil {
			if authKnown && authStatus == ports.AgentAuthStatusAuthorized && looksLikeAuthFailure(err) {
				return nil
			}
			return err
		}
	}
	return nil
}

func (l *agentLauncher) reviewChatSupported(profile ports.ReviewerChatProfile) bool {
	return l.chat != nil && l.chat.SupportsReviewChat(profile.ReviewChatHarness())
}

// InterfaceMode returns the reviewer's native interaction surface.
func (l *agentLauncher) InterfaceMode(harness domain.ReviewerHarness) domain.ReviewerInterfaceMode {
	reviewer, ok := l.reviewers.Reviewer(harness)
	if !ok {
		return domain.ReviewerInterfaceTUI
	}
	profile, ok := reviewer.(ports.ReviewerChatProfile)
	if ok && l.reviewChatSupported(profile) {
		return domain.ReviewerInterfaceChat
	}
	return domain.ReviewerInterfaceTUI
}

func (l *agentLauncher) agentAuthStatus(ctx context.Context, harness domain.ReviewerHarness) (ports.AgentAuthStatus, bool, error) {
	if l.auth == nil {
		return "", false, nil
	}
	status, ok, err := l.auth.AuthStatus(ctx, harness)
	if err != nil {
		return "", false, errors.Errorf("agent auth catalog for reviewer harness %q: %w", harness, err)
	}
	return status, ok, nil
}

func looksLikeAuthFailure(err error) bool {
	msg := strings.ToLower(err.Error())
	for _, token := range []string{"auth", "login", "logged in", "credential", "token", "api key", "unauthor"} {
		if strings.Contains(msg, token) {
			return true
		}
	}
	return false
}

// reviewerHandleID is the stable runtime handle for a worker's reviewer pane, so
// one live reviewer is reused across passes.
func reviewerHandleID(workerID domain.SessionID) string {
	return "review-" + string(workerID)
}

func (l *agentLauncher) invocation(spec LaunchSpec) ports.ReviewInvocation {
	prompt, systemPrompt := reviewTexts(spec)
	return ports.ReviewInvocation{
		ReviewerID:      reviewerHandleID(spec.WorkerID),
		RunID:           spec.RunID,
		WorkerSessionID: spec.WorkerID,
		AgentSessionID:  spec.AgentSessionID,
		PRURL:           spec.PRURL,
		TargetSHA:       spec.TargetSHA,
		ReviewQueue:     spec.ReviewQueue,
		ReviewIndex:     spec.ReviewIndex,
		Config:          spec.AgentConfig,
		ProjectEnv:      spec.ProjectEnv,
		WorkspacePath:   spec.WorkspacePath,
		DataDir:         l.dataDir,
		RunFilePath:     l.runFile,
		Prompt:          prompt,
		SystemPrompt:    systemPrompt,
	}
}

// endpointEnv resolves the custom endpoint a reviewer of spec's harness runs
// on, with project overrides. For a supported harness, an empty map records
// a completed lookup with no endpoint, so the command adapter need not reread.
func (l *agentLauncher) endpointEnv(spec LaunchSpec, accountEnv map[string]string) (map[string]string, error) {
	harnessSpec, ok := harnessendpoint.Lookup(string(spec.Harness))
	if !ok {
		return nil, nil
	}
	// A project pointing the harness at another origin gets none of the saved
	// endpoint, so its key never travels to a gateway it was not saved for:
	// its own gateway and key apply instead, and a project gateway with no key
	// of its own stops the launch, as an unreadable endpoint does.
	stored, err := harnessendpoint.ForDataDir(l.dataDir).ProjectEnv(string(spec.Harness), spec.ProjectEnv, runtime.GOOS == "windows")
	if err != nil {
		return nil, errors.Errorf("load custom endpoint for %s reviewer: %w", spec.Harness, err)
	}
	env := harnessSpec.WithProjectEnv(stored, spec.ProjectEnv, runtime.GOOS == "windows")
	if len(accountEnv) == 0 || stored != nil {
		return env, nil
	}
	hasURL := strings.TrimSpace(env[harnessSpec.BaseURLEnv]) != ""
	hasKey := false
	for _, name := range harnessSpec.KeyEnv {
		hasKey = hasKey || strings.TrimSpace(env[name]) != ""
	}
	if !hasURL {
		env[harnessSpec.BaseURLEnv] = ""
		if !hasKey {
			for key := range accountEnv {
				delete(env, key)
			}
			return env, nil
		}
	}
	if !hasKey {
		return nil, errors.Errorf("%w: set a project endpoint key or remove %s", harnessendpoint.ErrIncompleteOverride, harnessSpec.BaseURLEnv)
	}
	for _, name := range harnessSpec.KeyEnv {
		env[name] = strings.TrimSpace(env[name])
	}
	return env, nil
}

// prepareInvocation stores the full reviewer instructions outside the
// worktree, then replaces the terminal-visible prompt with a short file
// reference.
// Reviewer panes are shared by desktop, mobile, and direct runtime attaches,
// so keeping the full text out of the PTY is the only device-independent way
// to hide it.
func (l *agentLauncher) prepareInvocation(ctx context.Context, spec LaunchSpec) (ports.ReviewInvocation, error) {
	if err := ctx.Err(); err != nil {
		return ports.ReviewInvocation{}, err
	}
	inv := l.invocation(spec)
	if strings.TrimSpace(l.dataDir) == "" {
		return ports.ReviewInvocation{}, errors.Errorf("reviewer prompt data directory is required")
	}
	if strings.TrimSpace(spec.BatchID) == "" || strings.TrimSpace(spec.RunID) == "" {
		return ports.ReviewInvocation{}, errors.Errorf("reviewer prompt batch and run ids are required")
	}
	promptRoot := filepath.Join(l.dataDir, "prompts", string(spec.WorkerID), "reviewer")
	requestDir := filepath.Join(promptRoot, "requests", spec.BatchID, spec.RunID)
	if err := os.MkdirAll(requestDir, 0o700); err != nil {
		return ports.ReviewInvocation{}, errors.Errorf("create reviewer prompt directory: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return ports.ReviewInvocation{}, err
	}
	taskPath := filepath.Join(requestDir, "task.md")
	if err := os.WriteFile(taskPath, []byte(strings.TrimRight(inv.Prompt, "\n")+"\n"), 0o600); err != nil {
		return ports.ReviewInvocation{}, errors.Errorf("write reviewer task prompt: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return ports.ReviewInvocation{}, err
	}
	systemPath := filepath.Join(promptRoot, "system.md")
	systemPrompt := strings.TrimRight(inv.SystemPrompt, "\n") + "\n\n" +
		"Orchestrator stores each review task in an immutable file. Whenever Orchestrator asks you to start a review task, " +
		"read the exact file path in that request first and follow it completely.\n"
	if err := os.WriteFile(systemPath, []byte(systemPrompt), 0o600); err != nil {
		return ports.ReviewInvocation{}, errors.Errorf("write reviewer system prompt: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return ports.ReviewInvocation{}, err
	}
	inv.Prompt = reviewerTaskMessagePrefix + filepath.ToSlash(taskPath) + "`."
	inv.SystemPrompt = ""
	inv.SystemPromptFile = systemPath
	inv.TaskPromptFile = taskPath
	inv.TaskPromptRoot = promptRoot
	return inv, nil
}

func (l *agentLauncher) prepareIdleInvocation(spec LaunchSpec) (ports.ReviewInvocation, error) {
	promptRoot := filepath.Join(l.dataDir, "prompts", string(spec.WorkerID), "reviewer")
	systemPath := filepath.Join(promptRoot, "system.md")
	systemPrompt := reviewSystemPrompt() + "\n\n" +
		"Orchestrator may restore your terminal before a new review task exists. In that state, wait for Orchestrator to send a review task file path before reviewing or submitting results.\n"
	if err := os.MkdirAll(promptRoot, 0o700); err != nil {
		return ports.ReviewInvocation{}, errors.Errorf("create reviewer prompt directory: %w", err)
	}
	if err := os.WriteFile(systemPath, []byte(systemPrompt), 0o600); err != nil {
		return ports.ReviewInvocation{}, errors.Errorf("write reviewer system prompt: %w", err)
	}
	prompt := fmt.Sprintf("Reviewer terminal restored for worker session %s.\n\n%s\n\nWait for Orchestrator to send the next review task file path before submitting a new review.", spec.WorkerID, previousReviewHistoryText(spec.PreviousRuns))
	return ports.ReviewInvocation{
		ReviewerID:       reviewerHandleID(spec.WorkerID),
		WorkerSessionID:  spec.WorkerID,
		AgentSessionID:   spec.AgentSessionID,
		Config:           spec.AgentConfig,
		ProjectEnv:       spec.ProjectEnv,
		WorkspacePath:    spec.WorkspacePath,
		DataDir:          l.dataDir,
		RunFilePath:      l.runFile,
		Prompt:           prompt,
		SystemPrompt:     "",
		SystemPromptFile: systemPath,
		TaskPromptRoot:   promptRoot,
	}, nil
}

func previousReviewHistoryText(runs []domain.ReviewRun) string {
	if len(runs) == 0 {
		return "No previous review runs are recorded for this worker session."
	}
	var b strings.Builder
	b.WriteString("Previous review runs for this worker session, newest first:")
	const maxRuns = 20
	for i, run := range runs {
		if i >= maxRuns {
			fmt.Fprintf(&b, "\n* ... %d older review run(s) omitted.", len(runs)-maxRuns)
			break
		}
		fmt.Fprintf(&b, "\n* %s", run.PRURL)
		if run.TargetSHA != "" {
			fmt.Fprintf(&b, " at %s", run.TargetSHA)
		}
		fmt.Fprintf(&b, " - status: %s", run.Status)
		if run.Verdict != "" {
			fmt.Fprintf(&b, ", verdict: %s", run.Verdict)
		}
		if run.GithubReviewID != "" {
			fmt.Fprintf(&b, ", GitHub review: %s", run.GithubReviewID)
		}
		body := strings.TrimSpace(run.Body)
		if body != "" {
			fmt.Fprintf(&b, "\n  Body: %s", truncateReviewHistoryBody(body))
		}
	}
	return b.String()
}

func truncateReviewHistoryBody(body string) string {
	const maxBody = 1200
	body = strings.Join(strings.Fields(body), " ")
	if len(body) <= maxBody {
		return body
	}
	return strings.TrimSpace(body[:maxBody]) + "..."
}

func (l *agentLauncher) Spawn(ctx context.Context, spec LaunchSpec) (LaunchResult, error) {
	accountEnv, err := l.workerAccountEnv(ctx, spec)
	if err != nil {
		return LaunchResult{}, err
	}
	endpointEnv, err := l.endpointEnv(spec, accountEnv)
	if err != nil {
		return LaunchResult{}, err
	}
	inv, err := l.prepareInvocation(ctx, spec)
	if err != nil {
		return LaunchResult{}, err
	}
	inv.EndpointEnv = endpointEnv
	inv.AccountEnv = accountEnv
	if reviewer, ok := l.reviewers.Reviewer(spec.Harness); ok {
		if profile, ok := reviewer.(ports.ReviewerChatProfile); ok && spec.InterfaceMode != domain.ReviewerInterfaceTUI && l.reviewChatSupported(profile) {
			return l.startReviewerChat(ctx, spec, inv, profile, false)
		}
	}
	// A retained native id means this stable reviewer has provider-owned
	// history even though its terminal process is gone. Recreate the pane by
	// resuming that conversation; a first launch has no id and still pins the
	// adapter's deterministic fresh identity through ReviewCommand.
	return l.launchReviewerTerminalWithMode(ctx, spec, inv, strings.TrimSpace(spec.AgentSessionID) != "")
}

func (l *agentLauncher) RestoreTerminal(ctx context.Context, spec LaunchSpec) (LaunchResult, error) {
	accountEnv, err := l.workerAccountEnv(ctx, spec)
	if err != nil {
		return LaunchResult{}, err
	}
	endpointEnv, err := l.endpointEnv(spec, accountEnv)
	if err != nil {
		return LaunchResult{}, err
	}
	inv, err := l.prepareIdleInvocation(spec)
	if err != nil {
		return LaunchResult{}, err
	}
	inv.EndpointEnv = endpointEnv
	inv.AccountEnv = accountEnv
	if reviewer, ok := l.reviewers.Reviewer(spec.Harness); ok {
		if profile, ok := reviewer.(ports.ReviewerChatProfile); ok && spec.InterfaceMode != domain.ReviewerInterfaceTUI && l.reviewChatSupported(profile) {
			return l.startReviewerChat(ctx, spec, inv, profile, true)
		}
	}
	return l.launchReviewerTerminalWithMode(ctx, spec, inv, true)
}

func (l *agentLauncher) startReviewerChat(ctx context.Context, spec LaunchSpec, inv ports.ReviewInvocation, profile ports.ReviewerChatProfile, restore bool) (LaunchResult, error) {
	systemPrompt, err := os.ReadFile(inv.SystemPromptFile)
	if err != nil {
		return LaunchResult{}, errors.Errorf("read reviewer system prompt: %w", err)
	}
	providerID := strings.TrimSpace(spec.ProviderConversationID)
	if providerID == "" {
		providerID = strings.TrimSpace(spec.AgentSessionID)
	}
	prompt := inv.Prompt
	if spec.DeferInitialMessage {
		prompt = ""
	}
	env := l.runtimeEnv(ctx, spec, nil, nil, inv.AccountEnv, inv.EndpointEnv)
	start := ReviewerChatStart{BatchID: spec.BatchID, ReviewID: spec.ReviewSessionID, WorkerID: spec.WorkerID, ProjectID: spec.ProjectID, Harness: profile.ReviewChatHarness(), Model: spec.AgentConfig.Model, Effort: spec.AgentConfig.Effort, DataDir: l.dataDir, WorkspacePath: spec.WorkspacePath, Env: env, Prompt: prompt, SystemPrompt: string(systemPrompt), ProviderConversationID: providerID}
	if restore {
		providerID, err = l.chat.RestoreReviewChat(ctx, start)
	} else {
		providerID, err = l.chat.StartReviewChat(ctx, start)
	}
	if err != nil {
		return LaunchResult{}, agentlaunch.RedactError(agentlaunch.RedactError(err, spec.ProjectEnv), env)
	}
	return LaunchResult{HandleID: reviewerChatHandlePrefix + spec.ReviewSessionID, LaunchID: strings.TrimSpace(spec.LaunchID), AgentSessionID: providerID}, nil
}

func (l *agentLauncher) launchReviewerTerminalWithMode(ctx context.Context, spec LaunchSpec, inv ports.ReviewInvocation, restoring bool) (LaunchResult, error) {
	reviewer, ok := l.reviewers.Reviewer(spec.Harness)
	if !ok {
		return LaunchResult{}, errors.Errorf("no reviewer adapter for harness %q", spec.Harness)
	}
	// Some adapters deliver the task in argv rather than InitialMessage.
	// A replacement must start idle regardless of the delivery strategy.
	if spec.DeferInitialMessage {
		inv.Prompt = ""
	}
	if pl, ok := reviewer.(preLaunchReviewer); ok {
		if err := pl.PreLaunch(ctx, inv); err != nil {
			return LaunchResult{}, errors.Errorf("reviewer pre-launch: %w", err)
		}
	}
	var cmd ports.ReviewCommandSpec
	nativeResumed := false
	if restoring {
		if restorer, ok := reviewer.(ports.ReviewerRestorer); ok {
			restoreCmd, restoreOK, err := restorer.ReviewRestoreCommand(ctx, inv)
			if err != nil {
				return LaunchResult{}, errors.Errorf("reviewer restore command: %w", err)
			}
			if restoreOK {
				cmd = restoreCmd
				nativeResumed = restoreCmd.NativeResumed
			}
		}
	}
	if restoring && spec.RequireNativeHistory && len(cmd.Argv) == 0 {
		return LaunchResult{}, errors.New("reviewer native history resume is unavailable")
	}
	if len(cmd.Argv) == 0 {
		var err error
		cmd, err = reviewer.ReviewCommand(ctx, inv)
		if err != nil {
			return LaunchResult{}, errors.Errorf("reviewer command: %w", err)
		}
	}
	handleID := reviewerHandleID(spec.WorkerID)
	l.pending.dropReviewer(handleID)
	workingDirectory := cmd.WorkingDirectory
	if workingDirectory == "" {
		workingDirectory = spec.WorkspacePath
	}
	env := l.runtimeEnv(ctx, spec, cmd.Argv, cmd.Env, inv.AccountEnv, inv.EndpointEnv)
	argv := cmd.Argv
	if strings.TrimSpace(spec.LaunchID) != "" {
		executable, resolveErr := l.executable()
		if resolveErr != nil {
			return LaunchResult{}, errors.Errorf("resolve Orchestrator executable: %w", resolveErr)
		}
		env[sessionmanager.EnvSupervisedProcess] = "1"
		supervisorArgv := []string{executable, "agent-process", "supervise", "--session", handleID}
		if reviewID := strings.TrimSpace(spec.ReviewSessionID); reviewID != "" {
			supervisorArgv = append(supervisorArgv, "--activity-review", reviewID)
		}
		supervisorArgv = append(supervisorArgv, "--launch", spec.LaunchID, "--")
		argv = agentlaunch.WrapCommand(supervisorArgv, argv)
	}
	previousHandleID := handleID
	if spec.ReplaceTerminalHandleID != "" {
		previousHandleID = spec.ReplaceTerminalHandleID
	}
	if err := l.Destroy(ctx, previousHandleID); err != nil {
		return LaunchResult{}, errors.Errorf("reviewer replace stale pane: %w", err)
	}
	handle, err := l.runtime.Create(ctx, ports.RuntimeConfig{
		SessionID:     domain.SessionID(handleID),
		WorkspacePath: workingDirectory,
		Argv:          argv,
		Env:           env,
	})
	if err != nil {
		return LaunchResult{}, errors.Errorf("reviewer runtime: %w", agentlaunch.RedactError(agentlaunch.RedactError(err, spec.ProjectEnv), env))
	}
	if vp, ok := reviewer.(ports.ReviewerPolicyVersion); ok {
		if version := strings.TrimSpace(vp.ReviewPolicyVersion()); version != "" {
			if err := l.recordLaunchPolicy(ctx, handle.ID, strings.TrimSpace(spec.LaunchID), version); err != nil {
				cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
				defer cancel()
				policyErr := errors.Errorf("record reviewer launch policy: %w", err)
				if cleanupErr := l.Destroy(cleanupCtx, handle.ID); cleanupErr != nil {
					return LaunchResult{HandleID: handle.ID}, errors.Join(policyErr, errors.Errorf("destroy unstamped reviewer: %w", cleanupErr))
				}
				return LaunchResult{}, policyErr
			}
		}
	}
	if spec.DeferInitialMessage {
		if err := l.gateDeferredTask(ctx, reviewer, handle, spec.WorkerID, strings.TrimSpace(spec.LaunchID)); err != nil {
			return LaunchResult{}, err
		}
	} else if cmd.InitialMessage != "" {
		if err := l.deliverInitialMessage(ctx, reviewer, handle, spec.WorkerID, strings.TrimSpace(spec.LaunchID), taskKey(spec), cmd.InitialMessage, taskRunIDs(spec)); err != nil {
			return LaunchResult{}, err
		}
	}
	agentSessionID := strings.TrimSpace(cmd.AgentSessionID)
	if agentSessionID == "" {
		agentSessionID = strings.TrimSpace(spec.AgentSessionID)
	}
	return LaunchResult{HandleID: handle.ID, LaunchID: strings.TrimSpace(spec.LaunchID), AgentSessionID: agentSessionID, NativeResumed: nativeResumed}, nil
}

// gateDeferredTask holds the task a deferred replacement receives later
// through Notify until the reviewer shows its readiness marker, as an initial
// task would be. The gate starts empty: Notify fills it while the reviewer is
// still starting and sends directly once the gate has retired.
func (l *agentLauncher) gateDeferredTask(ctx context.Context, reviewer ports.Reviewer, handle ports.RuntimeHandle, workerID domain.SessionID, launchID string) error {
	provider, ok := reviewer.(ports.ReviewerPromptReadinessProvider)
	if !ok {
		return nil
	}
	hints, err := provider.ReviewPromptReadinessHints(ctx)
	if err != nil {
		return errors.Errorf("reviewer prompt readiness: %w", err)
	}
	if (len(hints.Patterns) == 0 && hints.MatchRenderedScreen == nil) || hints.Timeout <= 0 {
		return nil
	}
	pendingCtx, delivery := l.pending.start(context.WithoutCancel(ctx), handle.ID, "", "", nil)
	go l.deliverWhenReady(pendingCtx, delivery, handle, hints, hints.InitialDelay, hints.Timeout, workerID, launchID)
	return nil
}

// deliverInitialMessage types the review task once the reviewer's readiness
// marker shows. Readiness is best-effort unless the hints set RequireReady:
// when the reviewer's own wait expires, the task is sent anyway, and a
// reviewer that requires readiness fails the launch instead. When the inline
// budget or the caller's deadline would end the wait first, the launch returns
// and the wait continues in the background:
// a task typed into a TUI that has not finished starting is silently lost.
func (l *agentLauncher) deliverInitialMessage(ctx context.Context, reviewer ports.Reviewer, handle ports.RuntimeHandle, workerID domain.SessionID, launchID, prURL, message string, runIDs []string) error {
	hints := ports.PromptReadinessHints{InitialDelay: defaultReviewerInitialDelay}
	if provider, ok := reviewer.(ports.ReviewerPromptReadinessProvider); ok {
		provided, err := provider.ReviewPromptReadinessHints(ctx)
		if err != nil {
			return errors.Errorf("reviewer prompt readiness: %w", err)
		}
		hints = provided
	}
	if err := sleepContext(ctx, hints.InitialDelay); err != nil {
		return errors.Errorf("reviewer prompt readiness: %w", err)
	}
	if (len(hints.Patterns) > 0 || hints.MatchRenderedScreen != nil) && hints.Timeout > 0 {
		started := time.Now()
		wait := hints.Timeout
		capped := false
		if reviewerInlineReadinessBudget < wait {
			wait, capped = reviewerInlineReadinessBudget, true
		}
		if callerDeadline, ok := ctx.Deadline(); ok {
			if remaining := time.Until(callerDeadline) - reviewerReadinessDeadlineReserve; remaining < wait {
				wait, capped = max(remaining, 0), true
			}
		}
		ready, err := l.waitForPromptReadiness(ctx, handle, reviewerHandleID(workerID), hints, wait)
		if err != nil && (!capped || !promptUndeliverable(err)) {
			return errors.Errorf("reviewer prompt readiness: %w", err)
		}
		if !ready && capped {
			pendingCtx, delivery := l.pending.start(context.WithoutCancel(ctx), handle.ID, prURL, message, runIDs)
			go l.deliverWhenReady(pendingCtx, delivery, handle, hints, 0, hints.Timeout-time.Since(started), workerID, launchID)
			return nil
		}
	}
	if err := l.runtime.SendMessage(ctx, handle, message); err != nil {
		return errors.Errorf("reviewer initial message: %w", err)
	}
	return nil
}

// deliverWhenReady finishes a readiness wait the caller's deadline cut short,
// or gates a deferred replacement's task.
// The reviewer handle is stable per worker and its pane outlives cancellation
// and reuse, so the task is typed only while it is still the reviewer's
// current work: Cancel, Destroy, or a new launch on the handle drops it, and
// the pane must still run this launch. Notify replaces its message, so the
// newest task still waits for readiness.
func (l *agentLauncher) deliverWhenReady(ctx context.Context, delivery *pendingDelivery, handle ports.RuntimeHandle, hints ports.PromptReadinessHints, delay, wait time.Duration, workerID domain.SessionID, launchID string) {
	defer l.pending.finish(handle.ID, delivery)
	if err := sleepContext(ctx, delay); err != nil {
		return
	}
	if _, err := l.waitForPromptReadiness(ctx, handle, reviewerHandleID(workerID), hints, wait); err != nil {
		if promptUndeliverable(err) {
			if unsent, held := l.pending.abandon(handle.ID, delivery); held && l.deliveryFailed != nil {
				slog.Default().WarnContext(ctx, "reviewer review task not delivered", "handle", handle.ID, "launch", launchID, "err", err)
				l.deliveryFailed(ctx, workerID, launchID, unsent, errors.Errorf("reviewer prompt readiness: %w", err))
			}
		}
		return
	}
	alive, err := l.Alive(ctx, handle.ID, launchID)
	if err != nil || !alive {
		if ctx.Err() == nil {
			slog.Default().WarnContext(ctx, "reviewer exited before its review task was delivered", "handle", handle.ID, "launch", launchID, "err", err)
		}
		return
	}
	sent, unsent, err := l.pending.deliver(handle.ID, delivery, func(message string) error {
		return l.runtime.SendMessage(ctx, handle, message)
	})
	if sent && err != nil {
		slog.Default().WarnContext(ctx, "deliver reviewer review task", "handle", handle.ID, "launch", launchID, "err", err)
		// The caller already returned, so the runs whose tasks were not typed
		// would otherwise stay running. Runs whose tasks were typed before the
		// failure keep going.
		if l.deliveryFailed != nil {
			l.deliveryFailed(ctx, workerID, launchID, unsent, errors.Errorf("deliver reviewer review task: %w", err))
		}
	}
}

// pendingDeliveries tracks at most one background task delivery per
// reviewer handle, keyed by the exact handle a launch returned.
//
// Two locks guard it. mu protects the map and each delivery's fields and is
// held only briefly. A per-handle lock (handleLock) serializes everything that
// may type into one handle's pane: a send holds it, not mu, so a slow terminal
// write only delays that worker's reviewer, never another's. Handle locks are
// always taken before mu.
type pendingDeliveries struct {
	mu         sync.Mutex
	deliveries map[string]*pendingDelivery
	handles    map[string]*sync.Mutex
}

type pendingDelivery struct {
	ctx    context.Context
	cancel context.CancelFunc
	// tasks are typed in order once the reviewer is ready. Notify queues
	// behind them, and a deferred launch's gate starts empty. Guarded by
	// pendingDeliveries.mu.
	tasks []pendingTask
}

// pendingTask is one review task waiting for its reviewer. key names the PR
// it reviews: a newer task for the same PR supersedes the queued one, while a
// task for another PR waits behind it.
type pendingTask struct {
	key     string
	message string
	// runIDs are the runs this task serves, failed if it is never typed.
	runIDs []string
}

// taskKey is the PR a launch or Notify task may be superseded by. A task
// that covers several PRs (one task file lists the whole queue) gets no key,
// so a newer head on one of them queues behind it instead of replacing it and
// dropping the other PRs' work.
func taskKey(spec LaunchSpec) string {
	if len(spec.ReviewQueue) > 1 {
		return ""
	}
	return strings.TrimSpace(spec.PRURL)
}

// taskRunIDs lists the runs a launch or Notify task serves.
func taskRunIDs(spec LaunchSpec) []string {
	var ids []string
	for _, task := range spec.ReviewQueue {
		if id := strings.TrimSpace(task.RunID); id != "" {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		if id := strings.TrimSpace(spec.RunID); id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}

// reviewerHandleName drops a runtime prefix (ptyhost-v1:review-<worker>),
// leaving the stable per-worker reviewer name.
func reviewerHandleName(handleID string) string {
	if i := strings.LastIndex(handleID, ":"); i >= 0 {
		return handleID[i+1:]
	}
	return handleID
}

// handleLock returns the lock that serializes sends and changes for one
// reviewer handle.
func (p *pendingDeliveries) handleLock(handleID string) *sync.Mutex {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.handles == nil {
		p.handles = map[string]*sync.Mutex{}
	}
	lock := p.handles[handleID]
	if lock == nil {
		lock = &sync.Mutex{}
		p.handles[handleID] = lock
	}
	return lock
}

func (p *pendingDeliveries) start(parent context.Context, handleID, key, message string, runIDs []string) (context.Context, *pendingDelivery) {
	ctx, cancel := context.WithCancel(parent)
	delivery := &pendingDelivery{ctx: ctx, cancel: cancel}
	if message != "" {
		delivery.tasks = []pendingTask{{key: key, message: message, runIDs: runIDs}}
	}
	lock := p.handleLock(handleID)
	lock.Lock()
	defer lock.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.deliveries == nil {
		p.deliveries = map[string]*pendingDelivery{}
	}
	if previous := p.deliveries[handleID]; previous != nil {
		previous.cancel()
	}
	p.deliveries[handleID] = delivery
	return ctx, delivery
}

// drop abandons the handle's pending delivery. It waits for a send already in
// flight on the handle, so a task is either typed before drop returns or
// never.
func (p *pendingDeliveries) drop(handleID string) {
	lock := p.handleLock(handleID)
	lock.Lock()
	defer lock.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if delivery := p.deliveries[handleID]; delivery != nil {
		delivery.cancel()
		delete(p.deliveries, handleID)
	}
}

// dropReviewer abandons every pending delivery for the worker's reviewer,
// whichever runtime its earlier launch ran under.
func (p *pendingDeliveries) dropReviewer(name string) {
	p.mu.Lock()
	var handleIDs []string
	for handleID := range p.deliveries {
		if reviewerHandleName(handleID) == name {
			handleIDs = append(handleIDs, handleID)
		}
	}
	p.mu.Unlock()
	for _, handleID := range handleIDs {
		p.drop(handleID)
	}
}

// enqueue adds a task to a pending delivery, so it also waits for readiness.
// A task for a PR already queued replaces that entry in place (a newer head
// supersedes the older run); any other task waits behind the queued ones, so
// every run's task is typed in order. It reports false when nothing is
// pending, so the caller sends directly to a reviewer that already finished
// starting; it first waits for a send in flight on the handle, so that direct
// send lands after the queued tasks.
func (p *pendingDeliveries) enqueue(handleID, key, message string, runIDs []string) bool {
	lock := p.handleLock(handleID)
	lock.Lock()
	defer lock.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	delivery := p.deliveries[handleID]
	if delivery == nil || delivery.ctx.Err() != nil {
		return false
	}
	if message == "" {
		return true
	}
	if key != "" {
		for i := range delivery.tasks {
			if delivery.tasks[i].key == key {
				delivery.tasks[i].message = message
				delivery.tasks[i].runIDs = runIDs
				return true
			}
		}
	}
	delivery.tasks = append(delivery.tasks, pendingTask{key: key, message: message, runIDs: runIDs})
	return true
}

// deliver types the queued tasks in order only while delivery is still the
// handle's current one, and retires it first so a later enqueue sends
// directly. An empty gate retires without sending. The sends hold the
// handle's lock, so drop and enqueue on this handle cannot interleave with
// them, while other handles are unaffected; runtimes bound their writes, so a
// stalled terminal host fails the send instead of holding the lock. A failed
// send stops the rest, and unsent lists the runs of that task and the ones
// after it.
func (p *pendingDeliveries) deliver(handleID string, delivery *pendingDelivery, send func(string) error) (sent bool, unsent []string, err error) {
	lock := p.handleLock(handleID)
	lock.Lock()
	defer lock.Unlock()
	p.mu.Lock()
	if p.deliveries[handleID] != delivery || delivery.ctx.Err() != nil {
		p.mu.Unlock()
		return false, nil, nil
	}
	delete(p.deliveries, handleID)
	tasks := delivery.tasks
	p.mu.Unlock()
	if len(tasks) == 0 {
		return false, nil, nil
	}
	for i, task := range tasks {
		if err := send(task.message); err != nil {
			return true, tasksRunIDs(tasks[i:]), err
		}
	}
	return true, nil, nil
}

func tasksRunIDs(tasks []pendingTask) []string {
	var ids []string
	for _, task := range tasks {
		ids = append(ids, task.runIDs...)
	}
	return ids
}

// abandon retires delivery without sending while it is still the handle's
// current one, and reports whether it held a task the reviewer never got and
// the runs those tasks served.
func (p *pendingDeliveries) abandon(handleID string, delivery *pendingDelivery) ([]string, bool) {
	lock := p.handleLock(handleID)
	lock.Lock()
	defer lock.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.deliveries[handleID] != delivery || delivery.ctx.Err() != nil {
		return nil, false
	}
	delete(p.deliveries, handleID)
	return tasksRunIDs(delivery.tasks), len(delivery.tasks) > 0
}

func (p *pendingDeliveries) finish(handleID string, delivery *pendingDelivery) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.deliveries[handleID] == delivery {
		delete(p.deliveries, handleID)
	}
	delivery.cancel()
}

// waitForPromptReadiness polls for a readiness marker for at most wait and
// reports whether it appeared. When the wait ends without it, a reviewer whose
// hints set RequireReady gets errReviewerPromptNotReady instead of false.
func (l *agentLauncher) waitForPromptReadiness(ctx context.Context, handle ports.RuntimeHandle, reviewerID string, hints ports.PromptReadinessHints, wait time.Duration) (bool, error) {
	poll := hints.PollInterval
	if poll <= 0 {
		poll = 200 * time.Millisecond
	}
	lines := hints.Lines
	if lines <= 0 {
		lines = 80
	}
	deadline := time.NewTimer(max(wait, 0))
	defer deadline.Stop()
	ticker := time.NewTicker(poll)
	defer ticker.Stop()
	blocked := false
	for {
		output, err := l.readinessOutput(ctx, handle, lines, hints.RenderedScreen || hints.MatchRenderedScreen != nil, hints.MatchRenderedScreen != nil)
		if err == nil {
			blocked = outputContainsWrapped(output, hints.BlockingPatterns)
			if !blocked {
				if hints.MatchRenderedScreen != nil {
					if hints.MatchRenderedScreen(reviewerID, readinessOutputEscape.ReplaceAllString(output, "")) {
						return true, nil
					}
				} else if outputContainsAny(output, hints.Patterns) {
					return true, nil
				}
			}
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-deadline.C:
			if blocked {
				// The terminal still shows a state where Enter does not send,
				// such as OpenCode's connect dialog before a provider loads.
				// Typing the task there would lose it.
				return false, errReviewerPromptBlocked
			}
			if hints.RequireReady {
				// The marker is the only proof the reviewer's configuration
				// loaded; a task typed without it can run under the wrong
				// agent, model, or permissions.
				return false, errReviewerPromptNotReady
			}
			return false, nil
		case <-ticker.C:
		}
	}
}

// errReviewerPromptBlocked reports that a blocking pattern was still visible
// when the readiness wait ended, so the task was not typed.
var errReviewerPromptBlocked = errors.New("reviewer terminal is still blocked by a startup state")

// errReviewerPromptNotReady reports that a reviewer requiring readiness never
// showed its marker before the wait ended, so the task was not typed.
var errReviewerPromptNotReady = errors.New("reviewer never showed its readiness marker")

// promptUndeliverable reports a readiness outcome that withholds the task.
func promptUndeliverable(err error) bool {
	return errors.Is(err, errReviewerPromptBlocked) || errors.Is(err, errReviewerPromptNotReady)
}

// outputContainsWrapped matches patterns across the line wraps and dialog
// borders a TUI may draw through them.
func outputContainsWrapped(output string, patterns []string) bool {
	if len(patterns) == 0 {
		return false
	}
	screen := foldReadinessText(readinessOutputEscape.ReplaceAllString(output, ""))
	for _, pattern := range patterns {
		if folded := foldReadinessText(pattern); folded != "" && strings.Contains(screen, folded) {
			return true
		}
	}
	return false
}

func foldReadinessText(s string) string {
	s = strings.Map(func(r rune) rune {
		if r >= 0x2500 && r <= 0x257f { // Box Drawing block: dialog borders.
			return ' '
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

func sleepContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// readinessOutput reads the rendered viewport when the hints ask for it.
// Full-screen TUIs rarely end a line, so their current screen never reaches
// the raw ring's completed lines; runtimes without a rendered view fall back
// to raw output.
func (l *agentLauncher) readinessOutput(ctx context.Context, handle ports.RuntimeHandle, lines int, rendered, requireRendered bool) (string, error) {
	if requireRendered {
		if reader, ok := l.runtime.(ports.StyledTerminalViewportReader); ok {
			return reader.GetStyledViewport(ctx, handle, lines)
		}
	}
	if rendered {
		if reader, ok := l.runtime.(ports.StyledTerminalOutputReader); ok {
			output, err := reader.GetStyledOutput(ctx, handle, lines)
			if !errors.Is(err, ports.ErrStyledTerminalOutputUnavailable) {
				return output, err
			}
		}
	}
	if requireRendered {
		return "", ports.ErrStyledTerminalOutputUnavailable
	}
	return l.runtime.GetOutput(ctx, handle, lines)
}

func outputContainsAny(output string, patterns []string) bool {
	plain := readinessOutputEscape.ReplaceAllString(output, "")
	for _, pattern := range patterns {
		if pattern != "" && (strings.Contains(output, pattern) || strings.Contains(plain, pattern)) {
			return true
		}
	}
	return false
}

func (l *agentLauncher) runtimeEnv(ctx context.Context, spec LaunchSpec, argv []string, base, accountEnv, endpointEnv map[string]string) map[string]string {
	env := agentlaunch.MergeEnv(spec.ProjectEnv, base)
	delete(env, sessionmanager.EnvSessionID)
	env["AO_REVIEW_SESSION_ID"] = spec.ReviewSessionID
	env["AO_REVIEW_WORKER_SESSION_ID"] = string(spec.WorkerID)
	env["AO_REVIEW_HARNESS"] = string(spec.Harness)
	if strings.TrimSpace(spec.LaunchID) != "" {
		env[sessionmanager.EnvRuntimeLaunchID] = spec.LaunchID
	}
	env[sessionmanager.EnvProjectID] = string(spec.ProjectID)
	env[sessionmanager.EnvDataDir] = l.dataDir
	// A reviewer inherits the daemon's environment, which holds every AO-saved
	// provider key. Hold back the ones this harness's sessions never receive,
	// as a worker would, unless the project sets them itself.
	if strings.TrimSpace(l.dataDir) != "" {
		for key, value := range providerkeys.Withheld(l.dataDir, string(spec.Harness)) {
			if _, set := spec.ProjectEnv[key]; !set {
				env[key] = value
			}
		}
	}
	for _, overlay := range []map[string]string{accountEnv, endpointEnv} {
		for key, value := range overlay {
			if runtime.GOOS == "windows" {
				for existing := range env {
					if existing != key && strings.EqualFold(existing, key) {
						delete(env, existing)
					}
				}
			}
			env[key] = value
		}
	}
	if strings.TrimSpace(l.runFile) != "" {
		env[EnvRunFile] = l.runFile
	}
	// pinnedDir is whichever directory ends up at the head of PATH here, so the
	// launch-binary prepend below can put it back rather than letting a foreign
	// `ao` beside the agent binary win a bare `ao` inside the reviewer pane.
	pinnedDir := ""
	path, err := sessionmanager.HookPATH(l.executable, os.Getenv, env, l.dataDir)
	if err == nil {
		env["PATH"] = path
		pinnedDir = sessionmanager.PinnedHookDir(l.executable, l.dataDir)
	} else if shimDir, shimErr := l.ensureAOShimDir(); shimErr == nil {
		env["PATH"] = prependPathDir(shimDir, env["PATH"])
		pinnedDir = shimDir
	} else {
		env[EnvAOCommandWarning] = fmt.Sprintf("PATH pin failed: %v; Orchestrator shim fallback failed: %v", err, shimErr)
	}
	sessionmanager.AugmentRuntimePATHForLaunchBinary(ctx, env, argv, exec.LookPath, pinnedDir)
	if pinnedDir != "" {
		loginEnv, err := agentlaunch.LoginShellEnv(env["PATH"], os.Getenv, env, l.dataDir)
		if err != nil {
			env[EnvAOCommandWarning] = fmt.Sprintf("login-shell PATH pin failed: %v", err)
		}
		for key, value := range loginEnv {
			env[key] = value
		}
	}
	return env
}

func (l *agentLauncher) workerAccountEnv(ctx context.Context, spec LaunchSpec) (map[string]string, error) {
	if l.accountEnv == nil || spec.WorkerID == "" {
		return nil, nil
	}
	var (
		env map[string]string
		err error
	)
	if spec.ClaudeHistoryDir != "" && spec.Harness == domain.ReviewerClaudeCode {
		if ha, ok := l.accountEnv.(historyAwareReviewerAccountEnv); ok {
			env, err = ha.ReviewerLaunchEnvForHistory(ctx, spec.WorkerID, domain.AgentHarness(spec.Harness), spec.ClaudeHistoryDir)
		} else {
			env, err = l.accountEnv.ReviewerLaunchEnv(ctx, spec.WorkerID, domain.AgentHarness(spec.Harness))
		}
	} else {
		env, err = l.accountEnv.ReviewerLaunchEnv(ctx, spec.WorkerID, domain.AgentHarness(spec.Harness))
	}
	if err != nil {
		return nil, errors.Errorf("read worker account for %s reviewer: %w", spec.Harness, err)
	}
	if spec.ClaudeHistoryDir != "" && spec.Harness == domain.ReviewerClaudeCode && strings.TrimSpace(env["CLAUDE_CONFIG_DIR"]) != "" {
		deviceHome := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR"))
		if deviceHome == "" {
			if home, homeErr := os.UserHomeDir(); homeErr == nil && home != "" {
				deviceHome = filepath.Join(home, ".claude")
			}
		}
		if dir := claudecodeagent.ResolveAutoMemoryDir(deviceHome, env["CLAUDE_CONFIG_DIR"], spec.ProjectPath, spec.WorkspacePath); dir != "" {
			env[claudecodeagent.AutoMemoryDirEnv] = dir
		}
	}
	return env, nil
}

func (l *agentLauncher) ensureAOShimDir() (string, error) {
	if strings.TrimSpace(l.dataDir) == "" {
		return "", errors.Errorf("reviewer Orchestrator shim data directory is required")
	}
	exe, err := l.executable()
	if err != nil {
		return "", errors.Errorf("resolve Orchestrator executable: %w", err)
	}
	if !filepath.IsAbs(exe) {
		exe, err = filepath.Abs(exe)
		if err != nil {
			return "", errors.Errorf("make Orchestrator executable absolute: %w", err)
		}
	}
	shimDir := filepath.Join(l.dataDir, "reviewer-runtime", "bin")
	if err := os.MkdirAll(shimDir, 0o700); err != nil {
		return "", errors.Errorf("create reviewer Orchestrator shim directory: %w", err)
	}
	shimPath := filepath.Join(shimDir, "ao")
	if runtime.GOOS == "windows" {
		shimPath += ".cmd"
	}
	if err := os.WriteFile(shimPath, []byte(aoShimScript(exe)), 0o600); err != nil {
		return "", errors.Errorf("write reviewer Orchestrator shim: %w", err)
	}
	if err := os.Chmod(shimPath, 0o700); err != nil { // #nosec G302 -- the reviewer shim must be executable by the AO user.
		return "", errors.Errorf("mark reviewer Orchestrator shim executable: %w", err)
	}
	return shimDir, nil
}

func aoShimScript(executable string) string {
	if runtime.GOOS == "windows" {
		return "@echo off\r\n\"" + executable + "\" %*\r\n"
	}
	return "#!/bin/sh\nexec " + shellQuote(executable) + ` "$@"` + "\n"
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'"'"'`) + "'"
}

func prependPathDir(dir, path string) string {
	if strings.TrimSpace(path) == "" {
		return dir
	}
	return dir + string(os.PathListSeparator) + path
}

func (l *agentLauncher) Notify(ctx context.Context, handleID string, spec LaunchSpec) error {
	reviewer, ok := l.reviewers.Reviewer(spec.Harness)
	if !ok {
		return errors.Errorf("no reviewer adapter for harness %q", spec.Harness)
	}
	inv, err := l.prepareInvocation(ctx, spec)
	if err != nil {
		return err
	}
	msg, err := reviewer.ReviewMessage(ctx, inv)
	if err != nil {
		return errors.Errorf("reviewer message: %w", err)
	}
	if reviewID, ok := reviewerChatID(handleID); ok && l.chat != nil {
		return l.chat.SendReviewChat(ctx, reviewID, msg, spec.BatchID)
	}
	// A reviewer still starting would run the task before its configuration
	// loads; the pending delivery types it, behind any earlier run's task,
	// once the reviewer is ready.
	if l.pending.enqueue(handleID, taskKey(spec), msg, taskRunIDs(spec)) {
		return nil
	}
	handle := ports.RuntimeHandle{ID: handleID}
	if provider, ok := reviewer.(ports.ReviewerPromptReadinessProvider); ok {
		hints, err := provider.ReviewPromptReadinessHints(ctx)
		if err != nil {
			return errors.Errorf("reviewer prompt readiness: %w", err)
		}
		// An absent startup gate says nothing about the currently selected agent.
		// In particular, an empty deferred gate can expire before Notify arrives.
		if hints.RequireReady && hints.MatchRenderedScreen != nil {
			lock := l.pending.handleLock(handleID)
			lock.Lock()
			defer lock.Unlock()
			if _, err := l.waitForPromptReadiness(ctx, handle, reviewerHandleID(spec.WorkerID), hints, 0); err != nil {
				return errors.Errorf("reviewer prompt readiness: %w", err)
			}
		}
	}
	if err := l.runtime.SendMessage(ctx, handle, msg); err != nil {
		return errors.Errorf("notify reviewer: %w", err)
	}
	return nil
}

func (l *agentLauncher) Alive(ctx context.Context, handleID, launchID string) (bool, error) {
	if handleID == "" {
		return false, nil
	}
	if reviewID, ok := reviewerChatID(handleID); ok && l.chat != nil {
		return l.chat.ReviewChatAlive(reviewID), nil
	}
	if strings.TrimSpace(launchID) != "" {
		handle := ports.RuntimeHandle{ID: handleID}
		ref := ports.SupervisedProcessRef{
			SessionID: domain.SessionID(handleID),
			LaunchID:  launchID,
		}
		tracked, err := l.runtime.HasSupervisedProcessRecord(ctx, handle)
		if err != nil {
			return false, err
		}
		if !tracked {
			if probe, ok := l.runtime.(interface {
				IsUnsupervisedReviewerAlive(context.Context, ports.RuntimeHandle) (bool, error)
			}); ok {
				return probe.IsUnsupervisedReviewerAlive(ctx, handle)
			}
			return l.runtime.IsChildAlive(ctx, handle)
		}
		return l.runtime.IsExactSupervisedProcessAlive(ctx, handle, ref)
	}
	return l.runtime.IsChildAlive(ctx, ports.RuntimeHandle{ID: handleID})
}

func (l *agentLauncher) Reusable(harness domain.ReviewerHarness) bool {
	reviewer, ok := l.reviewers.Reviewer(harness)
	if !ok {
		return false
	}
	policy, ok := reviewer.(ports.ReviewerReusePolicy)
	return !ok || policy.ReviewProcessReusable()
}

type launchPolicyStamp struct {
	LaunchID      string `json:"launchId"`
	PolicyVersion string `json:"policyVersion"`
}

func (l *agentLauncher) PolicyCurrent(ctx context.Context, harness domain.ReviewerHarness, handleID, launchID string) bool {
	reviewer, ok := l.reviewers.Reviewer(harness)
	if !ok {
		return true
	}
	vp, ok := reviewer.(ports.ReviewerPolicyVersion)
	if !ok {
		return true
	}
	want := strings.TrimSpace(vp.ReviewPolicyVersion())
	if want == "" {
		return true
	}
	handleID = strings.TrimSpace(handleID)
	launchID = strings.TrimSpace(launchID)
	if handleID == "" || launchID == "" {
		return false
	}
	stamp, ok := l.readLaunchPolicy(ctx, handleID)
	return ok && stamp.LaunchID == launchID && stamp.PolicyVersion == want
}

func (l *agentLauncher) launchPolicyPath(handleID string) string {
	if strings.TrimSpace(l.dataDir) == "" {
		return ""
	}
	// Native handles contain a colon, which cannot appear in a Windows file name.
	return filepath.Join(l.dataDir, "reviewer-runtime", "launch-policies", url.QueryEscape(handleID)+".json")
}

func (l *agentLauncher) recordLaunchPolicy(ctx context.Context, handleID, launchID, version string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	handleID = strings.TrimSpace(handleID)
	if handleID == "" || launchID == "" {
		return errors.New("missing reviewer handle or launch ID")
	}
	path := l.launchPolicyPath(handleID)
	if path == "" {
		return errors.New("missing reviewer data directory")
	}
	raw, err := json.Marshal(launchPolicyStamp{LaunchID: launchID, PolicyVersion: version})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return harnessendpoint.WriteFileAtomic(path, raw)
}

func (l *agentLauncher) readLaunchPolicy(ctx context.Context, handleID string) (launchPolicyStamp, bool) {
	path := l.launchPolicyPath(handleID)
	if path == "" || ctx.Err() != nil {
		return launchPolicyStamp{}, false
	}
	raw, err := os.ReadFile(path) // #nosec G304 -- path uses the AO data directory and an escaped handle.
	if err != nil {
		return launchPolicyStamp{}, false
	}
	var stamp launchPolicyStamp
	if err := json.Unmarshal(raw, &stamp); err != nil {
		return launchPolicyStamp{}, false
	}
	return stamp, true
}

func (l *agentLauncher) deleteLaunchPolicy(ctx context.Context, handleID string) {
	handleID = strings.TrimSpace(handleID)
	if handleID == "" {
		return
	}
	path := l.launchPolicyPath(handleID)
	if path == "" {
		return
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		slog.WarnContext(ctx, "review: failed to remove launch policy stamp", "handle", handleID, "err", err)
	}
}

// ReportsActivity reports whether the harness's terminal reviewer reliably
// reports activity through hooks, for the review run lifecycle.
func (l *agentLauncher) ReportsActivity(harness domain.ReviewerHarness) bool {
	reviewer, ok := l.reviewers.Reviewer(harness)
	if !ok {
		return false
	}
	hooks, ok := reviewer.(ports.ReviewerActivityHooks)
	return ok && hooks.ReviewActivityHooks()
}

func (l *agentLauncher) Cancel(ctx context.Context, handleID string, harness domain.ReviewerHarness) error {
	if handleID == "" {
		return nil
	}
	if reviewID, ok := reviewerChatID(handleID); ok && l.chat != nil {
		// Stop review cancels the turn, just like Stop in the Chat composer.
		// Keep the controller and conversation usable; Archive owns teardown.
		return l.chat.InterruptReviewChat(ctx, reviewID)
	}
	// Cancelling keeps the pane alive, so a task not yet typed must not be.
	l.pending.drop(handleID)
	reviewer, ok := l.reviewers.Reviewer(harness)
	if !ok {
		return errors.Errorf("no reviewer adapter for harness %q", harness)
	}
	canceller, ok := reviewer.(ports.ReviewerCanceller)
	if !ok {
		return errors.Errorf("reviewer adapter %q does not support cancellation", harness)
	}
	spec, err := canceller.ReviewCancel(ctx)
	if err != nil {
		return errors.Errorf("reviewer cancel: %w", err)
	}
	switch spec.Mode {
	case ports.ReviewCancelMessage:
		message := strings.TrimSpace(spec.Message)
		if message == "" {
			return errors.Errorf("reviewer adapter %q returned empty cancel message", harness)
		}
		return l.runtime.SendMessage(ctx, ports.RuntimeHandle{ID: handleID}, message)
	case ports.ReviewCancelInput:
		inputs := spec.Inputs
		if len(inputs) == 0 && spec.Input != "" {
			inputs = []string{spec.Input}
		}
		if len(inputs) == 0 {
			return errors.Errorf("reviewer adapter %q returned empty cancel input", harness)
		}
		for i, input := range inputs {
			if input == "" {
				return errors.Errorf("reviewer adapter %q returned empty cancel input", harness)
			}
			if err := l.runtime.SendInput(ctx, ports.RuntimeHandle{ID: handleID}, input); err != nil {
				return err
			}
			if i < len(inputs)-1 && spec.InputDelay > 0 {
				timer := time.NewTimer(spec.InputDelay)
				select {
				case <-ctx.Done():
					timer.Stop()
					return ctx.Err()
				case <-timer.C:
				}
			}
		}
		return nil
	case ports.ReviewCancelInterrupt:
		interrupts := spec.Interrupts
		if interrupts <= 0 {
			interrupts = 1
		}
		for i := 0; i < interrupts; i++ {
			if err := l.runtime.Interrupt(ctx, ports.RuntimeHandle{ID: handleID}); err != nil {
				return err
			}
			if i < interrupts-1 {
				timer := time.NewTimer(cancelInterruptDelay)
				select {
				case <-ctx.Done():
					timer.Stop()
					return ctx.Err()
				case <-timer.C:
				}
			}
		}
		return nil
	default:
		return errors.Errorf("reviewer adapter %q returned unsupported cancel mode %q", harness, spec.Mode)
	}
}

func (l *agentLauncher) Destroy(ctx context.Context, handleID string) error {
	if handleID == "" {
		return nil
	}
	if reviewID, ok := reviewerChatID(handleID); ok && l.chat != nil {
		return l.chat.StopReviewChat(ctx, reviewID)
	}
	l.pending.drop(handleID)
	if err := l.runtime.Destroy(ctx, ports.RuntimeHandle{ID: handleID}); err != nil {
		return err
	}
	l.deleteLaunchPolicy(ctx, handleID)
	return nil
}

func reviewerChatID(handleID string) (string, bool) {
	id, ok := strings.CutPrefix(handleID, reviewerChatHandlePrefix)
	return id, ok && strings.TrimSpace(id) != ""
}

// BatchMessageID ties a dispatched reviewer Chat turn to its durable review runs.
func BatchMessageID(batchID string) string {
	if batchID == "" {
		return ""
	}
	return "review-batch:" + batchID
}

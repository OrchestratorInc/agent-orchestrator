package codexappserver

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	codexagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/backgroundtasks"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/forgecli"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver/codexproto"
)

// clientName identifies AO to the provider. It shows up in the app-server's
// reported user agent, which makes a stray process attributable.
const (
	clientName    = "agent-orchestrator"
	clientTitle   = "Agent Orchestrator"
	clientVersion = "0.1.0"
	// This is the oldest Codex build whose complete Chat surface AO exercised:
	// thread start/resume, turn start/interrupt, approvals, and every advertised
	// extension. initialize plus model/list alone cannot prove those mutating
	// methods without creating provider state during preflight.
	minimumCodexVersion = "0.146.0"
	// 0.163 has async_compaction but panics when a background summary fails.
	asyncCompactionCodexVersion = "0.164.0"
)

// handshakeTimeout bounds initialize and thread open. These are local IPC calls
// that normally settle in well under a second.
const handshakeTimeout = 60 * time.Second

// sandboxProbeTimeout bounds the probe's command/exec call. A host that denies
// the sandbox fails this command almost immediately; the timeout only exists
// so a wedged provider cannot hold the review trigger open. It deliberately
// does not cover spawning app-server and the initialize handshake, which keep
// their usual handshakeTimeout so a slow cold start is not mistaken for a
// broken sandbox.
const sandboxProbeTimeout = 20 * time.Second

// sandboxProbeExecTimeoutMs is the timeoutMs the probe asks Codex to enforce
// on the no-op command itself.
const sandboxProbeExecTimeoutMs = 10_000

// codexExecTimeoutExitCode is the exit code Codex's command/exec reports when
// it kills a command for exceeding timeoutMs (the shell convention used by
// timeout(1)). The probe's no-op cannot exit 124 on its own.
const codexExecTimeoutExitCode = 124

// codexPlugin is the subset of AO's existing Codex agent plugin that the Chat
// driver reuses. Binary resolution and local auth probing already live there and
// must not be reimplemented: a second copy would drift from what TUI sessions do.
type codexPlugin interface {
	ResolveBinary(ctx context.Context) (string, error)
}

// process is a running app-server, abstracted so tests can substitute pipes for
// a child process.
type process struct {
	stdin  io.WriteCloser
	stdout io.Reader
	// reconnected means the provider process and initialized protocol connection
	// survived a prior daemon. The replacement must not initialize/resume it a
	// second time.
	reconnected       bool
	nextRequestID     int64
	aoMCPURL          string
	activeTurn        bool
	activeTurnThreads []string
	hasDetachedReplay bool
	// stop releases the process. It must be safe to call more than once.
	stop func() error
	// terminate destroys a persistent host for explicit session shutdown.
	terminate func() error
	host      *HostOptions
}

// spawnFunc launches an app-server. Injected so tests never exec anything.
type spawnFunc func(ctx context.Context, bin, workdir string, env []string) (*process, error)

type versionProbeFunc func(context.Context, string) (string, error)
type persistentConnectFunc func(context.Context, persistenthost.Config) (*persistenthost.Transport, error)

// Driver opens Codex conversations over `codex app-server`.
type Driver struct {
	plugin         codexPlugin
	log            *slog.Logger
	spawn          spawnFunc
	versionProbe   versionProbeFunc
	persistent     bool
	connectHost    persistentConnectFunc
	onConversation func(*conversation)
	host           *HostOptions
	gitHubToken    func(ctx context.Context, env []string) (string, error)
	// asyncCompaction reports whether the last Codex that named its version can
	// compact in the background.
	asyncCompaction atomic.Bool
}

// New builds a Chat driver over the existing Codex agent plugin.
func New(plugin codexPlugin, log *slog.Logger) *Driver {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	d := &Driver{
		plugin: plugin, log: log, spawn: spawnAppServer,
		versionProbe: installedCodexVersion, persistent: true, connectHost: persistenthost.ConnectOrStart,
	}
	if runtime.GOOS == "windows" {
		d.gitHubToken = gitHubCLIToken
	}
	return d
}

var _ ports.ChatDriver = (*Driver)(nil)

// Harness reports which agent this driver serves.
func (d *Driver) Harness() domain.AgentHarness { return domain.HarnessCodex }

// capabilities is what a Codex app-server of a supported version provides.
func capabilities() ports.ChatCapabilities {
	return ports.ChatCapabilities{
		ports.ChatCapabilityStreaming:   true,
		ports.ChatCapabilityTools:       true,
		ports.ChatCapabilityApprovals:   true,
		ports.ChatCapabilityInterrupt:   true,
		ports.ChatCapabilityResume:      true,
		ports.ChatCapabilityHistory:     true,
		ports.ChatCapabilityUsage:       true,
		ports.ChatCapabilityDiffs:       true,
		ports.ChatCapabilityPlans:       true,
		ports.ChatCapabilityPlanMode:    true,
		ports.ChatCapabilityInteractive: true,
		ports.ChatCapabilityElicitation: true,
		ports.ChatCapabilityModels:      true,
		// The account's quota position is both pushed (account/rateLimits/updated)
		// and readable on demand (account/rateLimits/read), verified against a live
		// account.
		ports.ChatCapabilityRateLimits: true,
		// Without this a long conversation eventually cannot accept another turn at
		// all: every turn re-sends the history, so context fills on its own and the
		// only way back is to summarize what is already there.
		ports.ChatCapabilityCompaction: true,
		// History operations, all three exercised against a live app-server. Rollback
		// is advertised despite thread/rollback carrying a DEPRECATED annotation:
		// what the installed provider does is the only honest answer, and gating the
		// feature off while the call still works would take undo away for no reason.
		ports.ChatCapabilityRollback: true,
		ports.ChatCapabilityFork:     true,
		ports.ChatCapabilityRename:   true,
		ports.ChatCapabilitySkills:   true,
		ports.ChatCapabilityImages:   true,
		// config/mcpServer/reload plus the status inventory read after it, both
		// exercised against a live app-server.
		ports.ChatCapabilityMCPReload: true,
		ports.ChatCapabilityMCPSignIn: true,
		// Guidance into a turn already in flight, over turn/steer. Advertised only
		// after being driven against a live app-server (TestLiveSteerKeepsTheTurnAndItsWork
		// on codex-cli 0.146.0): the steered turn kept its id, emitted one
		// turn/started and one turn/completed, settled `completed` rather than
		// interrupted, and followed the correction. Strictly better than
		// interrupt-and-resend, which throws the turn's context and in-flight work
		// away.
		ports.ChatCapabilitySteer: true,
	}
}

// Probe reports what this install can do without creating a conversation, so an
// unsupported request can be refused before AO commits a session or worktree.
func (d *Driver) Probe(ctx context.Context) (ports.ChatCapabilities, error) {
	bin, err := d.plugin.ResolveBinary(ctx)
	if err != nil {
		return nil, errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
	}

	// Authentication is owned by the daemon's active-account readiness check.
	// Probing the ambient device home here would reject a valid AO account (or
	// admit a different device account) before the managed runtime is launched.
	versionProbe := d.versionProbe
	if versionProbe == nil {
		versionProbe = installedCodexVersion
	}
	versionCtx, versionCancel := context.WithTimeout(ctx, 5*time.Second)
	versionOutput, versionErr := versionProbe(versionCtx, bin)
	versionCancel()
	if versionErr != nil {
		return nil, errors.Errorf("%w: read Codex version: %w", ports.ErrChatDriverIncompatible, versionErr)
	}
	installed, ok := parseCodexVersion(versionOutput)
	if !ok {
		return nil, errors.Errorf("%w: unrecognized Codex version %q (Orchestrator requires %s or newer)",
			ports.ErrChatDriverIncompatible, strings.TrimSpace(versionOutput), minimumCodexVersion)
	}
	minimum, _ := parseCodexVersion(minimumCodexVersion)
	if installed.less(minimum) {
		return nil, errors.WithStack(&ports.ChatAgentVersionError{
			Harness: domain.HarnessCodex, Product: "Codex", Installed: installed.String(), Minimum: minimumCodexVersion,
		})
	}

	// Binary presence is not protocol compatibility. Complete the same initialize
	// handshake a real controller uses, then exercise model/list: it is part of
	// the surface AO advertises and a harmless read that catches older app-server
	// builds before a session row or worktree exists.
	workdir, err := os.Getwd()
	if err != nil || !filepath.IsAbs(workdir) {
		workdir = os.TempDir()
	}
	probeCtx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	conv, err := d.connect(probeCtx, workdir, nil, "")
	if err != nil {
		return nil, err
	}
	defer func() { _ = conv.Close() }()
	var models struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := conv.conn.request(probeCtx, "model/list", map[string]any{}, &models); err != nil {
		return nil, errors.Errorf("%w: model/list: %w", ports.ErrChatDriverIncompatible, err)
	}

	return capabilities(), nil
}

// ProbeSandbox proves the read-only sandbox a reviewer runs in can start on
// this host.
//
// Reviewers cannot fall back to a looser posture: approvals are disabled and
// every read and every submit is a sandboxed shell command. A host whose
// seccomp, AppArmor, or user-namespace policy denies the sandbox (the reported
// symptom is `bwrap: setting up uid map: Permission denied`) would otherwise
// spend a whole model turn on commands that never start, then report only
// "reviewer Chat turn ended without submitting a result".
func (d *Driver) ProbeSandbox(ctx context.Context, cfg ports.ChatSandboxProbeConfig) error {
	workdir := strings.TrimSpace(cfg.WorkspacePath)
	if !filepath.IsAbs(workdir) {
		workdir = ""
	}
	if workdir == "" {
		workdir = os.TempDir()
	}
	conv, err := d.connect(ctx, workdir, nil, "")
	if err != nil {
		return err
	}
	defer func() { _ = conv.Close() }()

	var resp struct {
		ExitCode int64  `json:"exitCode"`
		Stdout   string `json:"stdout"`
		Stderr   string `json:"stderr"`
	}
	params := map[string]any{
		"command": sandboxProbeCommand(),
		"cwd":     workdir,
		// Match the reviewer turn's policy exactly (applyTurnSettings with
		// readOnly and network left on). On Linux, networkAccess=false makes
		// Codex add network isolation to the sandbox setup, so probing without
		// network would exercise a different sandbox from the one the reviewer
		// actually gets.
		"sandboxPolicy": map[string]any{"type": "readOnly", "networkAccess": true},
		"timeoutMs":     int64(sandboxProbeExecTimeoutMs),
	}
	probeCtx, cancel := context.WithTimeout(ctx, sandboxProbeTimeout)
	defer cancel()
	if err := conv.conn.request(probeCtx, "command/exec", params, &resp); err != nil {
		var refused *rpcError
		if !errors.As(err, &refused) {
			// A timeout or a dropped connection says nothing about the
			// sandbox, so it is reported as the probe failure it is.
			return errors.Errorf("sandbox probe: %w", err)
		}
		switch refused.Code {
		case -32601, -32602:
			// The provider predates command/exec (-32601) or rejects this
			// request shape (-32602, e.g. SandboxPolicy drift in another Codex
			// version). Either way the probe cannot answer, so the launch is
			// left as it was rather than blocked on an unsupported preflight.
			return nil
		}
		return errors.Errorf("%w: %w", ports.ErrChatSandboxUnavailable, err)
	}
	if resp.ExitCode == codexExecTimeoutExitCode {
		// Codex hit its own timeoutMs before the no-op finished. Like a caller
		// timeout, that says nothing about whether the sandbox can start.
		return errors.Errorf("sandbox probe: provider timed out after %dms: %w", sandboxProbeExecTimeoutMs, context.DeadlineExceeded)
	}
	if resp.ExitCode != 0 {
		return errors.Errorf("%w: %s", ports.ErrChatSandboxUnavailable, sandboxProbeFailure(resp.ExitCode, resp.Stdout, resp.Stderr))
	}
	return nil
}

// sandboxProbeCommand is a no-op that still has to be spawned inside the
// provider sandbox. Setup failures happen before it runs, which is the point.
func sandboxProbeCommand() []string {
	if runtime.GOOS == "windows" {
		return []string{"cmd.exe", "/c", "exit", "0"}
	}
	return []string{"/bin/sh", "-c", "exit 0"}
}

func sandboxProbeFailure(exitCode int64, stdout, stderr string) string {
	output := strings.TrimSpace(stderr)
	if output == "" {
		output = strings.TrimSpace(stdout)
	}
	if len(output) > 500 {
		output = output[:500] + "..."
	}
	if output == "" {
		return fmt.Sprintf("probe command exited %d", exitCode)
	}
	return fmt.Sprintf("probe command exited %d: %s", exitCode, output)
}

// DiscoverModels reads the account's current provider catalog without opening
// a Codex thread. The caller supplies the same project directory and environment
// overlay used for a normal launch so project-scoped Codex configuration applies.
func (d *Driver) DiscoverModels(ctx context.Context, workdir string, env map[string]string) ([]ports.ChatModel, error) {
	if !filepath.IsAbs(workdir) {
		var err error
		workdir, err = os.Getwd()
		if err != nil || !filepath.IsAbs(workdir) {
			workdir = os.TempDir()
		}
	}
	conv, err := d.connect(ctx, workdir, env, "")
	if err != nil {
		return nil, err
	}
	defer func() { _ = conv.Close() }()
	return listModels(ctx, conv.conn)
}

type codexVersion [3]int

var codexVersionPattern = regexp.MustCompile(`\b(\d+)\.(\d+)\.(\d+)\b`)

func parseCodexVersion(output string) (codexVersion, bool) {
	match := codexVersionPattern.FindStringSubmatch(output)
	if len(match) != 4 {
		return codexVersion{}, false
	}
	var version codexVersion
	for i := range version {
		value, err := strconv.Atoi(match[i+1])
		if err != nil {
			return codexVersion{}, false
		}
		version[i] = value
	}
	return version, true
}

func (v codexVersion) less(other codexVersion) bool {
	for i := range v {
		if v[i] != other[i] {
			return v[i] < other[i]
		}
	}
	return false
}

func (v codexVersion) String() string {
	return fmt.Sprintf("%d.%d.%d", v[0], v[1], v[2])
}

func installedCodexVersion(ctx context.Context, bin string) (string, error) {
	cmd := aoprocess.CommandContext(ctx, bin, "--version")
	cmd.Env = codexProcessEnv(ctx, bin, nil)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return "", err
	}
	return string(output), nil
}

// Start opens a new Codex thread in the session worktree.
func (d *Driver) Start(ctx context.Context, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	if !cfg.ProviderIDsScoped {
		cfg.ProviderScopeID = ""
	}
	if !filepath.IsAbs(cfg.WorkspacePath) {
		// app-server resolves a relative cwd against its own process directory,
		// which would silently put the agent in the wrong tree.
		return nil, errors.Errorf("workspace path must be absolute, got %q", cfg.WorkspacePath)
	}

	conv, reconnected, err := d.connectSession(
		ctx, cfg.SessionID, cfg.DataDir, cfg.WorkspacePath, cfg.Env, cfg.PrepareEnv, cfg.ProviderScopeID,
		false, !cfg.Ephemeral && !cfg.ReadOnly && cfg.SkillSessionID == "",
	)
	if err != nil {
		return nil, err
	}
	if reconnected {
		// A fresh-start request colliding with a surviving host is a durable-state
		// mismatch, not permission to destroy a provider that may still be working.
		_ = conv.Close()
		return nil, errors.New("persistent chat host already owns a provider conversation for a fresh session")
	}
	if d.host != nil && d.host.ResolveModel != nil {
		cfg.Model, err = d.host.ResolveModel(ctx, conv.conn, cfg.Model)
		if err != nil {
			_ = conv.Close()
			return nil, err
		}
	}

	d.addSkillRoots(ctx, conv, cfg.DataDir, ports.SkillsOf(cfg.SessionID, cfg.SkillSessionID))
	policy, sandbox, reviewer := launchApprovalSettings(cfg.Permissions, cfg.ReadOnly, cfg.NoFileEdits)
	conv.readOnly = cfg.ReadOnly
	conv.noFileEdits = cfg.NoFileEdits
	conv.writableDir = writableDir(cfg.NoFileEdits, cfg.DataDir, cfg.SessionID, cfg.SkillSessionID)
	conv.disableNetwork = cfg.DisableNetwork
	conv.writableRoots = append([]string(nil), cfg.AdditionalDirectories...)
	conv.launchMode = cfg.Permissions
	params := map[string]any{
		"cwd":               cfg.WorkspacePath,
		"approvalPolicy":    policy,
		"approvalsReviewer": reviewer,
		"sandbox":           sandbox,
	}
	if cfg.Ephemeral {
		params["ephemeral"] = true
	}
	if cfg.Model != "" {
		params["model"] = cfg.Model
	}
	d.addGitHubLogin(ctx, conv)
	// thread/start has no top-level effort field either; carry the durable AO
	// choice as a config override like thread/resume does, so a fresh thread
	// does not silently fall back to the provider default.
	if config := conv.threadConfig(cfg.Effort, cfg.MCPServers); len(config) > 0 {
		params["config"] = config
	}
	if cfg.SystemPrompt != "" {
		params["developerInstructions"] = cfg.SystemPrompt
	}

	var resp struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort"`
	}
	openCtx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	if err := conv.conn.request(openCtx, "thread/start", params, &resp); err != nil {
		_ = conv.Terminate()
		return nil, errors.Errorf("thread/start: %w", err)
	}
	if resp.Thread.ID == "" {
		_ = conv.Terminate()
		return nil, errors.New("thread/start returned no thread id")
	}

	conv.start(resp.Thread.ID, resp.Model, resp.ReasoningEffort)
	return conv, nil
}

// addSkillRoots gives a new app-server the session's bridged skills. The roots
// last as long as the process, so a reconnect to a live one keeps them. A Codex
// without the method, or that refuses it, runs without the skills.
func (d *Driver) addSkillRoots(ctx context.Context, conv *conversation, dataDir string, sessionID domain.SessionID) {
	roots := codexagent.SkillRoots(dataDir, string(sessionID))
	if len(roots) == 0 {
		return
	}
	requestCtx, cancel := context.WithTimeout(ctx, skillRootsTimeout)
	defer cancel()
	if err := conv.conn.request(requestCtx, codexproto.MethodSkillsExtraRootsSet, map[string]any{"extraRoots": roots}, nil); err != nil {
		d.log.Warn("codex: bridged skills not added", "sessionID", sessionID, "error", err)
	}
}

// skillRootsTimeout bounds how long a session start waits for Codex to take the
// bridged skills.
const skillRootsTimeout = 5 * time.Second

// Reconnect attaches to a surviving provider without launching a replacement.
func (d *Driver) Reconnect(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	cfg.ReconnectOnly = true
	return d.Resume(ctx, cfg)
}

// Resume reattaches to a stored Codex thread after a daemon or app-server
// restart. A thread that is still running is rejoined rather than restarted.
func (d *Driver) Resume(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	if !cfg.ProviderIDsScoped {
		cfg.ProviderScopeID = ""
	}
	if cfg.ProviderConversationID == "" {
		return nil, errors.Errorf("%w: no stored thread id", ports.ErrChatResumeFailed)
	}
	if !filepath.IsAbs(cfg.WorkspacePath) {
		return nil, errors.Errorf("workspace path must be absolute, got %q", cfg.WorkspacePath)
	}

	conv, reconnected, err := d.connectSession(
		ctx, cfg.SessionID, cfg.DataDir, cfg.WorkspacePath, cfg.Env, cfg.PrepareEnv, cfg.ProviderScopeID,
		cfg.ReconnectOnly, !cfg.ReadOnly && cfg.SkillSessionID == "",
	)
	if err != nil {
		return nil, err
	}
	desiredAOMCPURL := aoHTTPMCPURL(cfg.MCPServers)
	staleAOMCP := reconnected && conv.proc.aoMCPURL != "" && conv.proc.aoMCPURL != desiredAOMCPURL
	hasActiveTurn := conv.proc.activeTurn || len(conv.proc.activeTurnThreads) > 0 || conv.proc.hasDetachedReplay
	if staleAOMCP && !hasActiveTurn {
		conv.readOnly = cfg.ReadOnly
		conv.noFileEdits = cfg.NoFileEdits
		conv.writableDir = writableDir(cfg.NoFileEdits, cfg.DataDir, cfg.SessionID, cfg.SkillSessionID)
		conv.launchMode = cfg.Permissions
		conv.mu.Lock()
		conv.threadID = cfg.ProviderConversationID
		conv.mu.Unlock()
		canHibernate, checkErr := conv.CanHibernate(ctx)
		if checkErr != nil {
			d.log.Warn("codex: background work check inconclusive before stale AO MCP retirement; keeping host live",
				"sessionID", cfg.SessionID, "error", checkErr)
		}
		if checkErr == nil && canHibernate {
			if err := conv.Terminate(); err != nil {
				return nil, errors.Errorf("%w: stop Codex host with stale AO MCP endpoint: %w", ports.ErrChatRecoveryInconclusive, err)
			}
			if cfg.ReconnectOnly {
				return nil, errors.Errorf("%w: %w", ports.ErrChatHostNotRunning, ports.ErrChatLaunchChanged)
			}
			conv, reconnected, err = d.connectSession(
				ctx, cfg.SessionID, cfg.DataDir, cfg.WorkspacePath, cfg.Env, cfg.PrepareEnv, cfg.ProviderScopeID,
				false, !cfg.ReadOnly && cfg.SkillSessionID == "",
			)
			if err != nil {
				return nil, err
			}
			if reconnected {
				_ = conv.Close()
				return nil, errors.Errorf("%w: Codex host reattached unexpectedly after stale AO MCP shutdown", ports.ErrChatRecoveryInconclusive)
			}
			staleAOMCP = false
		}
	}
	if reconnected {
		// The host preserved the already-initialized app-server connection and its
		// loaded thread. Host replay bridges output and unresolved server requests
		// across the daemon detach without waiting for the active turn to settle.
		conv.readOnly = cfg.ReadOnly
		conv.noFileEdits = cfg.NoFileEdits
		conv.writableDir = writableDir(cfg.NoFileEdits, cfg.DataDir, cfg.SessionID, cfg.SkillSessionID)
		conv.launchMode = cfg.Permissions
		conv.disableNetwork = cfg.DisableNetwork
		conv.writableRoots = append([]string(nil), cfg.AdditionalDirectories...)
		conv.staleAOMCP = staleAOMCP
		var recoveredActive map[string]struct{}
		for _, threadID := range conv.proc.activeTurnThreads {
			if threadID == "" {
				continue
			}
			if recoveredActive == nil {
				recoveredActive = make(map[string]struct{}, len(conv.proc.activeTurnThreads))
			}
			recoveredActive[threadID] = struct{}{}
		}
		conv.reconnectedActiveThreads = recoveredActive
		conv.reconnectedBusy = len(recoveredActive) == 0 && conv.proc.activeTurn
		// Neither the tier nor the collaboration mode the thread was left on is
		// known; the next turn states both.
		conv.tierUnknown, conv.planUnknown = true, true
		conv.backgroundHistoryPending = true
		conv.start(cfg.ProviderConversationID, cfg.Model, cfg.Effort)
		return conv, nil
	}

	if d.host != nil && d.host.ResolveModel != nil {
		cfg.Model, err = d.host.ResolveModel(ctx, conv.conn, cfg.Model)
		if err != nil {
			_ = conv.Close()
			return nil, err
		}
	}
	d.addSkillRoots(ctx, conv, cfg.DataDir, ports.SkillsOf(cfg.SessionID, cfg.SkillSessionID))
	policy, sandbox, reviewer := launchApprovalSettings(cfg.Permissions, cfg.ReadOnly, cfg.NoFileEdits)
	conv.readOnly = cfg.ReadOnly
	conv.noFileEdits = cfg.NoFileEdits
	conv.writableDir = writableDir(cfg.NoFileEdits, cfg.DataDir, cfg.SessionID, cfg.SkillSessionID)
	conv.launchMode = cfg.Permissions
	conv.disableNetwork = cfg.DisableNetwork
	conv.writableRoots = append([]string(nil), cfg.AdditionalDirectories...)
	params := map[string]any{
		"threadId":          cfg.ProviderConversationID,
		"cwd":               cfg.WorkspacePath,
		"approvalPolicy":    policy,
		"approvalsReviewer": reviewer,
		"sandbox":           sandbox,
	}
	if cfg.Model != "" {
		params["model"] = cfg.Model
	}
	d.addGitHubLogin(ctx, conv)
	// thread/resume has no top-level effort field. Codex exposes persistent
	// reasoning effort as a config override, so carry the durable AO choice into
	// the resumed thread instead of silently falling back to the provider default.
	if config := conv.threadConfig(cfg.Effort, cfg.MCPServers); len(config) > 0 {
		params["config"] = config
	}
	// Developer instructions are launch context, not durable conversation
	// history. Reapply AO's current standing role when app-server reconstructs a
	// native thread, just as the TUI adapter does with its resume command.
	if cfg.SystemPrompt != "" {
		params["developerInstructions"] = cfg.SystemPrompt
	}
	resumeTimeout := handshakeTimeout
	if d.host != nil && d.host.ResumeTimeout > 0 {
		resumeTimeout = d.host.ResumeTimeout
	}
	if d.host != nil && d.host.ExcludeResumeHistory && !cfg.RequireHistory {
		params["excludeTurns"] = true
	}
	resumeCtx, cancel := context.WithTimeout(ctx, resumeTimeout)
	defer cancel()
	var resp struct {
		Model           string  `json:"model"`
		ReasoningEffort string  `json:"reasoningEffort"`
		ServiceTier     *string `json:"serviceTier"`
	}
	err = conv.conn.request(resumeCtx, "thread/resume", params, &resp)
	if err != nil && cfg.FreshIfMissing && codexThreadMissing(err) {
		// The caller proved the thread never had a turn (a switch target that
		// had not answered), so Codex never saved it: a new thread loses nothing.
		delete(params, "threadId")
		var started struct {
			Thread struct {
				ID string `json:"id"`
			} `json:"thread"`
			Model           string `json:"model"`
			ReasoningEffort string `json:"reasoningEffort"`
		}
		if err = conv.conn.request(resumeCtx, "thread/start", params, &started); err == nil && started.Thread.ID == "" {
			err = errors.New("thread/start returned no thread id")
		}
		if err != nil {
			_ = conv.Terminate()
			return nil, errors.Errorf("%w: start in place of a missing thread: %w", ports.ErrChatResumeFailed, err)
		}
		conv.start(started.Thread.ID, started.Model, started.ReasoningEffort)
		return conv, nil
	}
	if err != nil {
		_ = conv.Terminate()
		// Otherwise not falling back to thread/start: silently opening a new
		// conversation would present unrelated history as continuous.
		var rpcErr *rpcError
		if errors.As(err, &rpcErr) && rpcErr.Code == -32600 &&
			rpcErr.Message == "thread "+cfg.ProviderConversationID+" already has an active writer" {
			return nil, errors.Errorf("%w: %w", ports.ErrSessionOpenElsewhere, err)
		}
		return nil, errors.Errorf("%w: %w", ports.ErrChatResumeFailed, err)
	}

	// A tier sticks to the thread. One AO left it on is undone by the first turn
	// here; one the user configured is theirs, as on a new thread.
	conv.fastTier = resp.ServiceTier != nil && conv.configuredServiceTier(ctx) == ""
	// thread/resume does not report the collaboration mode, and Plan sticks to
	// the thread across a restart, so the next turn states it.
	conv.planUnknown = true
	conv.start(cfg.ProviderConversationID, resp.Model, resp.ReasoningEffort)
	return conv, nil
}

// codexThreadMissing reports a thread/resume refused because Codex has no
// saved thread under that id: none at all, or the empty rollout a thread that
// never had a turn leaves behind ("rollout at … is empty").
func codexThreadMissing(err error) bool {
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "no rollout found") ||
		strings.Contains(message, "thread not found") ||
		(strings.Contains(message, "rollout") && strings.Contains(message, "is empty"))
}

// aoToolTimeoutSec is past browser_run's 10-minute deadline, the longest of
// the ao tools, so the daemon's own answer reaches the agent first.
const aoToolTimeoutSec = 630

// threadConfig is the config override sent with thread/start and
// thread/resume. Codex layers it above config.toml for this thread only.
//
// AO's own "ao" server (html_preview, html_render) is pre-approved, so its
// tools raise no mcpServer/elicitation/request.
// Verified live on codex-cli 0.160.1: a tool not marked read-only raised that
// request under on-request and was refused under never/read-only, and
// default_tools_approval_mode "approve" removed both.
//
// Codex gives an MCP tool call 60 s by default, under a computer-use
// run_steps batch, which may run the driver's full 60 s before its report and
// closing read; the daemon allows that call two minutes.
func (c *conversation) effectiveBrowserCapability() string {
	if c.browserCapability != "" {
		return c.browserCapability
	}
	return c.shellEnv["AO_BROWSER_CAPABILITY"]
}

func isSideAOMCPURL(rawURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	return strings.HasPrefix(parsed.Path, "/mcp/side/")
}

func aoHTTPMCPURL(servers []ports.ChatMCPServerConfig) string {
	for _, server := range servers {
		if strings.TrimSpace(server.Name) == "ao" && strings.EqualFold(strings.TrimSpace(server.Type), "http") {
			return strings.TrimSpace(server.URL)
		}
	}
	return ""
}

func (c *conversation) threadConfig(effort string, servers []ports.ChatMCPServerConfig) map[string]any {
	config := map[string]any{}
	if c.noFileEdits && c.host != nil && c.host.RestrictConnectors {
		config["apps"] = map[string]any{
			"connector_76869538009648d5b282a4bb21c3d157": map[string]any{"enabled": false},
			"templated_apps_GitHubEnterprise":            map[string]any{"enabled": false},
		}
	}
	if c.asyncCompaction {
		// Codex then writes the compaction summary while the turn keeps running.
		config["features.async_compaction"] = true
	}
	for key, value := range c.shellEnv {
		config["shell_environment_policy.set."+key] = value
	}
	if effort != "" {
		config["model_reasoning_effort"] = effort
	}
	if len(servers) == 0 {
		return config
	}
	mcpServers := make(map[string]any, len(servers))
	for _, server := range servers {
		entry := map[string]any{}
		if server.Name == "ao" {
			entry["default_tools_approval_mode"] = "approve"
			entry["tool_timeout_sec"] = aoToolTimeoutSec
			if server.Type == "http" {
				if capability := c.effectiveBrowserCapability(); capability != "" && !isSideAOMCPURL(server.URL) {
					server.Headers = maps.Clone(server.Headers)
					if server.Headers == nil {
						server.Headers = map[string]string{}
					}
					server.Headers["X-AO-Browser-Capability"] = capability
				}
			} else if server.Env["AO_SESSION_ID"] != "" {
				entry["env_vars"] = []string{"AO_BROWSER_CAPABILITY", "AO_AGENT_BROWSER_URL"}
				if capability := c.shellEnv["AO_BROWSER_CAPABILITY"]; capability != "" {
					server.Env = maps.Clone(server.Env)
					server.Env["AO_BROWSER_CAPABILITY"] = capability
				}
			}
		}
		if server.Type == "http" {
			entry["url"] = server.URL
			if len(server.Headers) > 0 {
				entry["http_headers"] = server.Headers
			}
		} else {
			entry["command"] = server.Command
			if len(server.Args) > 0 {
				entry["args"] = server.Args
			}
			if len(server.Env) > 0 {
				entry["env"] = server.Env
			}
		}
		mcpServers[server.Name] = entry
	}
	config["mcp_servers"] = mcpServers
	return config
}

const gitHubTokenTimeout = 10 * time.Second

// Codex's Windows sandbox runs commands as another Windows user, who cannot read the user's gh login.
func (d *Driver) addGitHubLogin(ctx context.Context, conv *conversation) {
	if d.gitHubToken == nil || d.host != nil || !conv.noFileEdits || conv.readOnly || conv.disableNetwork {
		return
	}
	token, err := d.gitHubToken(ctx, conv.launchEnv)
	if err != nil || token == "" {
		d.log.Warn("no GitHub CLI login to give the sandboxed orchestrator", "error", err)
		return
	}
	shellEnv := maps.Clone(conv.shellEnv)
	if shellEnv == nil {
		shellEnv = map[string]string{}
	}
	shellEnv["GH_TOKEN"] = token
	conv.shellEnv = shellEnv
}

func gitHubCLIToken(ctx context.Context, env []string) (string, error) {
	path, err := forgecli.LookPath(ctx, "gh")
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, gitHubTokenTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, path, "auth", "token", "--hostname", "github.com")
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// connect spawns app-server and completes the initialize handshake.
func (d *Driver) connect(ctx context.Context, workdir string, env map[string]string, providerScopeID string) (*conversation, error) {
	bin, err := d.plugin.ResolveBinary(ctx)
	if err != nil {
		return nil, errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
	}

	proc, err := d.spawn(ctx, bin, workdir, codexProcessEnv(ctx, bin, env))
	if err != nil {
		return nil, errors.Errorf("%w: launch app-server: %w", ports.ErrChatDriverUnavailable, err)
	}

	proc.host = d.host
	conv := newConversation(proc, d.log, providerScopeID)
	if d.onConversation != nil {
		d.onConversation(conv)
	}
	conv.codexHome = env["CODEX_HOME"]
	if d.host != nil {
		conv.workspace = workdir
	}
	conv.browserCapability = env["AO_BROWSER_CAPABILITY"]
	if err := d.initialize(ctx, conv); err != nil {
		_ = conv.Close()
		return nil, err
	}
	if d.host != nil && d.host.PrepareConnection != nil {
		if err := d.host.PrepareConnection(ctx, conv.conn); err != nil {
			_ = conv.Close()
			return nil, err
		}
	}
	return conv, nil
}

func (d *Driver) connectSession(
	ctx context.Context,
	sessionID domain.SessionID,
	dataDir, workdir string,
	env map[string]string,
	prepareEnv func(context.Context) (map[string]string, error),
	providerScopeID string,
	reconnectOnly, share bool,
) (*conversation, bool, error) {
	// Injected driver tests intentionally retain the direct pipe launcher. The
	// shipped driver uses spawnAppServer and therefore the persistent host.
	if !d.persistent {
		if reconnectOnly {
			return nil, false, ports.ErrChatHostNotRunning
		}
		if prepareEnv != nil {
			var err error
			env, err = prepareEnv(ctx)
			if err != nil {
				return nil, false, err
			}
		}
		conv, err := d.connect(ctx, workdir, env, providerScopeID)
		if conv != nil {
			conv.backgroundObserved.SessionID = string(sessionID)
			conv.backgroundObserved.Store = backgroundtasks.NewFileStore(dataDir)
			conv.backgroundObserved.Log = d.log
		}
		return conv, false, err
	}
	var bin string
	if !reconnectOnly {
		var err error
		bin, err = d.plugin.ResolveBinary(ctx)
		if err != nil {
			return nil, false, errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
		}
	}
	share = share && sessionID != "" && env["AO_REVIEW_SESSION_ID"] == "" &&
		env["AO_SIDE_CONVERSATION_ID"] == "" && len(codexagent.SkillRoots(dataDir, string(sessionID))) == 0
	var shellEnv map[string]string
	var sessionEnv []string
	launchEnv := func(values map[string]string) []string {
		merged := envSlice(values)
		sessionEnv = merged
		if !share {
			return merged
		}
		var common []string
		common, shellEnv = processenv.SplitSession(merged)
		return common
	}
	launchArgs := func(values map[string]string) []string {
		args := []string{bin}
		if share {
			args = append(args, "-c", "thread_unload_delay_secs=0")
		}
		return append(args, appServerArgs(values)...)
	}
	hostConfig := persistenthost.Config{
		ShareCodex:    share,
		SessionID:     string(sessionID),
		ReconnectOnly: reconnectOnly,
		DataDir:       dataDir,
		Workdir:       workdir,
		Env:           launchEnv(env),
		Argv:          launchArgs(env),
	}
	var preparedBrowserCapability string
	if prepareEnv != nil {
		hostConfig.Prepare = func(prepareCtx context.Context) (persistenthost.PreparedProvider, error) {
			preparedEnv, prepareErr := prepareEnv(prepareCtx)
			if prepareErr != nil {
				return persistenthost.PreparedProvider{}, prepareErr
			}
			preparedBrowserCapability = preparedEnv["AO_BROWSER_CAPABILITY"]
			return persistenthost.PreparedProvider{
				Env: launchEnv(preparedEnv), Argv: launchArgs(preparedEnv),
			}, nil
		}
	}
	transport, err := d.connectHost(ctx, hostConfig)
	if err != nil {
		if errors.Is(err, persistenthost.ErrNotRunning) {
			return nil, false, ports.ErrChatHostNotRunning
		}
		if errors.Is(err, persistenthost.ErrOwnershipInconclusive) ||
			errors.Is(err, persistenthost.ErrAttached) ||
			errors.Is(err, persistenthost.ErrIncompatible) ||
			errors.Is(err, persistenthost.ErrUnauthorized) {
			return nil, false, errors.Errorf("%w: persistent host: %w", ports.ErrChatRecoveryInconclusive, err)
		}
		return nil, false, errors.Errorf("%w: persistent host: %w", ports.ErrChatDriverUnavailable, err)
	}
	proc := &process{
		stdin:             transport.Stdin,
		stdout:            transport.Stdout,
		reconnected:       transport.Reconnected,
		nextRequestID:     transport.NextRequestID,
		aoMCPURL:          transport.AOMCPURL,
		activeTurn:        transport.ActiveTurn,
		activeTurnThreads: slices.Clone(transport.ActiveTurnThreads),
		hasDetachedReplay: transport.HasDetachedReplay,
		stop:              transport.Stdin.Close,
		terminate: func() error {
			_ = transport.Stdin.Close()
			// As for ACP hosts: the host's own shutdown can take about 6 s.
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			return persistenthost.Shutdown(shutdownCtx, dataDir, string(sessionID))
		},
	}
	conv := newConversation(proc, d.log, providerScopeID)
	if d.onConversation != nil {
		d.onConversation(conv)
	}
	conv.codexHome = env["CODEX_HOME"]
	conv.workspace = workdir
	conv.shellEnv = shellEnv
	conv.launchEnv = sessionEnv
	browserCapability := preparedBrowserCapability
	if browserCapability == "" {
		browserCapability = env["AO_BROWSER_CAPABILITY"]
	}
	conv.browserCapability = browserCapability
	conv.shared = transport.SharedCodex
	conv.backgroundObserved.SessionID = string(sessionID)
	conv.backgroundObserved.Store = backgroundtasks.NewFileStore(dataDir)
	conv.backgroundObserved.Log = d.log
	if transport.Reconnected {
		// A daemon stopped mid-initialize leaves a host whose app-server never
		// was, failing every call "Not initialized". An initialized one refuses
		// a second initialize and keeps its state.
		fresh, err := d.initializeIfNeeded(ctx, conv)
		if err != nil {
			_ = conv.Close()
			return nil, false, err
		}
		if !fresh {
			return conv, true, nil
		}
		proc.reconnected = false
		return conv, false, nil
	}
	if transport.SharedCodex {
		_, err = d.initializeIfNeeded(ctx, conv)
	} else {
		err = d.initialize(ctx, conv)
	}
	if err != nil {
		_ = conv.Terminate()
		return nil, false, err
	}
	return conv, false, nil
}

func (d *Driver) initialize(ctx context.Context, conv *conversation) error {
	userAgent, err := initializeConnection(ctx, conv.conn)
	if version, ok := parseCodexVersion(userAgent); ok {
		oldest, _ := parseCodexVersion(asyncCompactionCodexVersion)
		conv.asyncCompaction = !version.less(oldest)
		d.asyncCompaction.Store(conv.asyncCompaction)
	} else {
		// A shared app-server answers only its first chat; later ones use that answer.
		conv.asyncCompaction = d.asyncCompaction.Load()
	}
	if conv.asyncCompaction && (err == nil || alreadyInitialized(err)) {
		// Thread config overrides the user's Codex config, so the key goes only
		// where that config is known to leave it unset.
		conv.asyncCompaction = conv.configLeavesUnset(ctx, "features.async_compaction")
	}
	return err
}

// initializeIfNeeded initializes an app-server reached through a live host. It
// reports whether the app-server had not been initialized before.
func (d *Driver) initializeIfNeeded(ctx context.Context, conv *conversation) (bool, error) {
	err := d.initialize(ctx, conv)
	if alreadyInitialized(err) {
		return false, nil
	}
	return err == nil, err
}

func alreadyInitialized(err error) bool {
	var refused *rpcError
	return errors.As(err, &refused) && refused.Code == -32600 && strings.EqualFold(refused.Message, "Already initialized")
}

// initializeConnection returns the user agent, which carries the Codex version:
// "agent-orchestrator/0.167.2 (Mac OS 27.0.1; arm64) ...".
func initializeConnection(ctx context.Context, connection *conn) (string, error) {
	var reply struct {
		UserAgent string `json:"userAgent"`
	}
	initCtx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	if err := connection.request(initCtx, "initialize", map[string]any{
		"clientInfo":   map[string]any{"name": clientName, "title": clientTitle, "version": clientVersion},
		"capabilities": map[string]any{"experimentalApi": true, "optOutNotificationMethods": nil},
	}, &reply); err != nil {
		return "", errors.Errorf("%w: initialize: %w", ports.ErrChatDriverIncompatible, err)
	}
	if err := connection.notify("initialized", nil); err != nil {
		return "", errors.Errorf("notify initialized: %w", err)
	}
	return reply.UserAgent, nil
}

// approvalSettings maps AO's existing per-session permission mode onto Codex's
// approval policy and sandbox.
//
// The default matches what AO already passes a Codex TUI session
// (--dangerously-bypass-approvals-and-sandbox): AO sessions run in isolated
// worktrees and are expected to work without prompting. Chat does not quietly
// become stricter than the terminal path for the same setting.
func approvalSettings(mode ports.PermissionMode) (policy, sandbox string) {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAcceptEdits, ports.PermissionModeAuto:
		// on-request lets the provider decide when to ask; workspace-write keeps
		// edits inside the worktree.
		return "on-request", "workspace-write"
	case ports.PermissionModeAsk:
		return "on-request", "read-only"
	default:
		return "never", "danger-full-access"
	}
}

// approvalReviewer selects whether Codex asks the user directly or first lets
// its built-in reviewer approve routine safe actions. Explicitly sending "user"
// also resets a thread that previously used auto review.
func approvalReviewer(mode ports.PermissionMode) string {
	if ports.NormalizePermissionMode(mode) == ports.PermissionModeAuto {
		return "auto_review"
	}
	return "user"
}

// SandboxAllowsNetwork reports whether this thread's agent can reach the
// network. Codex's workspace-write sandbox, used for accept-edits and auto, has
// no network (AO never grants it), while full access and the read-only
// reviewer sandbox do.
func (c *conversation) SandboxAllowsNetwork(turnMode ports.PermissionMode) bool {
	if c.disableNetwork {
		return false
	}
	if c.readOnly || c.noFileEdits {
		return true
	}
	if turnMode == "" {
		turnMode = c.launchMode
	}
	_, sandbox := approvalSettings(turnMode)
	return sandbox == "danger-full-access"
}

// launchApprovalSettings maps a launch onto Codex's thread settings. A reviewer
// (readOnly) never asks; a launch that may not edit files keeps the user's
// approval policy inside the read-only sandbox, so apply_patch cannot write and
// any escalation still reaches the user.
func launchApprovalSettings(mode ports.PermissionMode, readOnly, noFileEdits bool) (policy, sandbox, reviewer string) {
	if readOnly {
		return "never", "read-only", "user"
	}
	if noFileEdits {
		return noFileEditsApproval()
	}
	policy, sandbox = approvalSettings(mode)
	return policy, sandbox, approvalReviewer(mode)
}

// noFileEditsApproval is the posture of an orchestrator that may not change a
// repo, in every mode: the read-only sandbox, and untrusted approvals (never
// Codex's own reviewer). Every patch, and every command Codex does not know to
// be read-only, reaches AO, which answers it (localshell.Policy): the sandbox
// alone would let a push through.
func noFileEditsApproval() (policy, sandbox, reviewer string) {
	return "untrusted", "read-only", "user"
}

// writableDir is the one folder an orchestrator that may not edit files writes:
// its session's artifacts folder.
func writableDir(noFileEdits bool, dataDir string, sessionID, skillSessionID domain.SessionID) string {
	if !noFileEdits {
		return ""
	}
	return sessionartifacts.Dir(dataDir, ports.SkillsOf(sessionID, skillSessionID))
}

// appServerArgs are the arguments that start `codex app-server` for env,
// including overrides for a custom endpoint or an AO reviewer. env is the
// launch overlay, before it is merged with the daemon's environment.
func appServerArgs(env map[string]string) []string {
	args := codexagent.EndpointArgs(env)
	if env["AO_REVIEW_SESSION_ID"] != "" && env["AO_REVIEW_HARNESS"] == string(domain.ReviewerCodex) {
		args = append(args, codexagent.ReviewerShellArgs(env)...)
	}
	return append(args, "app-server")
}

// envFromSlice reads a KEY=VALUE environment list back into a map.
func envFromSlice(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, entry := range env {
		if key, value, ok := strings.Cut(entry, "="); ok {
			out[key] = value
		}
	}
	return out
}

// spawnAppServer is the real launcher.
func spawnAppServer(ctx context.Context, bin, workdir string, env []string) (*process, error) {
	// Non-persistent probes get a merged process environment and are not
	// reviewer hosts. Do not treat inherited reviewer markers as an overlay.
	args := append(codexagent.EndpointArgs(envFromSlice(env)), "app-server")
	cmd := aoprocess.Command(bin, args...)
	cmd.Dir = workdir
	if len(env) > 0 {
		cmd.Env = env
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, errors.Errorf("stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, errors.Errorf("stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, errors.Errorf("stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.Errorf("start %s app-server: %w", bin, err)
	}

	// Drain stderr so a chatty provider cannot fill the pipe buffer and wedge
	// its own process.
	go func() { _, _ = io.Copy(io.Discard, stderr) }()

	var stopped bool
	return &process{
		stdin:  stdin,
		stdout: stdout,
		stop: func() error {
			if stopped {
				return nil
			}
			stopped = true
			// Closing stdin is the graceful shutdown; kill only if it lingers.
			_ = stdin.Close()
			done := make(chan struct{})
			go func() { _, _ = cmd.Process.Wait(); close(done) }()
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				_ = cmd.Process.Kill()
			}
			return nil
		},
	}, nil
}

// envSlice merges AO's session env OVER the daemon's own, in the KEY=VALUE form
// exec wants. Sorted so a relaunch is byte-identical, which makes process diffs
// readable.
//
// The merge is the point. AO's map is an OVERLAY -- session id, project id, the
// HookPATH-pinned PATH -- not a whole environment; the terminal path gets away
// with treating it as one only because the terminal host inherits the daemon's env underneath.
// Using it as a replacement launched the provider with eight variables and no
// HOME, USER, TMPDIR, LANG or SSH_AUTH_SOCK. The provider itself survived that
// (its home-directory lookup falls back to the passwd database), which is why it
// went unnoticed, but every shell command the agent runs inherits this env too:
// no SSH agent means `git push` over SSH fails, no HOME means global git config
// and every toolchain cache is missing. Found while writing the Claude driver,
// where the same shape failed outright with "Not logged in".
func envSlice(env map[string]string) []string {
	return processenv.Merge(env)
}

// codexProcessEnv applies the same executable-aware PATH augmentation as the
// TUI runtime before either the compatibility probe or app-server starts. The
// resolved npm launcher can be absolute and still depend on `#!/usr/bin/env
// node`; Finder-launched daemons commonly resolve the launcher from inventory
// while omitting the Node version manager from PATH.
func codexProcessEnv(ctx context.Context, bin string, env map[string]string) []string {
	overlay := make(map[string]string, len(env)+1)
	for key, value := range env {
		overlay[key] = value
	}
	if _, ok := overlay["PATH"]; !ok {
		overlay["PATH"] = os.Getenv("PATH")
	}
	agentlaunch.AugmentRuntimePATHForLaunchBinary(ctx, overlay, []string{bin}, exec.LookPath, agentlaunch.PinnedDir(agentlaunch.Executable, overlay["AO_DATA_DIR"]))
	return envSlice(overlay)
}

// ForkIntoHost starts an inclusive native fork in an independent provider host.
func (d *Driver) ForkIntoHost(ctx context.Context, sourceProviderConversationID, lastProviderTurnID string, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	if sourceProviderConversationID == "" || lastProviderTurnID == "" {
		return nil, errors.New("source thread and exact turn anchor are required")
	}
	if !filepath.IsAbs(cfg.WorkspacePath) {
		return nil, errors.Errorf("workspace path must be absolute, got %q", cfg.WorkspacePath)
	}
	conv, reconnected, err := d.connectSession(ctx, cfg.SessionID, cfg.DataDir, cfg.WorkspacePath, cfg.Env, cfg.PrepareEnv, cfg.ProviderScopeID, false, false)
	if err != nil {
		return nil, err
	}
	if reconnected {
		_ = conv.Close()
		return nil, errors.New("side provider host already owns a conversation")
	}
	d.addSkillRoots(ctx, conv, cfg.DataDir, ports.SkillsOf(cfg.SessionID, cfg.SkillSessionID))
	policy, sandbox, reviewer := launchApprovalSettings(cfg.Permissions, cfg.ReadOnly, cfg.NoFileEdits)
	conv.readOnly = cfg.ReadOnly
	conv.noFileEdits = cfg.NoFileEdits
	conv.writableDir = writableDir(cfg.NoFileEdits, cfg.DataDir, cfg.SessionID, cfg.SkillSessionID)
	conv.disableNetwork = cfg.DisableNetwork
	conv.launchMode = cfg.Permissions
	params := map[string]any{
		"threadId":          sourceProviderConversationID,
		"cwd":               cfg.WorkspacePath,
		"approvalPolicy":    policy,
		"approvalsReviewer": reviewer,
		"sandbox":           sandbox,
	}
	params["lastTurnId"] = conv.nativeID(lastProviderTurnID)
	// The child retains native context; copied turns are not needed in this response.
	params["excludeTurns"] = true
	if cfg.Model != "" {
		params["model"] = cfg.Model
	}
	d.addGitHubLogin(ctx, conv)
	// Same overrides as thread/start and thread/resume: without the MCP servers
	// a fresh fork has no AO tools until a restart resumes it.
	if config := conv.threadConfig(cfg.Effort, cfg.MCPServers); len(config) > 0 {
		params["config"] = config
	}
	if cfg.SystemPrompt != "" {
		params["developerInstructions"] = cfg.SystemPrompt
	}
	openCtx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	var resp struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort"`
	}
	if err := conv.conn.request(openCtx, "thread/fork", params, &resp); err != nil {
		_ = conv.Terminate()
		return nil, errors.Errorf("thread/fork in side host: %w", err)
	}
	if resp.Thread.ID == "" || resp.Thread.ID == sourceProviderConversationID {
		_ = conv.Terminate()
		return nil, errors.New("thread/fork returned no independent thread id")
	}
	if cfg.RecordFork != nil {
		if err := cfg.RecordFork(context.WithoutCancel(ctx), resp.Thread.ID); err != nil {
			_ = conv.Terminate()
			return nil, errors.Errorf("record Codex fork: %w", err)
		}
	}
	conv.start(resp.Thread.ID, resp.Model, resp.ReasoningEffort)
	return conv, nil
}

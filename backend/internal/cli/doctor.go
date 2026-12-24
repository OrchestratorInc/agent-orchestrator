package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/tau"
	scmgitlab "github.com/aoagents/agent-orchestrator/backend/internal/adapters/scm/gitlab"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/tmuxbin"
)

type doctorLevel string

const (
	doctorPass doctorLevel = "PASS"
	doctorWarn doctorLevel = "WARN"
	doctorFail doctorLevel = "FAIL"
)

type doctorCheck struct {
	Level   doctorLevel `json:"level"`
	Section string      `json:"section,omitempty"`
	Name    string      `json:"name"`
	Message string      `json:"message"`
	// notInstalled marks an agent harness whose CLI is not on PATH and that
	// the daemon does not report installed. Text output folds these into one
	// summary line unless --verbose; --json keeps every check.
	notInstalled bool
	// pathOnly marks a not-installed check made without the daemon's agent
	// list (daemon down or its list unreadable), so agents only the daemon
	// finds are not counted.
	pathOnly bool
}

type doctorReport struct {
	OK              bool                   `json:"ok"`
	Failures        int                    `json:"failures"`
	Checks          []doctorCheck          `json:"checks"`
	StuckDeliveries []doctorStuckDelivery  `json:"stuckDeliveries,omitempty"`
	DeliverySummary *doctorDeliverySummary `json:"deliverySummary,omitempty"`
}

type doctorStuckDelivery struct {
	ProjectID      string   `json:"projectId"`
	SessionID      string   `json:"sessionId"`
	SessionIDs     []string `json:"sessionIds,omitempty"`
	ReportID       string   `json:"reportId"`
	Recipient      string   `json:"recipient"`
	CauseClass     string   `json:"causeClass"`
	Cause          string   `json:"cause,omitempty"`
	Attempts       int64    `json:"attempts"`
	AgeSeconds     float64  `json:"ageSeconds"`
	OldestReportAt string   `json:"oldestReportAt"`
	Deliveries     int      `json:"deliveries"`
	Terminal       bool     `json:"terminal"`
}

type doctorDeliverySummary struct {
	WindowDays   int   `json:"windowDays"`
	Total        int64 `json:"total"`
	Acknowledged int64 `json:"acknowledged"`
	Pending      int64 `json:"pending"`
	Claimed      int64 `json:"claimed"`
	Failed       int64 `json:"failed"`
	Abandoned    int64 `json:"abandoned"`
}

const (
	doctorSectionCore           = "Core"
	doctorSectionTools          = "Tools"
	doctorSectionAgents         = "Agent harnesses"
	doctorSectionGitHub         = "GitHub"
	doctorSectionGitLab         = "GitLab"
	doctorSectionDeliveries     = "Deliveries"
	minGitVersion               = "2.25.0"
	githubDoctorUserAgent       = "ao-agent-orchestrator/doctor"
	gitlabDoctorUserAgent       = "ao-agent-orchestrator/doctor"
	defaultDoctorGitHubRESTBase = "https://api.github.com"
	defaultDoctorGitLabRESTBase = "https://gitlab.com/api/v4"
)

// defaultDoctorGitLabHostRESTBase derives a self-managed instance's API base
// exactly as the SCM provider's clientForHost does, preserving any port in the
// configured host (e.g. "gitlab.internal:8443").
func defaultDoctorGitLabHostRESTBase(host string) string {
	return "https://" + host + "/api/v4"
}

type harnessProbe struct {
	Name                  string
	BinaryName            string
	VersionArg            string
	VersionCheck          func(version string) error
	ExpectedVersionPrefix string
	// DaemonInstalled is true when the running daemon reports the agent
	// installed.
	DaemonInstalled bool
}

type harnessProbeSpec struct {
	BinaryName            string
	VersionArg            string
	VersionCheck          func(version string) error
	ExpectedVersionPrefix string
}

// harnessProbeSpecs overrides per-harness probe settings for agent harnesses whose
// binary name or version flags differ from the default convention (where BinaryName
// defaults to the harness ID and VersionArg is empty for PATH-only probing).
var harnessProbeSpecs = map[string]harnessProbeSpec{
	"claude-code": {BinaryName: "claude", VersionArg: "--version"},
	"codex":       {BinaryName: "codex", VersionArg: "--version"},
	"opencode":    {BinaryName: "opencode", VersionArg: "--version"},
	"muse":        {BinaryName: "muse", VersionArg: "--version", ExpectedVersionPrefix: "Muse Code "},
	"aider":       {BinaryName: "aider", VersionArg: "--version"},
	"goose":       {BinaryName: "goose", VersionArg: "--version"},
	"grok":        {BinaryName: "grok", VersionArg: "--version"},
	"devin":       {BinaryName: "devin", VersionArg: "--version"},
	"kimi":        {BinaryName: "kimi", VersionArg: "--version"},
	"kiro":        {BinaryName: "kiro-cli", VersionArg: "--version"},
	"kilocode":    {BinaryName: "kilocode", VersionArg: "--version"},
	"omp":         {BinaryName: "omp", VersionArg: "--version"},
	"codewhale":   {BinaryName: "codewhale", VersionArg: "--version"},
	"cursor":      {BinaryName: "cursor-agent"},
	"continue":    {BinaryName: "cn"},
	// Command Code's binary is `cmd` on Unix and `cmdc` on Windows, where `cmd`
	// is the built-in shell; the full name resolves on every platform.
	"memcode":      {BinaryName: "memcode", VersionArg: "--version"},
	"mastra-code":  {BinaryName: "mastracode"},
	"freebuff":     {BinaryName: "freebuff", VersionArg: "--version"},
	"command-code": {BinaryName: "command-code", VersionArg: "--version"},
	"hermes":       {BinaryName: "hermes", VersionArg: "--version"},
	"stakpak":      {BinaryName: "stakpak", VersionArg: "--version"},
	// MiniMax Code's CLI is `mcode`, not its harness ID.
	"minimax-code": {BinaryName: "mcode", VersionArg: "--version"},
	// Open Interpreter is pinned to its inspected Rust release; the older Python
	// CLI also installs `interpreter`, so the version line must identify it.
	"open-interpreter": {BinaryName: "interpreter", VersionArg: "--version", ExpectedVersionPrefix: "interpreter 0.0.56"},
	"tau":              {BinaryName: "tau", VersionArg: "--version", VersionCheck: tau.CheckVersion},
	"perplexity":       {BinaryName: "perplexity", VersionArg: "--version", ExpectedVersionPrefix: "perplexity "},
}

func newDoctorCommand(ctx *commandContext) *cobra.Command {
	var asJSON, verbose bool
	cmd := &cobra.Command{
		Use:   "doctor",
		Short: "Run local Orchestrator health checks",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			checks := ctx.runDoctor(cmd.Context())
			deliveryChecks, stuckDeliveries, deliverySummary := ctx.checkReportDeliveries(cmd.Context())
			checks = append(checks, deliveryChecks...)
			failures := 0
			for _, check := range checks {
				if check.Level == doctorFail {
					failures++
				}
			}

			if asJSON {
				if err := writeJSON(cmd.OutOrStdout(), doctorReport{
					OK:              failures == 0,
					Failures:        failures,
					Checks:          checks,
					StuckDeliveries: stuckDeliveries,
					DeliverySummary: deliverySummary,
				}); err != nil {
					return err
				}
			} else {
				if err := writeDoctorText(cmd, checks, verbose); err != nil {
					return err
				}
			}

			if failures > 0 {
				return fmt.Errorf("doctor found %d failing check(s)", failures)
			}
			return nil
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	cmd.Flags().BoolVarP(&verbose, "verbose", "v", false, "List every agent harness, including the ones that are not installed")
	return cmd
}

func writeDoctorText(cmd *cobra.Command, checks []doctorCheck, verbose bool) error {
	if !verbose {
		checks = collapseNotInstalledAgents(checks)
	}
	var lastSection string
	for _, check := range checks {
		if check.Section != "" && check.Section != lastSection {
			if lastSection != "" {
				if _, err := fmt.Fprintln(cmd.OutOrStdout()); err != nil {
					return err
				}
			}
			if _, err := fmt.Fprintf(cmd.OutOrStdout(), "%s:\n", check.Section); err != nil {
				return err
			}
			lastSection = check.Section
		}
		if _, err := fmt.Fprintf(cmd.OutOrStdout(), "%s %s: %s\n", check.Level, check.Name, check.Message); err != nil {
			return err
		}
	}
	return nil
}

// collapseNotInstalledAgents replaces the per-agent "not found in PATH" lines
// with one summary line at the end of the agent section, so a machine with one
// or two agents installed does not bury the real results under dozens of
// warnings for agents nobody installed. With no agent installed at all the
// summary stays a WARN.
func collapseNotInstalledAgents(checks []doctorCheck) []doctorCheck {
	var missing []string
	installed, pathOnly := 0, false
	lastAgent := -1
	for i, check := range checks {
		if check.Section != doctorSectionAgents {
			continue
		}
		lastAgent = i
		switch {
		case check.notInstalled:
			missing = append(missing, check.Name)
			pathOnly = pathOnly || check.pathOnly
		case check.Name == "codex-launch-flags", check.Name == "agent-inventory":
			// Diagnostics about agents, not agents themselves.
		default:
			// Found, even when its version probe warned.
			installed++
		}
	}
	if len(missing) == 0 {
		return checks
	}
	summary := doctorCheck{
		Level: doctorLevel("INFO"), Section: doctorSectionAgents, Name: "not-installed",
		Message: fmt.Sprintf("%d agent CLI%s not found in PATH (%s); run `ao doctor --verbose` to list each one", len(missing), pluralS(len(missing)), strings.Join(missing, ", ")),
	}
	if installed == 0 {
		summary.Level = doctorWarn
		summary.Message = fmt.Sprintf("no agent CLI found in PATH (checked %d: %s); install a coding agent (`ao agent ls` lists the supported ones), then run `ao doctor` again", len(missing), strings.Join(missing, ", "))
		if pathOnly {
			// The daemon's list also finds agents outside this PATH and the
			// app's built-in agent; without it the count may be short.
			summary.Message += "; the daemon's agent list could not be read (is the daemon running? see `ao status`), so agents only it can find, such as a built-in agent, are not counted"
		}
	}
	out := make([]doctorCheck, 0, len(checks)-len(missing)+1)
	for i, check := range checks {
		if !check.notInstalled {
			out = append(out, check)
		}
		if i == lastAgent {
			out = append(out, summary)
		}
	}
	return out
}

func (c *commandContext) runDoctor(ctx context.Context) []doctorCheck {
	checks := []doctorCheck{}

	cfg, err := config.Load()
	if err != nil {
		return append(checks, doctorCheck{Level: doctorFail, Section: doctorSectionCore, Name: "config", Message: err.Error()})
	}
	checks = append(checks, doctorCheck{
		Level: doctorPass, Section: doctorSectionCore, Name: "config",
		Message: fmt.Sprintf("runFile=%s dataDir=%s port=%d", cfg.RunFilePath, cfg.DataDir, cfg.Port),
	})

	if err := os.MkdirAll(cfg.DataDir, 0o750); err != nil {
		checks = append(checks, doctorCheck{Level: doctorFail, Section: doctorSectionCore, Name: "data-dir", Message: err.Error()})
	} else {
		checks = append(checks,
			doctorCheck{Level: doctorPass, Section: doctorSectionCore, Name: "data-dir", Message: cfg.DataDir},
			checkDataDirWritable(cfg.DataDir),
		)
	}

	checks = append(checks, checkStore(cfg.DataDir), checkHooksLog(cfg.DataDir, time.Now()))

	// The running daemon's own binary, when one is reachable: it, not the CLI
	// running this command, is the `ao` the app actually uses.
	daemonExe := ""
	st, err := c.inspectDaemon(ctx)
	if err != nil {
		checks = append(checks, doctorCheck{Level: doctorFail, Section: doctorSectionCore, Name: "daemon", Message: err.Error()})
	} else {
		daemonExe = st.ExecutablePath
		level := doctorPass
		switch st.State {
		case stateStale, stateNotReady:
			level = doctorWarn
		case stateUnhealthy:
			level = doctorFail
		}
		msg := string(st.State)
		if st.PID != 0 {
			msg = fmt.Sprintf("%s pid=%d port=%d", msg, st.PID, st.Port)
		}
		if st.Error != "" {
			msg += " (" + st.Error + ")"
		}
		checks = append(checks, doctorCheck{Level: level, Section: doctorSectionCore, Name: "daemon", Message: msg})
	}

	checks = append(checks,
		c.checkGit(ctx),
		c.checkTerminalRuntime(ctx),
		c.checkAOBinary(daemonExe),
	)
	if check, ok := c.checkAOLoginShell(ctx, daemonExe, cfg.DataDir); ok {
		checks = append(checks, check)
	}
	// The daemon launches agents, so its inventory decides what is installed:
	// it finds agents outside this shell's PATH, and a built-in agent has no
	// binary to find.
	daemonInstalled := map[string]bool{}
	inventoryRead := false
	if err == nil && st.State == stateReady {
		// The daemon re-probes agents whose cached state has expired, which
		// takes longer than a health probe.
		inventoryCtx, cancel := context.WithTimeout(ctx, 5*probeTimeout)
		inventory, err := c.fetchAgentInventory(inventoryCtx, false)
		cancel()
		if err != nil {
			checks = append(checks, doctorCheck{
				Level: doctorWarn, Section: doctorSectionAgents, Name: "agent-inventory",
				Message: fmt.Sprintf("could not read the running daemon's agent list (%v); the lines below reflect this shell's PATH only", err),
			})
		}
		inventoryRead = err == nil
		for _, agent := range inventory.Installed {
			daemonInstalled[agent.ID] = true
		}
	}
	for _, ha := range registry.Harnessed() {
		id := string(ha.Harness)
		spec := harnessProbeSpecs[id]
		binaryName := spec.BinaryName
		if binaryName == "" {
			binaryName = id
		}
		check := c.checkHarness(ctx, harnessProbe{
			Name:                  id,
			BinaryName:            binaryName,
			VersionArg:            spec.VersionArg,
			VersionCheck:          spec.VersionCheck,
			ExpectedVersionPrefix: spec.ExpectedVersionPrefix,
			DaemonInstalled:       daemonInstalled[id],
		})
		check.pathOnly = check.notInstalled && !inventoryRead
		checks = append(checks, check)
	}
	if cfg.ManagedHarnessInstalls {
		binaryutil.SetManagedBinDir(filepath.Join(cfg.DataDir, "harnesses", "bin"))
		defer binaryutil.SetManagedBinDir("")
	}
	checks = append(checks, c.checkCodexLaunchFlags(ctx), c.checkGitHubToken(ctx))
	checks = append(checks, c.checkGitLabTokens(ctx, cfg.GitLab)...)
	return checks
}

func (c *commandContext) checkReportDeliveries(ctx context.Context) ([]doctorCheck, []doctorStuckDelivery, *doctorDeliverySummary) {
	probeCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	var out struct {
		Groups  []doctorStuckDelivery `json:"groups"`
		Summary doctorDeliverySummary `json:"summary"`
	}
	if err := c.getJSON(probeCtx, "reports/deliveries/stuck", &out); err != nil {
		if errors.Is(err, errDaemonNotRunning) {
			return nil, nil, nil
		}
		return []doctorCheck{{
			Level:   doctorWarn,
			Section: doctorSectionDeliveries,
			Name:    "report-deliveries",
			Message: fmt.Sprintf("could not inspect report deliveries from the daemon: %v", err),
		}}, nil, nil
	}
	summary := out.Summary
	if len(out.Groups) == 0 {
		msg := "no stuck or failed report deliveries"
		if summary.Total > 0 {
			msg = fmt.Sprintf("%s (%dd: %d acknowledged, %d pending, %d failed)", msg, summary.WindowDays, summary.Acknowledged, summary.Pending, summary.Failed)
		}
		return []doctorCheck{{
			Level:   doctorPass,
			Section: doctorSectionDeliveries,
			Name:    "report-deliveries",
			Message: msg,
		}}, out.Groups, &summary
	}
	checks := make([]doctorCheck, 0, len(out.Groups))
	for _, group := range out.Groups {
		age := humanDeliveryAge(group.AgeSeconds)
		workers := group.SessionID
		if len(group.SessionIDs) > 1 {
			workers = strings.Join(group.SessionIDs, ", ")
		}
		cause := group.CauseClass
		if group.Cause != "" && group.Cause != group.CauseClass {
			cause = fmt.Sprintf("%s (%s)", group.CauseClass, group.Cause)
		}
		if group.Terminal {
			checks = append(checks, doctorCheck{
				Level:   doctorWarn,
				Section: doctorSectionDeliveries,
				Name:    "failed-delivery",
				Message: fmt.Sprintf("%s -> %s: %s; %d delivery(ies) from %s failed; oldest report is %s old (inspect: `ao report log --report %s`)", group.ProjectID, group.Recipient, cause, group.Deliveries, workers, age, group.ReportID),
			})
			continue
		}
		checks = append(checks, doctorCheck{
			Level:   doctorWarn,
			Section: doctorSectionDeliveries,
			Name:    "stuck-delivery",
			Message: fmt.Sprintf("%s -> %s: %s; %d attempt(s), waiting %s, %d delivery(ies) from %s (inspect: `ao report log --report %s`)", group.ProjectID, group.Recipient, cause, group.Attempts, age, group.Deliveries, workers, group.ReportID),
		})
	}
	return checks, out.Groups, &summary
}

func humanDeliveryAge(seconds float64) string {
	if seconds < 60 {
		return fmt.Sprintf("%ds", max(int(seconds), 0))
	}
	minutes := int(seconds / 60)
	if minutes < 60 {
		return fmt.Sprintf("%dm", minutes)
	}
	hours := minutes / 60
	if hours < 24 {
		remMin := minutes % 60
		if remMin == 0 {
			return fmt.Sprintf("%dh", hours)
		}
		return fmt.Sprintf("%dh%dm", hours, remMin)
	}
	days := hours / 24
	remHours := hours % 24
	if remHours == 0 {
		return fmt.Sprintf("%dd", days)
	}
	return fmt.Sprintf("%dd%dh", days, remHours)
}

// checkStore inspects the SQLite store WITHOUT opening or migrating it. The
// daemon is the sole writer and migrator of the database (architecture.md §7);
// the CLI must never run migrations or open a second writer against a database
// a live daemon may already own. Migrations are validated by the daemon at
// startup and surfaced through /readyz, so doctor only confirms whether the
// database file exists yet.
func checkStore(dataDir string) doctorCheck {
	dbPath := filepath.Join(dataDir, "ao.db")
	info, err := os.Stat(dbPath)
	switch {
	case err == nil:
		return doctorCheck{
			Level: doctorPass, Section: doctorSectionCore, Name: "sqlite",
			Message: fmt.Sprintf("%s (%d bytes); migrations are applied by the daemon at startup", dbPath, info.Size()),
		}
	case errors.Is(err, fs.ErrNotExist):
		return doctorCheck{
			Level: doctorWarn, Section: doctorSectionCore, Name: "sqlite",
			Message: "database not created yet; run `ao start` to initialize and migrate it",
		}
	default:
		return doctorCheck{Level: doctorFail, Section: doctorSectionCore, Name: "sqlite", Message: err.Error()}
	}
}

func checkDataDirWritable(dataDir string) doctorCheck {
	f, err := os.CreateTemp(dataDir, ".ao-doctor-write-*")
	if err != nil {
		return doctorCheck{Level: doctorFail, Section: doctorSectionCore, Name: "data-dir-write", Message: err.Error()}
	}
	name := f.Name()
	if _, err := f.WriteString("ok\n"); err != nil {
		_ = f.Close()
		_ = os.Remove(name)
		return doctorCheck{Level: doctorFail, Section: doctorSectionCore, Name: "data-dir-write", Message: err.Error()}
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		return doctorCheck{Level: doctorFail, Section: doctorSectionCore, Name: "data-dir-write", Message: err.Error()}
	}
	if err := os.Remove(name); err != nil {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionCore, Name: "data-dir-write", Message: fmt.Sprintf("write probe succeeded but cleanup failed: %v", err)}
	}
	return doctorCheck{Level: doctorPass, Section: doctorSectionCore, Name: "data-dir-write", Message: "write probe succeeded"}
}

// checkAOBinary verifies the `ao` that workspace hooks and hand-typed commands
// would invoke. Agent adapters install hook commands as a bare
// `ao hooks <agent> <event>`, so an `ao` earlier on PATH that is not the
// binary the app runs (e.g. a stale npm/Homebrew CLI, whose older flags make
// current commands look broken) fails every callback and silently kills
// activity tracking. The daemon pins PATH inside the sessions and shells it
// spawns, so a mismatch here is a warning about every other context (manual
// runs, foreign panes), not a hard failure.
//
// daemonExe is the running daemon's own binary when one is reachable, and is
// preferred over this process's executable: `ao doctor` may itself be the
// shadowing copy, in which case comparing against itself would report the
// shadow as a match.
func (c *commandContext) checkAOBinary(daemonExe string) doctorCheck {
	const name = "ao-binary"
	self, err := c.deps.Executable()
	if err != nil && daemonExe == "" {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionTools, Name: name, Message: fmt.Sprintf("could not resolve the running executable: %v", err)}
	}
	want, wantLabel := self, "this binary"
	if daemonExe != "" {
		want, wantLabel = daemonExe, "the running daemon's binary"
	}
	onPath, err := c.deps.LookPath("ao")
	if err != nil || onPath == "" {
		return doctorCheck{
			Level: doctorWarn, Section: doctorSectionTools, Name: name,
			Message: "ao not found in PATH; workspace hooks invoke `ao hooks <agent> <event>` (daemon-spawned sessions pin PATH to the daemon binary and are unaffected)",
		}
	}
	if sameBinary(want, onPath) {
		return doctorCheck{Level: doctorPass, Section: doctorSectionTools, Name: name, Message: fmt.Sprintf("ao in PATH is %s (%s)", wantLabel, onPath)}
	}
	if daemonExe != "" {
		return doctorCheck{
			Level: doctorWarn, Section: doctorSectionTools, Name: name,
			Message: fmt.Sprintf("ao in PATH is %s, which shadows the running daemon's binary %s; remove or reorder the shadowing install so `ao` outside daemon-spawned sessions is the one the app runs", onPath, daemonExe),
		}
	}
	return doctorCheck{
		Level: doctorWarn, Section: doctorSectionTools, Name: name,
		Message: fmt.Sprintf("ao in PATH is %s, not this binary (%s); workspace hooks run `ao hooks` and a foreign ao breaks activity tracking outside daemon-spawned sessions", onPath, self),
	}
}

// sameBinary reports whether two paths name the same file, tolerating symlinks
// via os.SameFile and falling back to cleaned-path equality when either stat
// fails.
func sameBinary(a, b string) bool {
	ai, aErr := os.Stat(a)
	bi, bErr := os.Stat(b)
	if aErr == nil && bErr == nil {
		return os.SameFile(ai, bi)
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

// loginShellProbeTimeout matches the desktop's own login-shell environment
// probe (SHELL_ENV_TIMEOUT_MS in frontend/src/main.ts).
const loginShellProbeTimeout = 3 * time.Second

// checkAOLoginShell reports which ao a login shell runs when it starts the way
// every AO session starts one: the app's ao first on PATH, plus the wrappers
// that put it back after the user's startup files in zsh and bash. Codex runs
// each agent command through such a shell, and a new terminal is one. A
// startup file that prepends a directory holding another ao still wins in a
// shell AO cannot wrap (sh, dash, ksh), and an alias or function wins in any,
// which checkAOBinary cannot see from doctor's own PATH (#3562). ok is false
// when there is nothing to probe: Windows, a shell this probe does not speak,
// or a binary not named ao, which sessions never pin. dataDir holds the ao
// shim and wrappers sessions use.
func (c *commandContext) checkAOLoginShell(ctx context.Context, daemonExe, dataDir string) (check doctorCheck, ok bool) {
	const name = "ao-login-shell"
	if runtime.GOOS == "windows" {
		return doctorCheck{}, false
	}
	want, wantLabel := daemonExe, "the running daemon's binary"
	if want == "" {
		self, err := c.deps.Executable()
		if err != nil {
			return doctorCheck{}, false
		}
		want, wantLabel = self, "this binary"
	}
	shell := strings.TrimSpace(os.Getenv("SHELL"))
	shellName := filepath.Base(shell)
	switch shellName {
	case "sh", "bash", "zsh", "dash", "ksh":
	default:
		return doctorCheck{}, false
	}
	if !filepath.IsAbs(shell) || filepath.Base(want) != "ao" {
		return doctorCheck{}, false
	}

	couldNotRun := func(err error) (doctorCheck, bool) {
		return doctorCheck{
			Level: doctorWarn, Section: doctorSectionTools, Name: name,
			Message: fmt.Sprintf("could not run a %s login shell to see which ao it runs: %v", shellName, err),
		}, true
	}
	dir, err := os.MkdirTemp("", "ao-doctor-login-shell-*")
	if err != nil {
		return couldNotRun(err)
	}
	defer func() { _ = os.RemoveAll(dir) }()
	answerPath := filepath.Join(dir, "ao")
	pinned := agentlaunch.PinnedDir(func() (string, error) { return want, nil }, dataDir)
	if pinned == "" {
		pinned = filepath.Dir(want)
	}
	path := pinned
	if current := os.Getenv("PATH"); current != "" {
		path += string(os.PathListSeparator) + current
	}
	loginEnv, err := agentlaunch.LoginShellEnv(path, os.Getenv, nil, dataDir)
	if err != nil {
		return couldNotRun(err)
	}
	args := []string{"-c", `exec "$@" </dev/null >/dev/null 2>&1`, "sh", "/usr/bin/env", "PATH=" + path}
	for _, key := range slices.Sorted(maps.Keys(loginEnv)) {
		args = append(args, key+"="+loginEnv[key])
	}
	args = append(args, shell, "-l", "-c", `command -v ao >"$1"`, shellName, answerPath)
	reqCtx, cancel := context.WithTimeout(ctx, loginShellProbeTimeout)
	defer cancel()
	// The shell answers into a file, and its stdout and stderr point at
	// /dev/null before any startup file runs. A process a startup file leaves
	// running then cannot hold doctor's output pipe open past the timeout; the
	// desktop's probe likewise settles when the shell exits.
	_, err = c.deps.CommandOutput(reqCtx, "/bin/sh", args...)
	answer, readErr := os.ReadFile(answerPath) //nolint:gosec // path is inside doctor's own temp dir
	resolved := strings.TrimSpace(string(answer))
	timedOut := errors.Is(reqCtx.Err(), context.DeadlineExceeded)
	if readErr != nil || (resolved == "" && timedOut) {
		switch {
		case timedOut:
			err = fmt.Errorf("timed out after %s", loginShellProbeTimeout)
		case err == nil:
			err = errors.New("a startup file ended the shell before it checked")
		}
		return couldNotRun(err)
	}

	var msg string
	switch {
	case resolved == "":
		msg = fmt.Sprintf("a %s login shell finds no ao even with %s first on PATH: a startup file replaces PATH, so agent commands that run in a login shell (Codex's) and new terminals cannot run ao", shellName, pinned)
	case !filepath.IsAbs(resolved):
		msg = fmt.Sprintf("a %s login shell resolves ao to %q, not %s %s: an alias or function from a startup file shadows it in agent commands that run in a login shell (Codex's) and new terminals", shellName, resolved, wantLabel, want)
	case sameBinary(want, resolved) || (pinned != filepath.Dir(want) && sameBinary(filepath.Join(pinned, "ao"), resolved)):
		// The second form is the shim sessions pin when want's directory holds
		// other tools; it execs want.
		return doctorCheck{
			Level: doctorPass, Section: doctorSectionTools, Name: name,
			Message: fmt.Sprintf("a %s login shell still runs %s (%s)", shellName, wantLabel, want),
		}, true
	default:
		msg = fmt.Sprintf("a %s login shell runs %s, not %s %s: a startup file such as ~/.profile puts its directory first, and Orchestrator puts its own ao back only in zsh and bash, so agent commands that run in a login shell (Codex's) and new terminals run that copy; remove it or stop prepending its directory", shellName, resolved, wantLabel, want)
		if agentlaunch.IsDevLauncher(resolved, agentlaunch.DevLauncherBuildPaths(os.Getenv)) {
			msg += fmt.Sprintf("; it is the launcher scripts/daemon-build.sh installs, and `rm '%s'` removes it", strings.ReplaceAll(resolved, "'", `'\''`))
		}
	}
	return doctorCheck{Level: doctorWarn, Section: doctorSectionTools, Name: name, Message: msg}, true
}

func (c *commandContext) checkGit(ctx context.Context) doctorCheck {
	path, err := c.deps.LookPath("git")
	if err != nil || path == "" {
		return doctorCheck{Level: doctorFail, Section: doctorSectionTools, Name: "git", Message: "not found in PATH"}
	}
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	out, err := c.deps.CommandOutput(reqCtx, path, "--version")
	if err != nil {
		return doctorCheck{Level: doctorFail, Section: doctorSectionTools, Name: "git", Message: fmt.Sprintf("%s: %v", path, err)}
	}
	version, err := parseGitVersion(string(out))
	if err != nil {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionTools, Name: "git", Message: fmt.Sprintf("%s (version unknown: %s)", path, firstOutputLine(out))}
	}
	cmp, err := compareDottedVersion(version, minGitVersion)
	if err != nil {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionTools, Name: "git", Message: fmt.Sprintf("%s (version unknown: %s)", path, firstOutputLine(out))}
	}
	if cmp < 0 {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionTools, Name: "git", Message: fmt.Sprintf("%s (version %s; Orchestrator expects >= %s for worktrees)", path, version, minGitVersion)}
	}
	return doctorCheck{Level: doctorPass, Section: doctorSectionTools, Name: "git", Message: fmt.Sprintf("%s (version %s; supports worktrees)", path, version)}
}

// checkTerminalRuntime checks the runtime multiplexer used on this platform:
// tmux on Darwin/Linux, ConPTY (built-in) on Windows.
func (c *commandContext) checkTerminalRuntime(ctx context.Context) doctorCheck {
	if runtime.GOOS == "windows" {
		return doctorCheck{
			Level:   doctorPass,
			Section: doctorSectionTools,
			Name:    "conpty",
			Message: "ConPTY (built-in): no external terminal multiplexer required on Windows",
		}
	}
	return c.checkTmux(ctx)
}

func (c *commandContext) checkTmux(ctx context.Context) doctorCheck {
	resolution, err := tmuxbin.ResolveWith(os.Getenv("AO_TMUX_BINARY"), c.deps.Executable, c.deps.LookPath)
	if err != nil || resolution.Path == "" {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionTools, Name: "tmux", Message: "no configured, bundled, or system tmux found for this ao process; required on macOS/Linux to start sessions"}
	}
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	out, err := c.deps.CommandOutput(reqCtx, resolution.Path, "-V")
	if err != nil {
		return doctorCheck{Level: doctorFail, Section: doctorSectionTools, Name: "tmux", Message: fmt.Sprintf("%s (%s for this ao process): %v", resolution.Path, resolution.Source, err)}
	}
	version := firstOutputLine(out)
	if version == "" {
		version = "version unknown"
	}
	return doctorCheck{Level: doctorPass, Section: doctorSectionTools, Name: "tmux", Message: fmt.Sprintf("%s (%s for this ao process; %s)", resolution.Path, resolution.Source, version)}
}

// checkHooksLog surfaces recent agent hook delivery failures. `ao hooks`
// callbacks deliberately swallow errors (a hook must never break the user's
// agent), so $AO_DATA_DIR/hooks.log is the only place a dead activity feed
// becomes visible. Lines start with an RFC3339 timestamp (see appendHooksLog).
func checkHooksLog(dataDir string, now time.Time) doctorCheck {
	const name = "hooks-log"
	path := filepath.Join(dataDir, hooksLogName)
	data, err := os.ReadFile(path) //nolint:gosec // path rooted in AO's own data dir
	if errors.Is(err, fs.ErrNotExist) {
		return doctorCheck{Level: doctorPass, Section: doctorSectionCore, Name: name, Message: "no hook delivery failures recorded"}
	}
	if err != nil {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionCore, Name: name, Message: err.Error()}
	}

	recent := 0
	latest := ""
	for line := range strings.SplitSeq(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		stamp, _, ok := strings.Cut(line, " ")
		if !ok {
			continue
		}
		ts, err := time.Parse(time.RFC3339, stamp)
		if err != nil || now.Sub(ts) > 24*time.Hour {
			continue
		}
		recent++
		latest = line
	}
	if recent == 0 {
		return doctorCheck{Level: doctorPass, Section: doctorSectionCore, Name: name, Message: fmt.Sprintf("no hook delivery failures in the last 24h (%s)", path)}
	}
	return doctorCheck{
		Level: doctorWarn, Section: doctorSectionCore, Name: name,
		Message: fmt.Sprintf("%d hook delivery failure(s) in the last 24h — activity tracking may be degraded; latest: %s (full log: %s)", recent, latest, path),
	}
}

func (c *commandContext) checkHarness(ctx context.Context, harness harnessProbe) doctorCheck {
	path, err := c.deps.LookPath(harness.BinaryName)
	if err != nil || path == "" {
		if harness.DaemonInstalled {
			return doctorCheck{
				Level: doctorPass, Section: doctorSectionAgents, Name: harness.Name,
				Message: fmt.Sprintf("installed according to the running daemon (%s is not on this shell's PATH)", harness.BinaryName),
			}
		}
		return doctorCheck{
			Level: doctorWarn, Section: doctorSectionAgents, Name: harness.Name,
			Message:      fmt.Sprintf("%s not found in PATH", harness.BinaryName),
			notInstalled: true,
		}
	}
	if harness.VersionArg == "" {
		return doctorCheck{Level: doctorPass, Section: doctorSectionAgents, Name: harness.Name, Message: fmt.Sprintf("%s resolves to %s", harness.BinaryName, path)}
	}
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	out, err := c.deps.CommandOutput(reqCtx, path, harness.VersionArg)
	if err != nil {
		return doctorCheck{
			Level: doctorWarn, Section: doctorSectionAgents, Name: harness.Name,
			Message: fmt.Sprintf("%s resolves to %s, but `%s %s` failed: %v", harness.BinaryName, path, harness.BinaryName, harness.VersionArg, err),
		}
	}
	version := firstOutputLine(out)
	if version == "" {
		version = "version output was empty"
	}
	if harness.VersionCheck != nil {
		if err := harness.VersionCheck(version); err != nil {
			return doctorCheck{
				Level: doctorWarn, Section: doctorSectionAgents, Name: harness.Name,
				Message: fmt.Sprintf("%s resolves to %s, but reports %q: %v", harness.BinaryName, path, version, err),
			}
		}
	}
	if harness.ExpectedVersionPrefix != "" && !strings.HasPrefix(version, harness.ExpectedVersionPrefix) {
		return doctorCheck{
			Level: doctorWarn, Section: doctorSectionAgents, Name: harness.Name,
			Message: fmt.Sprintf("%s resolves to %s, but its version output %q does not identify the expected CLI (%q prefix)", harness.BinaryName, path, version, harness.ExpectedVersionPrefix),
		}
	}
	return doctorCheck{Level: doctorPass, Section: doctorSectionAgents, Name: harness.Name, Message: fmt.Sprintf("%s resolves to %s (%s)", harness.BinaryName, path, version)}
}

// checkCodexLaunchFlags smoke-tests AO's codex launch surface against the
// installed binary: the hook-trust bypass flag and the `-c` session-flag
// config AO injects at spawn (activity hooks, worktree trust, nudge
// suppression). Codex has no stable hook-config contract, so a codex upgrade
// can silently break activity tracking; this canary turns that breakage into
// a doctor warning. The probes come from the codex adapter itself so they
// cannot drift from the real spawn argv.
//
// The binary must be resolved exactly the way a spawn resolves it. A bare PATH
// lookup is not equivalent on Windows: `codex` on PATH is the npm shim
// (codex.cmd), and Windows runs a .cmd through cmd.exe, which
// re-parses the command line and corrupts Orchestrator's `-c hooks.*=` value. Codex then
// exits 255 with `failed to load bootstrap configuration` and the canary
// reports a config regression that does not exist when the real launch uses the
// npm package's own codex.exe and passes argv directly (#6443). If only the shim
// is found, real launches are affected too; report that cause without probing it.
func (c *commandContext) checkCodexLaunchFlags(ctx context.Context) doctorCheck {
	const name = "codex-launch-flags"
	path, err := c.deps.ResolveAgentBinary(ctx, "codex")
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return doctorCheck{Level: doctorPass, Section: doctorSectionAgents, Name: name, Message: "skipped: codex binary resolution canceled"}
		}
		if errors.Is(err, ports.ErrAgentBinaryNotFound) {
			return doctorCheck{Level: doctorPass, Section: doctorSectionAgents, Name: name, Message: "skipped: codex binary not found"}
		}
		return doctorCheck{Level: doctorWarn, Section: doctorSectionAgents, Name: name, Message: fmt.Sprintf("skipped codex launch-flag probe: could not resolve codex binary: %v", err)}
	}
	if ext := strings.ToLower(filepath.Ext(path)); runtime.GOOS == "windows" && (ext == ".cmd" || ext == ".bat") {
		return doctorCheck{
			Level: doctorWarn, Section: doctorSectionAgents, Name: name,
			Message: fmt.Sprintf("codex resolves to the shim %s. Windows runs it through cmd.exe, which can corrupt Orchestrator's -c hook flags, so Codex sessions may fail to start. Make a native codex.exe available to Orchestrator.", path),
		}
	}
	for _, probe := range codex.DoctorLaunchProbes() {
		reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
		out, err := c.deps.CommandOutput(reqCtx, path, probe...)
		cancel()
		if err != nil {
			return doctorCheck{
				Level: doctorWarn, Section: doctorSectionAgents, Name: name,
				Message: fmt.Sprintf("codex rejected Orchestrator's launch flags (`codex %s`: %v) — codex sessions may spawn without activity hooks; a codex CLI update likely changed its flag/config surface", strings.Join(probe, " "), err),
			}
		}
		if strings.Contains(string(out), "unknown configuration field") {
			return doctorCheck{
				Level: doctorWarn, Section: doctorSectionAgents, Name: name,
				Message: fmt.Sprintf("codex no longer recognizes one of Orchestrator's config overrides (%s) — codex sessions may spawn without activity hooks", firstOutputLine(out)),
			}
		}
	}
	return doctorCheck{Level: doctorPass, Section: doctorSectionAgents, Name: name, Message: "codex accepts Orchestrator's hook/trust launch flags"}
}

func (c *commandContext) checkGitHubToken(ctx context.Context) doctorCheck {
	token, source, err := c.githubToken(ctx)
	if err != nil {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionGitHub, Name: "github-token", Message: err.Error()}
	}

	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, strings.TrimRight(c.deps.DoctorGitHubRESTBase, "/")+"/user", http.NoBody)
	if err != nil {
		return doctorCheck{Level: doctorFail, Section: doctorSectionGitHub, Name: "github-token", Message: err.Error()}
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", githubDoctorUserAgent)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.deps.HTTPClient.Do(req)
	if err != nil {
		return doctorCheck{Level: doctorFail, Section: doctorSectionGitHub, Name: "github-token", Message: fmt.Sprintf("%s token validation failed: %v", source, err)}
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return doctorCheck{Level: doctorFail, Section: doctorSectionGitHub, Name: "github-token", Message: fmt.Sprintf("%s token rejected by GitHub (HTTP %d)", source, resp.StatusCode)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionGitHub, Name: "github-token", Message: fmt.Sprintf("%s token probe returned HTTP %d", source, resp.StatusCode)}
	}

	var user struct {
		Login string `json:"login"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&user); err != nil {
		return doctorCheck{Level: doctorFail, Section: doctorSectionGitHub, Name: "github-token", Message: fmt.Sprintf("%s token probe decode failed: %v", source, err)}
	}
	login := user.Login
	if login == "" {
		login = "unknown user"
	}
	scopes := strings.TrimSpace(resp.Header.Get("X-OAuth-Scopes"))
	scopeMsg := "scopes unavailable"
	if scopes != "" {
		scopeMsg = "scopes: " + scopes
	}
	return doctorCheck{Level: doctorPass, Section: doctorSectionGitHub, Name: "github-token", Message: fmt.Sprintf("%s token valid for %s (%s)", source, login, scopeMsg)}
}

func (c *commandContext) githubToken(ctx context.Context) (token, source string, err error) {
	for _, name := range []string{"AO_GITHUB_TOKEN", "GITHUB_TOKEN"} {
		if v := strings.TrimSpace(os.Getenv(name)); v != "" {
			return v, name, nil
		}
	}
	path, lookErr := c.deps.LookPath("gh")
	if lookErr != nil || path == "" {
		return "", "", errors.New("no GitHub token found (set AO_GITHUB_TOKEN/GITHUB_TOKEN or run `gh auth login`)")
	}
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	out, cmdErr := c.deps.CommandOutput(reqCtx, path, "auth", "token")
	if cmdErr != nil {
		return "", "", fmt.Errorf("gh is installed but no token was available (`gh auth token` failed: %w)", cmdErr)
	}
	token = strings.TrimSpace(string(out))
	if token == "" {
		return "", "", errors.New("gh is installed but returned an empty auth token")
	}
	return token, "gh", nil
}

// gitlabProbe describes one GitLab instance doctor validates a token against.
type gitlabProbe struct {
	// name is the doctor check name: "gitlab-token" for the default instance,
	// "gitlab-token:<host>" for an allowlisted self-managed host.
	name string
	// host is the self-managed host, empty for the default instance. It makes
	// an unreachable self-managed instance a warning (it may simply be off-VPN)
	// rather than a credential failure.
	host string
	// restBase is the API base the /user probe is issued against.
	restBase string
}

// checkGitLabTokens probes every GitLab instance AO is configured to talk to,
// not just gitlab.com. A self-managed deployment (AO_GITLAB_ALLOWED_HOSTS)
// never reaches gitlab.com, so a gitlab.com-only probe reports a token verdict
// about a host AO will never call.
//
// The default instance keeps its existing probe and token chain. Each
// allowlisted host gets its own check, probing https://<host>/api/v4/user with
// the AO_GITLAB_HOST_TOKENS override when present and the default token
// otherwise. gitlab.com and www.gitlab.com collapse into the default check.
func (c *commandContext) checkGitLabTokens(ctx context.Context, gitlabCfg config.GitLabConfig) []doctorCheck {
	hosts, includesDotCom := gitlabDoctorHosts(gitlabCfg.AllowedHosts)
	hostTokens := gitlabDoctorHostTokens(gitlabCfg.HostTokens)
	downgradeDefaultAuthRejection := len(hosts) > 0 && !includesDotCom

	token, source, tokenErr := c.gitlabToken(ctx)

	var (
		wg           sync.WaitGroup
		defaultCheck doctorCheck
		hostChecks   = make([]doctorCheck, len(hosts))
	)
	defaultProbe := gitlabProbe{name: "gitlab-token", restBase: c.deps.DoctorGitLabRESTBase}
	wg.Add(1)
	go func() {
		defer wg.Done()
		if tokenErr != nil {
			defaultCheck = doctorCheck{Level: doctorWarn, Section: doctorSectionGitLab, Name: defaultProbe.name, Message: tokenErr.Error()}
			return
		}
		defaultCheck = c.checkGitLabToken(ctx, defaultProbe, token, source, downgradeDefaultAuthRejection)
	}()

	for i, host := range hosts {
		wg.Add(1)
		go func(idx int, host string) {
			defer wg.Done()
			probe := gitlabProbe{
				name:     "gitlab-token:" + host,
				host:     host,
				restBase: c.deps.DoctorGitLabHostRESTBase(host),
			}
			if hostToken, hasOverride := hostTokens[host]; hasOverride {
				if hostToken == "" {
					hostChecks[idx] = doctorCheck{
						Level:   doctorWarn,
						Section: doctorSectionGitLab,
						Name:    probe.name,
						Message: fmt.Sprintf("AO_GITLAB_HOST_TOKENS override for %s is empty", host),
					}
					return
				}
				hostChecks[idx] = c.checkGitLabToken(ctx, probe, hostToken, "AO_GITLAB_HOST_TOKENS", downgradeDefaultAuthRejection)
				return
			}
			if tokenErr != nil {
				hostChecks[idx] = doctorCheck{Level: doctorWarn, Section: doctorSectionGitLab, Name: probe.name, Message: tokenErr.Error()}
				return
			}
			hostChecks[idx] = c.checkGitLabToken(ctx, probe, token, source, downgradeDefaultAuthRejection)
		}(i, host)
	}
	wg.Wait()

	checks := make([]doctorCheck, 0, len(hosts)+1)
	checks = append(checks, defaultCheck)
	checks = append(checks, hostChecks...)
	return checks
}

// gitlabDoctorHosts normalizes and de-duplicates the configured allowlist,
// preserving configuration order so doctor output is stable. The default
// instance is dropped from hosts (it is covered by the default check), while
// includesDotCom reports whether gitlab.com or www.gitlab.com was explicitly
// listed.
func gitlabDoctorHosts(allowed []string) (hosts []string, includesDotCom bool) {
	hosts = make([]string, 0, len(allowed))
	seen := make(map[string]bool, len(allowed))
	for _, raw := range allowed {
		host := scmgitlab.NormalizeHost(raw)
		if host == "" {
			continue
		}
		if scmgitlab.IsGitLabDotCom(host) {
			includesDotCom = true
			continue
		}
		if seen[host] {
			continue
		}
		seen[host] = true
		hosts = append(hosts, host)
	}
	return hosts, includesDotCom
}

// gitlabDoctorHostTokens re-keys the configured per-host token overrides by
// normalized host. config.Load stores the keys exactly as written in
// AO_GITLAB_HOST_TOKENS, while the provider normalizes them before lookup;
// doctor must match the provider or it validates a different credential than
// the daemon uses. Blank values are preserved as empty strings so doctor warns
// instead of falling back to the default token (the daemon returns ErrNoToken).
func gitlabDoctorHostTokens(hostTokens map[string]string) map[string]string {
	normalized := make(map[string]string, len(hostTokens))
	for _, rawHost := range slices.Sorted(maps.Keys(hostTokens)) {
		host := scmgitlab.NormalizeHost(rawHost)
		if host == "" {
			continue
		}
		normalized[host] = strings.TrimSpace(hostTokens[rawHost])
	}
	return normalized
}

func isUnreachableHostError(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return true
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

// checkGitLabToken probes one GitLab instance described by probe, using the
// already-selected token and its source.
func (c *commandContext) checkGitLabToken(ctx context.Context, probe gitlabProbe, token, source string, downgradeDefaultAuthRejection bool) doctorCheck {
	name, restBase := probe.name, probe.restBase
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, strings.TrimRight(restBase, "/")+"/user", http.NoBody)
	if err != nil {
		return doctorCheck{Level: doctorFail, Section: doctorSectionGitLab, Name: name, Message: err.Error()}
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", gitlabDoctorUserAgent)
	// Bearer works for both OAuth2 tokens and personal access tokens, matching
	// the SCM provider. PRIVATE-TOKEN only accepts personal access tokens.
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.deps.HTTPClient.Do(req)
	if err != nil {
		// A self-managed instance is routinely unreachable from wherever the
		// user happens to be (VPN down, split DNS). Downgrade only DNS, dial,
		// and timeout failures; TLS and other transport errors still fail.
		if probe.host != "" && isUnreachableHostError(err) {
			return doctorCheck{Level: doctorWarn, Section: doctorSectionGitLab, Name: name, Message: fmt.Sprintf("%s token not validated: %s is unreachable from this machine (%v)", source, probe.host, err)}
		}
		return doctorCheck{Level: doctorFail, Section: doctorSectionGitLab, Name: name, Message: fmt.Sprintf("%s token validation failed: %v", source, err)}
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		if probe.host == "" && downgradeDefaultAuthRejection {
			return doctorCheck{Level: doctorWarn, Section: doctorSectionGitLab, Name: name, Message: fmt.Sprintf("%s token rejected by GitLab (HTTP %d)", source, resp.StatusCode)}
		}
		return doctorCheck{Level: doctorFail, Section: doctorSectionGitLab, Name: name, Message: fmt.Sprintf("%s token rejected by GitLab (HTTP %d)", source, resp.StatusCode)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return doctorCheck{Level: doctorWarn, Section: doctorSectionGitLab, Name: name, Message: fmt.Sprintf("%s token probe returned HTTP %d", source, resp.StatusCode)}
	}

	var user struct {
		Username string `json:"username"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&user); err != nil {
		return doctorCheck{Level: doctorFail, Section: doctorSectionGitLab, Name: name, Message: fmt.Sprintf("%s token probe decode failed: %v", source, err)}
	}
	login := user.Username
	if login == "" {
		login = "unknown user"
	}
	return doctorCheck{Level: doctorPass, Section: doctorSectionGitLab, Name: name, Message: fmt.Sprintf("%s token valid for %s", source, login)}
}

func (c *commandContext) gitlabToken(ctx context.Context) (token, source string, err error) {
	for _, name := range []string{"AO_GITLAB_TOKEN", "GITLAB_TOKEN"} {
		if v := strings.TrimSpace(os.Getenv(name)); v != "" {
			return v, name, nil
		}
	}
	path, lookErr := c.deps.LookPath("glab")
	if lookErr != nil || path == "" {
		return "", "", errors.New("no GitLab token found (set AO_GITLAB_TOKEN/GITLAB_TOKEN or run `glab auth login`)")
	}
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	out, cmdErr := c.deps.CommandOutput(reqCtx, path, "auth", "status", "--show-token")
	if cmdErr != nil {
		return "", "", fmt.Errorf("glab is installed but no token was available (`glab auth status --show-token` failed: %w)", cmdErr)
	}
	token = parseGLabTokenLine(string(out))
	if token == "" {
		return "", "", errors.New("glab is installed but returned no auth token")
	}
	return token, "glab", nil
}

// parseGLabTokenLine extracts the token value from `glab auth status --show-token`
// output. The token appears on a line containing "Token" followed by a colon
// and the token value (e.g. "✓ Token found: glpat-xxx"). This mirrors the
// parsing logic in the GitLab SCM adapter (gitlab/auth.go) without importing
// the adapter package into the CLI.
func parseGLabTokenLine(output string) string {
	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimSpace(line)
		tokenIdx := strings.Index(line, "Token")
		if tokenIdx < 0 {
			continue
		}
		colonIdx := strings.Index(line[tokenIdx:], ":")
		if colonIdx < 0 {
			continue
		}
		val := strings.TrimSpace(line[tokenIdx+colonIdx+1:])
		if val != "" {
			return val
		}
	}
	return ""
}

var (
	ansiRE       = regexp.MustCompile(`\x1b\[[0-9;]*[A-Za-z]`)
	gitVersionRE = regexp.MustCompile(`(?i)\bgit version\s+(\d+(?:\.\d+){1,3})`)
)

func parseGitVersion(out string) (string, error) {
	clean := ansiRE.ReplaceAllString(out, "")
	m := gitVersionRE.FindStringSubmatch(clean)
	if len(m) < 2 {
		return "", fmt.Errorf("parse git version from %q", strings.TrimSpace(clean))
	}
	return m[1], nil
}

func firstOutputLine(out []byte) string {
	clean := strings.TrimSpace(ansiRE.ReplaceAllString(string(out), ""))
	if clean == "" {
		return ""
	}
	line := strings.SplitN(clean, "\n", 2)[0]
	return strings.TrimSpace(line)
}

func compareDottedVersion(a, b string) (int, error) {
	ap, err := dottedVersionParts(a)
	if err != nil {
		return 0, err
	}
	bp, err := dottedVersionParts(b)
	if err != nil {
		return 0, err
	}
	maxLen := len(ap)
	if len(bp) > maxLen {
		maxLen = len(bp)
	}
	for i := 0; i < maxLen; i++ {
		var av, bv int
		if i < len(ap) {
			av = ap[i]
		}
		if i < len(bp) {
			bv = bp[i]
		}
		switch {
		case av < bv:
			return -1, nil
		case av > bv:
			return 1, nil
		}
	}
	return 0, nil
}

func dottedVersionParts(s string) ([]int, error) {
	raw := strings.Split(s, ".")
	parts := make([]int, 0, len(raw))
	for _, part := range raw {
		if part == "" {
			return nil, fmt.Errorf("empty version segment in %q", s)
		}
		n, err := strconv.Atoi(part)
		if err != nil {
			return nil, fmt.Errorf("parse version segment %q in %q: %w", part, s, err)
		}
		parts = append(parts, n)
	}
	return parts, nil
}

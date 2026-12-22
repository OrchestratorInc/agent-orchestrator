// Package systemcheck reports local executable prerequisites.
package systemcheck

import (
	"context"

	"os"
	"runtime"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
	"github.com/aoagents/agent-orchestrator/backend/internal/tmuxbin"
)

// Requirement is one named startup gate check.
type Requirement struct {
	ID        string `json:"id" enum:"git,tmux,harness,gh,github-auth" description:"Stable requirement identifier."`
	Label     string `json:"label" description:"Human-readable requirement name."`
	Satisfied bool   `json:"satisfied" description:"Whether this requirement is currently met."`
	Required  bool   `json:"required" description:"Whether this requirement blocks the overall Ready state."`
	Detail    string `json:"detail,omitempty" description:"Extra context: the resolved path when satisfied, or why it is not."`
}

// Report is a requirements result suitable for either the lightweight startup
// preflight or a deeper, user-triggered environment check.
type Report struct {
	Ready        bool          `json:"ready" description:"True iff every requirement with Required=true is satisfied. Requirements with Required=false (e.g. gh) are advisory and never block readiness."`
	Requirements []Requirement `json:"requirements" description:"Individual checks in stable order for the selected probe."`
}

// HarnessCatalog is the subset of agent.Service the harness requirement needs.
// The implementation delegates freshness to the shared readiness coordinator.
type HarnessCatalog interface {
	RefreshFresh(ctx context.Context) (agentsvc.Inventory, error)
	FindInstalledBinary(ctx context.Context) (agentsvc.Info, agentsvc.Presence)
}

// GitHubAuthTerminalOpener starts the reviewed GitHub CLI login command in a
// daemon-owned PTY. The renderer never supplies command arguments.
type GitHubAuthTerminalOpener interface {
	OpenCommandTerminal(context.Context, shellterm.OpenCommandTerminalInput) (shellterm.ShellTerminal, error)
}

// Service runs the startup requirements gate.
type Service struct {
	harnesses   HarnessCatalog
	executables ports.ExecutableFinder
}

func (s *Service) SetGitHubAuthTerminalOpener(GitHubAuthTerminalOpener) {}

// New returns a Service backed by the supplied host executable adapter and
// harness catalog (an *agent.Service in production).
func New(harnesses HarnessCatalog, executables ports.ExecutableFinder) *Service {
	return &Service{harnesses: harnesses, executables: executables}
}

func NewWithCommandRunner(harnesses HarnessCatalog, executables ports.ExecutableFinder, _ ports.CommandRunner) *Service {
	return New(harnesses, executables)
}

type executableFinderFunc func(string) (string, error)

func (f executableFinderFunc) LookPath(file string) (string, error) { return f(file) }

// NewWithLookPath returns a Service with an injected lookPath, for tests that
// need deterministic binary-resolution results without touching the real PATH.
func NewWithLookPath(harnesses HarnessCatalog, lookPath func(string) (string, error)) *Service {
	return New(harnesses, executableFinderFunc(lookPath))
}

// CheckStartup runs only the inexpensive prerequisite probes needed before AO
// presents its primary session UI. It deliberately excludes authentication
// probes because they can invoke CLIs or credential stores and must not delay
// first render.
func (s *Service) CheckStartup(ctx context.Context) (Report, error) {
	if err := ctx.Err(); err != nil {
		return Report{}, err
	}
	return reportFor([]Requirement{
		s.checkGit(),
		s.checkTmux(),
		s.checkStartupHarness(ctx),
	}), nil
}

func (s *Service) CheckGitHubAuth(ctx context.Context) (Requirement, error) {
	if err := ctx.Err(); err != nil {
		return Requirement{}, err
	}
	return Requirement{}, apierr.Invalid("LOCAL_ONLY", "GitHub authentication is unavailable in local mode.", nil)
}

func (s *Service) OpenGitHubAuthTerminal(ctx context.Context) (shellterm.ShellTerminal, error) {
	if err := ctx.Err(); err != nil {
		return shellterm.ShellTerminal{}, err
	}
	return shellterm.ShellTerminal{}, apierr.Invalid("LOCAL_ONLY", "GitHub authentication is unavailable in local mode.", nil)
}

// Check runs the complete, user-triggered requirements probe, including a
// fresh agent inventory. Startup callers should use CheckStartup instead.
func (s *Service) Check(ctx context.Context) (Report, error) {
	if err := ctx.Err(); err != nil {
		return Report{}, err
	}

	requirements := []Requirement{
		s.checkGit(),
		s.checkTmux(),
		s.checkHarness(ctx),
	}

	return reportFor(requirements), nil
}

func reportFor(requirements []Requirement) Report {
	ready := true
	for _, req := range requirements {
		if req.Required && !req.Satisfied {
			ready = false
			break
		}
	}
	return Report{Ready: ready, Requirements: requirements}
}

func (s *Service) checkGit() Requirement {
	path, err := s.executables.LookPath("git")
	if err != nil || path == "" {
		return Requirement{ID: "git", Label: "git", Required: true, Detail: "git was not found on PATH."}
	}
	return Requirement{ID: "git", Label: "git", Satisfied: true, Required: true, Detail: path}
}

func (s *Service) checkTmux() Requirement {
	if runtime.GOOS == "windows" {
		// tmux is a macOS/Linux-only requirement: AO uses the built-in ConPTY
		// terminal runtime on Windows instead, so this always passes there.
		return Requirement{
			ID: "tmux", Label: "tmux", Satisfied: true, Required: false,
			Detail: "Not required on Windows — Orchestrator uses the built-in ConPTY terminal runtime instead of tmux.",
		}
	}
	configured := strings.TrimSpace(os.Getenv("AO_TMUX_BINARY"))
	resolution, err := tmuxbin.ResolveWith(configured, os.Executable, s.executables.LookPath)
	if err != nil || resolution.Path == "" {
		detail := "tmux was not found on PATH; install it locally to use terminal sessions."
		if configured != "" {
			detail = "Orchestrator's bundled tmux is missing or not executable: " + configured
		}
		return Requirement{
			ID: "tmux", Label: "tmux", Required: false,
			Detail: detail,
		}
	}
	return Requirement{ID: "tmux", Label: "tmux", Satisfied: true, Required: false, Detail: resolution.Path}
}

func (s *Service) checkHarness(ctx context.Context) Requirement {
	const label = "agent harness"
	inv, err := s.harnesses.RefreshFresh(ctx)
	if err != nil {
		return Requirement{ID: "harness", Label: label, Required: false, Detail: err.Error()}
	}
	if len(inv.Installed) == 0 {
		return Requirement{
			ID: "harness", Label: label, Required: false,
			Detail: "No agent CLI (Claude Code, Codex, etc.) was found on PATH.",
		}
	}
	labels := make([]string, 0, len(inv.Installed))
	for _, info := range inv.Installed {
		labels = append(labels, info.Label)
	}
	return Requirement{ID: "harness", Label: label, Satisfied: true, Required: false, Detail: strings.Join(labels, ", ")}
}

// checkStartupHarness verifies only that one supported agent executable can
// be resolved. Authentication is intentionally deferred: many agent CLIs
// determine it by starting a process, which must not delay first render.
func (s *Service) checkStartupHarness(ctx context.Context) Requirement {
	const label = "agent harness"
	info, search := s.harnesses.FindInstalledBinary(ctx)
	if search == agentsvc.PresenceUnconfirmed {
		// A slow or failed check is not proof that no agent is installed, so it
		// must not block startup. The checks keep running in the background, and
		// a session still verifies its agent before it launches.
		return Requirement{
			ID: "harness", Label: label,
			Detail: "Orchestrator could not finish checking for an agent CLI in time. It keeps checking in the background.",
		}
	}
	if search != agentsvc.PresenceFound {
		return Requirement{
			ID: "harness", Label: label, Required: false,
			Detail: "No agent CLI (Claude Code, Codex, etc.) was found on PATH or in a supported install location.",
		}
	}
	return Requirement{ID: "harness", Label: label, Satisfied: true, Required: false, Detail: info.Label}
}

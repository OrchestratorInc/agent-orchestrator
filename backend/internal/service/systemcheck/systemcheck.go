// Package systemcheck reports lightweight executable prerequisites the desktop
// app checks before showing the board: git, one agent
// executable, and the advisory GitHub CLI. It also supports a deeper,
// user-triggered agent-harness inventory check, which is intentionally
// excluded from first-render startup.
package systemcheck

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync/atomic"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/agent"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/shellterm"
)

// Requirement is one named startup gate check.
type Requirement struct {
	ID        string `json:"id" enum:"git,harness,gh,github-auth" description:"Stable requirement identifier."`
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

type executableFinder interface {
	ports.ExecutableFinder
	GitHubCLI(context.Context) (string, error)
}

// Service runs the startup requirements gate.
type Service struct {
	harnesses      HarnessCatalog
	executables    executableFinder
	commands       ports.CommandRunner
	terminals      GitHubAuthTerminalOpener
	startupChecked atomic.Bool
}

// SetGitHubAuthTerminalOpener late-binds the shell terminal service, which is
// created after startup checks during daemon assembly.
func (s *Service) SetGitHubAuthTerminalOpener(terminals GitHubAuthTerminalOpener) {
	s.terminals = terminals
}

// New returns a Service backed by the supplied host executable adapter and
// harness catalog (an *agent.Service in production).
func New(harnesses HarnessCatalog, executables executableFinder) *Service {
	return &Service{harnesses: harnesses, executables: executables}
}

// NewWithCommandRunner returns a Service that can also verify GitHub CLI
// credential configuration. The probe never captures token output.
func NewWithCommandRunner(harnesses HarnessCatalog, executables executableFinder, commands ports.CommandRunner) *Service {
	return &Service{harnesses: harnesses, executables: executables, commands: commands}
}

type executableFinderFunc func(string) (string, error)

func (f executableFinderFunc) LookPath(file string) (string, error) { return f(file) }

func (f executableFinderFunc) GitHubCLI(context.Context) (string, error) { return f("gh") }

// NewWithLookPath returns a Service with an injected lookPath, for tests that
// need deterministic binary-resolution results without touching the real PATH.
func NewWithLookPath(harnesses HarnessCatalog, lookPath func(string) (string, error)) *Service {
	return New(harnesses, executableFinderFunc(lookPath))
}

// CheckStartup skips the login shell on the first request, which gates initial rendering.
func (s *Service) CheckStartup(ctx context.Context) (Report, error) {
	if err := ctx.Err(); err != nil {
		return Report{}, err
	}
	var path string
	if s.startupChecked.Swap(true) {
		path = s.githubPath(ctx)
	} else if found, err := s.executables.LookPath("gh"); err == nil {
		path = found
	}
	return reportFor([]Requirement{
		s.checkGit(),
		s.checkStartupHarness(ctx),
		ghRequirement(path),
	}), ctx.Err()
}

// OpenGitHubAuthTerminal starts the fixed GitHub CLI login flow. Executable
// resolution remains daemon-owned so callers cannot choose an arbitrary
// command or binary.
func (s *Service) OpenGitHubAuthTerminal(ctx context.Context) (shellterm.ShellTerminal, error) {
	if err := ctx.Err(); err != nil {
		return shellterm.ShellTerminal{}, err
	}
	path := s.githubPath(ctx)
	if err := ctx.Err(); err != nil {
		return shellterm.ShellTerminal{}, err
	}
	if path == "" {
		return shellterm.ShellTerminal{}, apierr.Invalid("GITHUB_CLI_UNAVAILABLE", "GitHub CLI was not found on PATH.", nil)
	}
	if s.terminals == nil {
		return shellterm.ShellTerminal{}, apierr.Internal("GITHUB_AUTH_TERMINAL_UNAVAILABLE", "GitHub authentication terminal service is unavailable.")
	}
	return s.terminals.OpenCommandTerminal(ctx, shellterm.OpenCommandTerminalInput{
		Owner: "github-auth",
		// Keep the native interactive flow so users can choose GitHub.com or
		// Enterprise, HTTPS or SSH, and any authentication mode supported by their
		// installed gh version. The renderer forwards the terminal protocol replies
		// these prompts require.
		Argv:  []string{path, "auth", "login"},
		Title: "Connect GitHub",
	})
}

// Check runs the complete, user-triggered requirements probe, including a
// fresh agent inventory. Startup callers should use CheckStartup instead.
func (s *Service) Check(ctx context.Context) (Report, error) {
	if err := ctx.Err(); err != nil {
		return Report{}, err
	}

	path := s.githubPath(ctx)
	requirements := []Requirement{
		s.checkGit(),
		s.checkHarness(ctx),
		ghRequirement(path),
	}
	if auth, err := s.checkGitHubAuth(ctx, path); err == nil && auth.ID == "github-auth" {
		requirements = append(requirements, auth)
	} else if ctx.Err() != nil {
		return Report{}, ctx.Err()
	}

	return reportFor(requirements), ctx.Err()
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

func (s *Service) checkHarness(ctx context.Context) Requirement {
	const label = "agent harness"
	inv, err := s.harnesses.RefreshFresh(ctx)
	if err != nil {
		return Requirement{ID: "harness", Label: label, Required: true, Detail: err.Error()}
	}
	if len(inv.Installed) == 0 {
		return Requirement{
			ID: "harness", Label: label, Required: true,
			Detail: "No agent CLI (Claude Code, Codex, etc.) was found on PATH.",
		}
	}
	labels := make([]string, 0, len(inv.Installed))
	for _, info := range inv.Installed {
		labels = append(labels, info.Label)
	}
	return Requirement{ID: "harness", Label: label, Satisfied: true, Required: true, Detail: strings.Join(labels, ", ")}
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
			ID: "harness", Label: label, Required: true,
			Detail: "No agent CLI (Claude Code, Codex, etc.) was found on PATH or in a supported install location.",
		}
	}
	return Requirement{ID: "harness", Label: label, Satisfied: true, Required: true, Detail: info.Label}
}

func (s *Service) githubPath(ctx context.Context) string {
	path, err := s.executables.GitHubCLI(ctx)
	if err != nil {
		return ""
	}
	return path
}

// ghRequirement reports the GitHub CLI. It is advisory only (Required: false):
// agent sessions use it to open pull requests and read issues, but AO itself
// never depends on it, so its absence must never block Ready.
func ghRequirement(path string) Requirement {
	if path == "" {
		return missingGH()
	}
	return Requirement{ID: "gh", Label: "gh", Satisfied: true, Detail: path}
}

func missingGH() Requirement {
	return Requirement{
		ID: "gh", Label: "gh",
		Detail: "gh was not found on PATH. It lets agent sessions open pull requests and read issues, but Orchestrator runs fine without it.",
	}
}

// CheckGitHubAuth runs the bounded, advisory GitHub credential probe separately
// from the startup gate so a slow credential store cannot delay first render.
func (s *Service) CheckGitHubAuth(ctx context.Context) (Requirement, error) {
	if err := ctx.Err(); err != nil {
		return Requirement{}, err
	}
	return s.checkGitHubAuth(ctx, s.githubPath(ctx))
}

func (s *Service) checkGitHubAuth(ctx context.Context, path string) (Requirement, error) {
	if err := ctx.Err(); err != nil {
		return Requirement{}, err
	}
	if path == "" {
		return missingGH(), nil
	}
	if s.commands == nil {
		return Requirement{}, apierr.Internal("GITHUB_AUTH_CHECK_UNAVAILABLE", "GitHub authentication check is unavailable.")
	}
	signedIn := Requirement{ID: "github-auth", Label: "GitHub access", Satisfied: true, Detail: "GitHub CLI is signed in."}
	signedOut := Requirement{
		ID: "github-auth", Label: "GitHub access",
		Detail: "Sign in with `gh auth login` so agent sessions can open pull requests and read issues.",
	}
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	var stdout, stderr bytes.Buffer
	err := s.commands.Run(probeCtx, []string{path, "auth", "status", "--active", "--json", "hosts"}, &stdout, &stderr)
	var status struct {
		Hosts map[string][]struct {
			Active bool   `json:"active"`
			State  string `json:"state"`
		} `json:"hosts"`
	}
	if ctx.Err() != nil {
		return Requirement{}, ctx.Err()
	}
	if err == nil && probeCtx.Err() == nil && json.Unmarshal(stdout.Bytes(), &status) == nil && status.Hosts != nil {
		// An empty host map is a definitive sign-out, not a validation failure.
		if len(status.Hosts) == 0 {
			return signedOut, nil
		}
		for _, accounts := range status.Hosts {
			for _, account := range accounts {
				if account.Active && account.State == "success" {
					return signedIn, nil
				}
			}
		}
	}
	firstLine, _, _ := strings.Cut(stderr.String(), "\n")
	legacy := err != nil && probeCtx.Err() == nil && (firstLine == "unknown flag: --active" || firstLine == "unknown flag: --json")

	// Unsupported/malformed JSON or failed validation falls back to the local
	// credential check so an offline user is not prompted to sign in again.
	tokenCtx, cancelToken := context.WithTimeout(ctx, 3*time.Second)
	defer cancelToken()
	err = s.commands.Run(tokenCtx, []string{path, "auth", "token"}, io.Discard, io.Discard)
	if ctx.Err() != nil {
		return Requirement{}, ctx.Err()
	}
	if err == nil && tokenCtx.Err() == nil {
		return signedIn, nil
	}
	// Share the token deadline so older gh cannot add another timeout.
	if legacy && tokenCtx.Err() == nil {
		stderr.Reset()
		err = s.commands.Run(tokenCtx, []string{path, "auth", "status"}, io.Discard, &stderr)
		if ctx.Err() != nil {
			return Requirement{}, ctx.Err()
		}
		if err != nil && tokenCtx.Err() == nil && strings.HasPrefix(stderr.String(), "You are not logged into any GitHub hosts.") {
			return signedOut, nil
		}
	}
	return Requirement{}, apierr.Internal("GITHUB_AUTH_CHECK_FAILED", "Could not check GitHub authentication.")
}

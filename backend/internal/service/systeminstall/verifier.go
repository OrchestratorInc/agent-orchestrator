package systeminstall

import (
	"context"
	"os"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// defaultVerifyTimeout bounds the post-install version probe. The first launch
// of a freshly downloaded CLI can block far beyond its normal startup while
// macOS assesses the new binary: Cursor's `cursor-agent --version` took ~12s
// on an Intel Mac right after install versus under 1s afterwards (#5887), and
// harnesses installed together queue behind each other's assessment.
const defaultVerifyTimeout = 60 * time.Second

// VerifyResult is the non-authenticating evidence collected after an install.
type VerifyResult struct {
	ResolvedPath string
	Output       string
}

// Verifier resolves the executable through the same adapter sessions use and
// runs a bounded version probe against that exact path.
type Verifier struct {
	agents   ports.AgentResolver
	commands ports.CommandRunner
	timeout  time.Duration
}

// NewVerifier creates a non-authenticating harness installation verifier.
func NewVerifier(agents ports.AgentResolver, commands ports.CommandRunner) *Verifier {
	return &Verifier{agents: agents, commands: commands, timeout: defaultVerifyTimeout}
}

// Resolve returns the executable selected by the harness adapter without
// probing authentication. Adapters may run a non-authenticating identity check.
func (v *Verifier) Resolve(ctx context.Context, target Target) (string, error) {
	if !IsAgentTarget(target) {
		return "", errors.Errorf("systeminstall: %s is not a harness", target)
	}
	if v.agents == nil {
		return "", errors.Errorf("systeminstall: harness verifier is not configured")
	}
	agent, ok := v.agents.Agent(domain.AgentHarness(target))
	if !ok {
		return "", errors.Errorf("systeminstall: no adapter registered for %s", target)
	}
	resolver, ok := agent.(ports.AgentBinaryResolver)
	if !ok {
		return "", errors.Errorf("systeminstall: adapter for %s cannot resolve its binary", target)
	}
	path, err := resolver.ResolveBinary(ctx)
	if err != nil {
		return "", errors.Errorf("resolve installed %s binary: %w", target, err)
	}
	if path == "" {
		return "", errors.Errorf("resolve installed %s binary: empty path", target)
	}
	return path, nil
}

// Verify resolves and version-probes the installed harness executable.
func (v *Verifier) Verify(ctx context.Context, target Target) (VerifyResult, error) {
	if v.commands == nil {
		return VerifyResult{}, errors.Errorf("systeminstall: harness verifier is not configured")
	}

	probeCtx, cancel := context.WithTimeout(ctx, v.timeout)
	defer cancel()
	path, err := v.Resolve(probeCtx, target)
	if err != nil {
		if ctx.Err() == nil && errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
			return VerifyResult{}, errors.Errorf("%s binary identity check timed out after %s (a newly installed CLI can be slow on its first launch; choose Verify again): %w", target, v.timeout, context.DeadlineExceeded)
		}
		return VerifyResult{}, err
	}
	out := &capturedOutput{max: maxOutputBytes}
	if err := v.commands.Run(probeCtx, versionCommand(target, path), out, out); err != nil {
		result := VerifyResult{ResolvedPath: path, Output: out.String()}
		// The runner kills the probe at the deadline, so err alone only says
		// "signal: killed". Name the timeout so the failure is actionable.
		if ctx.Err() == nil && errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
			return result, errors.Errorf("run %s version probe: timed out after %s (a newly installed CLI can be slow on its first launch; choose Verify again): %w", target, v.timeout, context.DeadlineExceeded)
		}
		return result, errors.Errorf("run %s version probe: %w", target, err)
	}
	return VerifyResult{ResolvedPath: path, Output: out.String()}, nil
}

// versionCommand is the argv that prints target's version. Unreal Agent's runner
// has no version flag, so the terminal program installed beside it answers; a
// runner installed alone only proves that it starts.
func versionCommand(target Target, path string) []string {
	if target == TargetUnreal {
		terminal := filepath.Join(filepath.Dir(path), "unreal-agent-tui")
		if info, err := os.Stat(terminal); err == nil && info.Mode().IsRegular() {
			return []string{terminal, "-version"}
		}
		return []string{path, "-h"}
	}
	return append([]string{path}, versionArgs(target)...)
}

// versionArgs is the native version command; most CLIs take --version, but
// Docker Agent only has a `version` subcommand and rejects the flag.
func versionArgs(target Target) []string {
	if target == TargetDockerAgent {
		return []string{"version"}
	}
	return []string{"--version"}
}

// Package kiro adapts Kiro's interactive terminal UI for AO code reviews.
package kiro

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	workeragent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kiro"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const reviewerAgentName = "ao-reviewer"

// Reviewer is Kiro's AO code-review adapter.
type Reviewer struct {
	resolveBinary func(context.Context) (string, error)
	// engineArgs returns the flags that keep the reviewer on Kiro V2. Nil adds
	// none; tests replace it to avoid running a real CLI.
	engineArgs func(ctx context.Context, binary string) ([]string, error)
}

// New builds the Kiro reviewer adapter.
func New() *Reviewer {
	return &Reviewer{resolveBinary: workeragent.ResolveKiroBinary, engineArgs: workeragent.ReviewerEngineArgs}
}

// Harness identifies Kiro in the reviewer registry.
func (r *Reviewer) Harness() domain.ReviewerHarness { return domain.ReviewerKiro }

var _ ports.Reviewer = (*Reviewer)(nil)
var _ ports.ReviewerCanceller = (*Reviewer)(nil)
var _ ports.ReviewerPromptReadinessProvider = (*Reviewer)(nil)

// ReviewPromptReadinessHints reuses Kiro's worker-TUI prompt markers.
func (*Reviewer) ReviewPromptReadinessHints(ctx context.Context) (ports.PromptReadinessHints, error) {
	return workeragent.New().PromptReadinessHints(ctx, ports.LaunchConfig{})
}

// ReviewCommand launches Kiro as a persistent interactive TUI. It deliberately
// avoids positional input and --no-interactive; AO injects InitialMessage only
// after the pane exists. The process cwd is an AO-owned empty directory, so
// project .kiro agents, MCP config, hooks, steering, skills, and AGENTS.md are
// not inherited. The generated custom agent admits read tools plus a
// deny-by-default shell policy for review inspection/reporting only.
func (r *Reviewer) ReviewCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	binary, err := r.resolveBinary(ctx)
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	argv := []string{binary, "chat"}
	if r.engineArgs != nil {
		// The review sandbox is a set of anchored regexes in toolsSettings,
		// which only Kiro V2 enforces. V3 ignores toolsSettings, rewrites the
		// file into shell rules whose globs are looser than the regexes, and
		// stops at "Trust this workspace?" in AO's reviewer directory. So the
		// reviewer stays on V2 until it has a V3 sandbox of its own, and does
		// not start when the pin cannot be confirmed.
		pin, err := r.engineArgs(ctx, binary)
		if err != nil {
			return ports.ReviewCommandSpec{}, fmt.Errorf("kiro reviewer: %w", err)
		}
		argv = append(argv, pin...)
	}
	argv = append(argv, "--agent", reviewerAgentName)
	if inv.TaskPromptRoot == "" {
		return ports.ReviewCommandSpec{Argv: argv}, nil
	}
	reviewerDir := filepath.Join(inv.TaskPromptRoot, "kiro")
	if err := writeReviewerAgent(reviewerDir, inv); err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	return ports.ReviewCommandSpec{
		Argv:             argv,
		InitialMessage:   inv.Prompt,
		WorkingDirectory: reviewerDir,
	}, nil
}

// ReviewRestoreCommand restores a recorded Kiro reviewer pane by relaunching
// with the reviewer agent/profile and current task context.
func (r *Reviewer) ReviewRestoreCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, bool, error) {
	cmd, err := r.ReviewCommand(ctx, inv)
	return cmd, true, err
}

// ReviewMessage keeps later passes in the same long-lived Kiro TUI.
func (r *Reviewer) ReviewMessage(_ context.Context, inv ports.ReviewInvocation) (string, error) {
	return inv.Prompt, nil
}

// ReviewCancel uses Kiro TUI's cancel-stream key. Ctrl-C is the quit binding,
// so the shared interrupt cancellation mode is intentionally not used here.
func (r *Reviewer) ReviewCancel(context.Context) (ports.ReviewCancelSpec, error) {
	return ports.ReviewCancelSpec{Mode: ports.ReviewCancelInput, Input: "\x1b"}, nil
}

func writeReviewerAgent(reviewerDir string, inv ports.ReviewInvocation) error {
	if inv.SystemPromptFile == "" || inv.WorkspacePath == "" {
		return fmt.Errorf("kiro reviewer requires system prompt and workspace paths")
	}
	system, err := os.ReadFile(inv.SystemPromptFile) //nolint:gosec // AO-owned prompt path
	if err != nil {
		return fmt.Errorf("read Kiro reviewer system prompt: %w", err)
	}
	if err := os.MkdirAll(filepath.Join(reviewerDir, ".kiro", "agents"), 0o700); err != nil {
		return fmt.Errorf("create Kiro reviewer directory: %w", err)
	}
	kiroSystemPath := filepath.Join(reviewerDir, "system.md")
	extra := `

Kiro security and reporting rules:
- Your process runs outside the checkout. Use the read, glob, and grep tools on the absolute worker checkout path from the task.
- Shell is deny-by-default. Only the narrow git inspection and review-reporting command shapes configured by Orchestrator can run.
- The supported git shell shapes are exactly: status with optional --short; diff with --no-ext-diff --no-textconv; log; and show. Additional arguments must be single whitespace-free refs, options, or paths. Filenames with spaces, extra shell quoting, compound commands, redirections, and complex ref expressions are intentionally unsupported; use read, glob, or grep instead.
- Use the single-line base64 pipelines in the task for the GitHub JSON and AO Markdown bodies. Use base64 -D on systems that require it.
- Never request or attempt any write, unrestricted shell, commit, push, extension, MCP server, skill, steering, or project agent resource.
`
	if err := hookutil.AtomicWriteFile(kiroSystemPath, append(system, extra...), 0o600); err != nil {
		return fmt.Errorf("write Kiro reviewer system prompt: %w", err)
	}

	agentPath := filepath.Join(reviewerDir, ".kiro", "agents", reviewerAgentName+".json")
	// Current Kiro CLIs refuse an absolute file:// prompt and one that leaves
	// the directory Kiro runs in, and then refuse the whole agent. The prompt
	// sits in reviewerDir, two directories above the agent file, so a relative
	// reference stays inside it.
	prompt, err := relativePromptReference(agentPath, kiroSystemPath)
	if err != nil {
		return err
	}
	config := map[string]any{
		"name":           reviewerAgentName,
		"description":    "Orchestrator read-only code reviewer",
		"prompt":         prompt,
		"mcpServers":     map[string]any{},
		"includeMcpJson": false,
		"resources":      []any{},
		"tools":          []string{"read", "glob", "grep", "shell"},
		"allowedTools":   []string{"read", "glob", "grep"},
		"toolsSettings": map[string]any{
			"shell": map[string]any{
				"allowedCommands":   shellAllowedCommands(inv),
				"deniedCommands":    []string{".*(?:git[[:space:]]+(?:commit|push)|--output(?:=|[[:space:]])|>|>>|tee[[:space:]]).*"},
				"autoAllowReadonly": false,
				"denyByDefault":     true,
			},
		},
	}
	data, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return fmt.Errorf("encode Kiro reviewer agent: %w", err)
	}
	if err := hookutil.AtomicWriteFile(agentPath, append(data, '\n'), 0o600); err != nil {
		return fmt.Errorf("write Kiro reviewer agent: %w", err)
	}
	return nil
}

// relativePromptReference returns a file:// URI for promptFile relative to
// the agent file's directory, which is what Kiro resolves it against.
func relativePromptReference(agentPath, promptFile string) (string, error) {
	rel, err := filepath.Rel(filepath.Dir(agentPath), promptFile)
	if err != nil {
		return "", fmt.Errorf("kiro reviewer prompt path: %w", err)
	}
	rel = filepath.ToSlash(rel)
	if rel != ".." && !strings.HasPrefix(rel, "../") {
		rel = "./" + rel
	}
	return "file://" + rel, nil
}

func shellAllowedCommands(inv ports.ReviewInvocation) []string {
	workspace := regexp.QuoteMeta(filepath.ToSlash(inv.WorkspacePath))
	session := regexp.QuoteMeta(string(inv.WorkerSessionID))
	gitPrefix := `git --no-pager -C ['"]?` + workspace + `['"]? `
	safeArg := `[A-Za-z0-9_./:=,@{}^~+\-]+`
	base64Pipe := `printf '%s' '[A-Za-z0-9+/=]+' \| base64 (?:--decode|-D) \| `
	// Kiro accepts regex policies rather than structured argv. Anchor every
	// pattern to the complete command and intentionally support only the exact
	// whitespace-free argument shapes described in the reviewer prompt above.
	return []string{
		`^` + gitPrefix + `status(?: --short)?$`,
		`^` + gitPrefix + `diff --no-ext-diff --no-textconv(?: ` + safeArg + `)*(?: --(?: ` + safeArg + `)*)?$`,
		`^` + gitPrefix + `log(?: ` + safeArg + `)*$`,
		`^` + gitPrefix + `show(?: ` + safeArg + `)*(?: --(?: ` + safeArg + `)*)?$`,
		`^` + base64Pipe + ports.ReviewPostCommandPattern + `$`,
		`^` + base64Pipe + `ao review submit --session ` + session + ` ` + ports.ReviewRunArgsPattern + `$`,
	}
}

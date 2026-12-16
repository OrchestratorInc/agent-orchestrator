// Package codex adapts the codex worker agent for code-review sessions.
package codex

import (
	"context"
	"os"

	workeragent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer/agentrestore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Reviewer is the codex code-review adapter.
type Reviewer struct {
	agent ports.Agent
}

// New builds the codex reviewer adapter.
func New() *Reviewer {
	return &Reviewer{agent: workeragent.New()}
}

// Harness identifies this reviewer in the reviewer registry.
func (r *Reviewer) Harness() domain.ReviewerHarness {
	return domain.ReviewerCodex
}

// InvalidateBinaryResolution forgets the worker plugin's cached executable, so
// the next review runs the release an install just switched to.
func (r *Reviewer) InvalidateBinaryResolution() {
	if invalidator, ok := r.agent.(ports.AgentBinaryResolutionInvalidator); ok {
		invalidator.InvalidateBinaryResolution()
	}
}

var _ ports.Reviewer = (*Reviewer)(nil)
var _ ports.ReviewerCanceller = (*Reviewer)(nil)
var _ ports.ReviewerRestorer = (*Reviewer)(nil)
var _ ports.ReviewerChatProfile = (*Reviewer)(nil)

// ReviewChatHarness selects Codex's typed app-server driver for review runs.
func (r *Reviewer) ReviewChatHarness() domain.AgentHarness { return domain.HarnessCodex }

// ReviewCommand launches the reviewer with an enforced read-only filesystem
// sandbox. Auto approval lets the headless session request the narrowly needed
// network access for posting the review and reporting its result.
func (r *Reviewer) ReviewCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	argv, err := r.agent.GetLaunchCommand(ctx, ports.LaunchConfig{
		Config:           inv.Config,
		DataDir:          inv.DataDir,
		Env:              inv.EndpointEnv,
		SessionID:        inv.ReviewerID,
		WorkspacePath:    inv.WorkspacePath,
		Prompt:           inv.Prompt,
		SystemPrompt:     inv.SystemPrompt,
		SystemPromptFile: inv.SystemPromptFile,
		Permissions:      ports.PermissionModeAuto,
	})
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	return ports.ReviewCommandSpec{Argv: insertBeforePrompt(argv, codexReadOnlyArgs(inv)...)}, nil
}

// ReviewRestoreCommand resumes the reviewer Codex conversation captured from
// Codex hooks when AO recreates the reviewer pane after worker restore.
func (r *Reviewer) ReviewRestoreCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, bool, error) {
	cmd, ok, err := agentrestore.Command(ctx, r.agent, inv, agentrestore.Options{Permissions: ports.PermissionModeAuto, Env: inv.EndpointEnv})
	if err != nil || !ok {
		return cmd, ok, err
	}
	cmd.Argv = insertBeforePrompt(cmd.Argv, codexReadOnlyArgs(inv)...)
	return cmd, true, nil
}

// ReviewMessage returns the centrally-authored task for an existing pane.
func (r *Reviewer) ReviewMessage(_ context.Context, inv ports.ReviewInvocation) (string, error) {
	return inv.Prompt, nil
}

// ReviewCancel stops the active Codex reviewer turn while preserving the
// terminal pane for inspection. Codex advertises "esc to interrupt", and a
// single Escape stops the active turn without queuing prompt text.
func (r *Reviewer) ReviewCancel(context.Context) (ports.ReviewCancelSpec, error) {
	return ports.ReviewCancelSpec{
		Mode:  ports.ReviewCancelInput,
		Input: "\x1b",
	}, nil
}

func insertBeforePrompt(argv []string, extra ...string) []string {
	// Try to insert before "--" delimiter first (Codex CLI 0.173.0+
	// rejects options placed after "--" as positional arguments).
	for i, arg := range argv {
		if arg == "--" {
			out := make([]string, 0, len(argv)+len(extra))
			out = append(out, argv[:i]...)
			out = append(out, extra...)
			return append(out, argv[i:]...)
		}
	}
	// Fall back to inserting before the last arg if no "--" present
	// (e.g., native resume without "--" separator).
	if len(argv) == 0 {
		return append([]string{}, extra...)
	}
	out := make([]string, 0, len(argv)+len(extra))
	out = append(out, argv[:len(argv)-1]...)
	out = append(out, extra...)
	return append(out, argv[len(argv)-1])
}

func insertBeforeLastArg(argv []string, extra ...string) []string {
	if len(argv) == 0 {
		return append([]string{}, extra...)
	}
	out := make([]string, 0, len(argv)+len(extra))
	out = append(out, argv[:len(argv)-1]...)
	out = append(out, extra...)
	return append(out, argv[len(argv)-1])
}

func codexReadOnlyArgs(inv ports.ReviewInvocation) []string {
	return append([]string{"--sandbox", "read-only"}, workeragent.ReviewerShellArgs(map[string]string{
		"AO_PORT":                     os.Getenv("AO_PORT"),
		"AO_DATA_DIR":                 firstNonEmpty(inv.DataDir, os.Getenv("AO_DATA_DIR")),
		"AO_RUN_FILE":                 firstNonEmpty(inv.RunFilePath, os.Getenv("AO_RUN_FILE")),
		"AO_REVIEW_WORKER_SESSION_ID": string(inv.WorkerSessionID),
	})...)
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

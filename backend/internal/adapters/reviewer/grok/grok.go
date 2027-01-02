// Package grok adapts Grok Build as an experimental user-approved AO reviewer.
package grok

import (
	"context"
	"os"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	workergrok "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/grok"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// HostTrustWarning documents that Grok relies on its normal interactive
// approval flow rather than an AO-enforced read-only sandbox.
const HostTrustWarning = "experimental user-approved reviewer: Grok uses its normal permission prompts because Orchestrator cannot enforce a read-only sandbox"

// Reviewer builds Grok's persistent interactive reviewer command.
type Reviewer struct {
	resolveBinary func(context.Context) (string, error)
}

// New returns the production Grok reviewer adapter.
func New() *Reviewer { return &Reviewer{resolveBinary: workergrok.ResolveGrokBinary} }

// Harness returns Grok's reviewer identity.
func (*Reviewer) Harness() domain.ReviewerHarness { return domain.ReviewerGrok }

var _ ports.Reviewer = (*Reviewer)(nil)
var _ ports.ReviewerCanceller = (*Reviewer)(nil)

// ReviewCommand starts Grok with AO's reviewer role as native rules. It emits
// no permission-mode flag, leaving each tool request visible to the user.
func (r *Reviewer) ReviewCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	binary, err := r.resolveBinary(ctx)
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	if strings.TrimSpace(inv.TaskPromptRoot) == "" {
		return ports.ReviewCommandSpec{Argv: []string{binary}}, nil
	}
	rules, err := os.ReadFile(inv.SystemPromptFile) //nolint:gosec // AO-owned prompt path
	if err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("grok reviewer: read system prompt: %w", err)
	}
	argv := make([]string, 0, 8)
	argv = append(argv, binary, "--no-auto-update", "--rules", string(rules))
	agentbase.AppendModelFlag(&argv, inv.Config, "--model")
	return ports.ReviewCommandSpec{Argv: append(argv, "--", inv.Prompt)}, nil
}

// ReviewRestoreCommand restores a recorded Grok reviewer pane by relaunching
// the reviewer command with the current task context.
func (r *Reviewer) ReviewRestoreCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, bool, error) {
	cmd, err := r.ReviewCommand(ctx, inv)
	return cmd, true, err
}

// ReviewMessage returns the next AO-owned task reference.
func (*Reviewer) ReviewMessage(_ context.Context, inv ports.ReviewInvocation) (string, error) {
	return inv.Prompt, nil
}

// ReviewCancel interrupts Grok's current operation while preserving the pane.
func (*Reviewer) ReviewCancel(context.Context) (ports.ReviewCancelSpec, error) {
	return ports.ReviewCancelSpec{Mode: ports.ReviewCancelInterrupt, Interrupts: 2}, nil
}

package freehand

import (
	"context"
	"os"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var authProbeTimeout = 15 * time.Second

var runStatus = func(ctx context.Context, binary string) error {
	cmd := aoprocess.CommandContext(ctx, binary, "status")
	cmd.WaitDelay = 2 * time.Second
	return cmd.Run()
}

// AuthStatus reports configured when `freehand status` finds a sign-in or an
// API key. Freehand does not validate the credential with its provider.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	probeCtx, cancel := context.WithTimeout(ctx, authProbeTimeout)
	defer cancel()
	err = runStatus(probeCtx, binary)
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ports.AgentAuthStatusUnknown, ctxErr
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, nil
	}
	ports.RecordAuthEvidence(ctx, domain.CommandSource(binary, "status"))
	return ports.AgentAuthStatusConfigured, nil
}

func standingInstructions(inline, file string) (string, error) {
	if text := strings.TrimSpace(inline); text != "" {
		return text, nil
	}
	if file == "" {
		return "", nil
	}
	data, err := os.ReadFile(file) //nolint:gosec // AO-owned prompt path
	if err != nil {
		return "", errors.Errorf("freehand: read standing instructions: %w", err)
	}
	return strings.TrimSpace(string(data)), nil
}

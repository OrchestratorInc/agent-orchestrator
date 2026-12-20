package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type startupTerminal struct {
	runtime runtimeController
	handle  ports.RuntimeHandle
}

func (t startupTerminal) Output(ctx context.Context) (string, error) {
	read, ok := currentStyledScreen(t.runtime)
	if !ok {
		return "", errors.New("native initialization requires styled terminal output")
	}
	return read(ctx, t.handle, 100)
}

// currentStyledScreen returns the read native startup checks use. It prefers
// the viewport, which excludes scrollback: history can end with an old
// composer or picker that a parser would otherwise take as the current screen.
// Runtimes without a separate viewport read fall back to styled output.
func currentStyledScreen(runtime any) (func(context.Context, ports.RuntimeHandle, int) (string, error), bool) {
	if reader, ok := runtime.(ports.StyledTerminalViewportReader); ok {
		return reader.GetStyledViewport, true
	}
	if reader, ok := runtime.(ports.StyledTerminalOutputReader); ok {
		return reader.GetStyledOutput, true
	}
	return nil, false
}

func (t startupTerminal) SendInput(ctx context.Context, input string) error {
	writer, ok := t.runtime.(interface {
		SendInput(context.Context, ports.RuntimeHandle, string) error
	})
	if !ok {
		return errors.New("native initialization requires raw terminal input")
	}
	return writer.SendInput(ctx, t.handle, input)
}

func (m *Manager) initializeAgentTerminal(ctx context.Context, agent ports.Agent, cfg ports.LaunchConfig, handle ports.RuntimeHandle) error {
	initializer, ok := agent.(ports.AgentStartupInitializer)
	if !ok {
		return nil
	}
	if err := initializer.InitializeTerminal(ctx, cfg, startupTerminal{runtime: m.runtime, handle: handle}); err != nil {
		m.logger.Warn("native terminal initialization failed", "sessionID", cfg.SessionID, "error", agentlaunch.RedactError(err, cfg.Env))
		return errors.Errorf("initialize native terminal: %w", err)
	}
	return nil
}

func acquireAgentStartup(ctx context.Context, agent ports.Agent, cfg ports.LaunchConfig) (func(), error) {
	guard, ok := agent.(ports.AgentStartupGuard)
	if !ok {
		return func() {}, nil
	}
	return guard.BeginStartup(ctx, cfg)
}

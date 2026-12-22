package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// PreflightOrchestratorStart runs the launch checks a replacement global
// orchestrator must pass before the caller retires the working coordinator. It
// mirrors the checks Spawn runs before any durable state exists: the harness
// is known, its mode is accepted, and a mandatory Chat launch passes the same
// environment and Chat preflight checks that Spawn will repeat afterwards.
//
// A global replacement is all-or-nothing for the daemon: after the working
// coordinator is retired, a prerequisite that fails here would leave no
// coordinator at all. Running the prerequisites first keeps the old one alive
// on failure.
func (m *Manager) PreflightOrchestratorStart(
	ctx context.Context,
	harness domain.AgentHarness,
	requestedMode domain.SessionMode,
	permissions ports.PermissionMode,
) error {
	if _, ok := m.agents.Agent(harness); !ok {
		return errors.Errorf("spawn: %w: %q", ErrUnknownHarness, harness)
	}
	if err := m.checkGlobalOrchestratorCallerCeiling(ctx, domain.SessionID(caller.From(ctx)), harness, domain.ProjectConfig{}); err != nil {
		return errors.Errorf("spawn: %w", err)
	}
	if harness.ChatOnly() {
		if requestedMode == domain.SessionModeTUI {
			return errors.Errorf("spawn: %w: %s supports Chat only", ErrTerminalUnsupported, harness)
		}
		requestedMode = domain.SessionModeChat
	}
	if harness == domain.HarnessUnreal && permissions == "" {
		permissions = ports.PermissionModeBypassPermissions
	}
	projectConfig := domain.ProjectConfig{}
	if permissions == "" {
		permissions = m.defaultPermissions(ctx, harness, domain.KindOrchestrator, projectConfig)
	}
	agentConfig := applySpawnAgentConfig(
		effectiveAgentConfig(harness, domain.KindOrchestrator, projectConfig),
		ports.AgentConfig{Permissions: permissions},
	)
	modeExplicitlyRequested := requestedMode.Valid() || m.chatOnlyOrchestrator(ctx, domain.KindOrchestrator)
	mode := m.resolveSessionMode(ctx, domain.KindOrchestrator, requestedMode)
	if mode != domain.SessionModeChat {
		return nil
	}
	if m.chat == nil {
		if modeExplicitlyRequested {
			return errors.Errorf("spawn: %w: chat mode is not available in this build", ports.ErrChatUnsupported)
		}
		return nil
	}
	if agentConfig.Permissions == "" && effectiveAgentConfig(harness, domain.KindOrchestrator, projectConfig).Permissions == "" {
		// An agent with no alternate modes keeps its native approval behavior;
		// never select bypass implicitly for agents without an approval channel.
		if catalog, ok := m.chat.(interface {
			PermissionModes(context.Context, domain.AgentHarness) ([]ports.PermissionMode, error)
		}); ok {
			modes, err := catalog.PermissionModes(ctx, harness)
			if err == nil && len(modes) == 1 && modes[0] == ports.PermissionModeDefault && agentConfig.Permissions != ports.PermissionModeDefault {
				agentConfig.Permissions = ports.PermissionModeDefault
			}
		}
	}
	cfg := ports.SpawnConfig{
		Kind:          domain.KindOrchestrator,
		Harness:       harness,
		RequestedMode: requestedMode,
		AgentConfig:   ports.AgentConfig{Permissions: agentConfig.Permissions},
	}
	env, err := m.chatPreflightEnv(cfg, projectConfig.Env)
	if err != nil {
		return errors.Errorf("spawn: %w", err)
	}
	if err := m.preflightChat(ctx, harness, agentConfig.Permissions, env); err != nil {
		fallbackAllowed := errors.Is(err, ports.ErrChatUnsupported) ||
			errors.Is(err, ports.ErrChatDriverUnavailable) ||
			errors.Is(err, ports.ErrChatDriverIncompatible) ||
			errors.Is(err, ports.ErrChatAuthRequired)
		if modeExplicitlyRequested || !fallbackAllowed ||
			errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return errors.Errorf("spawn: %w", agentlaunch.RedactError(err, projectConfig.Env))
		}
	}
	return nil
}

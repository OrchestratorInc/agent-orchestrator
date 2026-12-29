package sessionmanager

import (
	"context"
	"maps"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// LaunchColdChatSwitch builds the launch for a Chat provider switch whose source
// agent has exited and cannot start, then runs start with it. The launch is the
// one a resume would build, for the target harness: its runtime environment, AO
// MCP servers and system prompt. There is no provider conversation to resume;
// start supplies the switch and its handoff note.
//
// The session's agent operation is held until start returns, so a concurrent
// Resume cannot relaunch the old agent while the target takes over, and a switch
// cannot begin while a resume is still running.
func (m *Manager) LaunchColdChatSwitch(
	ctx context.Context,
	id domain.SessionID,
	target domain.AgentHarness,
	start func(context.Context, ChatStart) error,
) error {
	if m.chat == nil {
		return errors.New("chat mode is not available in this build")
	}
	if err := m.beginAgentOperation(ctx, id, agentOperationProviderSwitch); err != nil {
		if errors.Is(err, errAgentOperationInProgress) {
			return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: "another session operation is in progress", Cause: err}
		}
		return err
	}
	defer m.endAgentOperation(id, agentOperationProviderSwitch)
	if active, err := m.hasActiveInterfaceTransition(ctx, id); err != nil {
		return errors.Errorf("switch %s: interface transition: %w", id, err)
	} else if active {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: "an interface switch is already in progress", Cause: ErrInterfaceTransitionInProgress}
	}
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return err
	}
	if rec.IsTerminated {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalRecoveryRequired, Detail: "terminated sessions must be restored before switching", Cause: ErrTerminated}
	}
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: "only a Chat session can switch without its agent"}
	}
	if rec.Metadata.WorkspacePath == "" {
		return errors.Errorf("switch %s: %w", id, ErrIncompleteHandle)
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return errors.Errorf("switch %s: %w", id, err)
	}
	releaseHarness, err := m.beginHarnessUse(target)
	if err != nil {
		return errors.Errorf("switch %s: %w", id, err)
	}
	defer releaseHarness()
	releaseCodexAdmission, err := m.acquireCodexControllerAdmission(ctx, target)
	if err != nil {
		return errors.Errorf("switch %s: controller admission: %w", id, err)
	}
	defer releaseCodexAdmission()

	// The launch describes the target, never the exited source.
	targetRec := rec
	targetRec.Harness = target
	assignedHistory := false
	startedOK := false
	defer func() {
		if assignedHistory && !startedOK {
			m.clearClaudeHistoryDir(ctx, rec.ID)
		}
	}()
	if rec.Harness != target && target == domain.HarnessClaudeCode && targetRec.Metadata.ClaudeHistoryDir == "" {
		if err := m.assignClaudeHistoryDir(ctx, &targetRec, ""); err != nil {
			return errors.Errorf("switch %s: isolated Claude history: %w", id, err)
		}
		assignedHistory = targetRec.Metadata.ClaudeHistoryDir != ""
	}
	launch := launchSource{env: project.Config.Env}
	systemPrompt, err := m.launchSystemPrompt(ctx, rec, launch, true)
	if err != nil {
		return errors.Errorf("switch %s: system prompt: %w", id, err)
	}
	additionalDirectories, err := m.restoredWorkspaceProjectDirectories(ctx, rec, project, rec.Metadata.WorkspacePath)
	if err != nil {
		return errors.Errorf("switch %s: workspace roots: %w", id, err)
	}
	env, err := m.sourceRuntimeEnv(rec, launch, target)
	if err != nil {
		return errors.Errorf("switch %s: agent env: %w", id, err)
	}
	// The mode the source chat runs with, as its own resume would launch it. A
	// chat with no stored approval mode hands this to the target rather than the
	// target's defaults, so a switch never drops approvals the chat had.
	sourcePermissions := m.importedChatPermissions(ctx, rec, restoredAgentConfig(rec, project.Config).Permissions)
	agent, hasAgent := m.agents.Agent(target)
	if hasAgent {
		m.augmentAgentRuntimeEnv(agent, env)
	}
	err = start(ctx, ChatStart{
		SessionID:               rec.ID,
		ProjectID:               rec.ProjectID,
		Kind:                    rec.Kind,
		Harness:                 target,
		DataDir:                 m.dataDir,
		WorkspacePath:           rec.Metadata.WorkspacePath,
		Env:                     maps.Clone(env),
		Permissions:             sourcePermissions,
		SystemPrompt:            systemPrompt,
		AdditionalDirectories:   additionalDirectories,
		MCPServers:              m.aoMCPServers(ctx, target, env),
		ExpectedControllerOwner: rec.ControllerOwner(),
		PrepareControllerEnv: func(launchCtx context.Context, expected domain.SessionControllerOwner) (map[string]string, error) {
			_, launchEnv, prepareErr := m.prepareChatControllerEnv(launchCtx, targetRec, launch.env, expected)
			if prepareErr != nil {
				return nil, prepareErr
			}
			if hasAgent {
				m.augmentAgentRuntimeEnv(agent, launchEnv)
			}
			return launchEnv, nil
		},
	})
	startedOK = err == nil
	return err
}

package session

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// EnsureChatState is where a project's orchestrator stands on its way to Chat.
type EnsureChatState string

const (
	// EnsureChatReady: the orchestrator runs in Chat.
	EnsureChatReady EnsureChatState = "ready"
	// EnsureChatSwitching: a switch to Chat is under way; ask again.
	EnsureChatSwitching EnsureChatState = "switching"
	// EnsureChatWaiting: the orchestrator is busy; ask again once it is idle.
	EnsureChatWaiting EnsureChatState = "waiting"
	// EnsureChatFailed: the switch cannot go ahead; ReasonCode says why.
	EnsureChatFailed EnsureChatState = "failed"
)

// EnsureChatResult reports a project's orchestrator and its way to Chat.
type EnsureChatResult struct {
	State      EnsureChatState                    `json:"state" enum:"ready,switching,waiting,failed"`
	Session    *domain.Session                    `json:"session,omitempty"`
	Transition *domain.SessionInterfaceTransition `json:"transition,omitempty"`
	ReasonCode string                             `json:"reasonCode,omitempty"`
	Reason     string                             `json:"reason,omitempty"`
	// Replaced is set when the old orchestrator's agent could not run in Chat
	// and a new Chat orchestrator took its place.
	Replaced bool `json:"replaced,omitempty"`
}

// chatHarnessChecker reports whether an agent can run in Chat on this machine.
type chatHarnessChecker interface {
	CanRunInChat(ctx context.Context, harness domain.AgentHarness) bool
}

// idleRetirer retires an orchestrator only while no turn runs in it.
type idleRetirer interface {
	RetireIdleForReplacement(ctx context.Context, id domain.SessionID) error
}

// projectOrchestratorAgentSetter saves a project's orchestrator agent.
type projectOrchestratorAgentSetter interface {
	UpdateProjectSettings(ctx context.Context, id string, displayName string, config domain.ProjectConfig) (bool, error)
}

// busyReasonCodes are switches that wait for the orchestrator to go idle.
var busyReasonCodes = map[string]bool{
	"SESSION_AWAITING_DECISION":     true,
	"SESSION_OPERATION_IN_PROGRESS": true,
	"NATIVE_SESSION_MISSING":        true,
	"NATIVE_SESSION_UNVERIFIED":     true,
}

// EnsureChatOrchestrator makes sure a project has one orchestrator and that it
// runs in Chat, starting or switching it as needed. It never interrupts a
// turn and never falls back to a terminal. The whole decision holds the
// project's orchestrator lock, so a second caller sees what the first did and
// joins it.
func (s *Service) EnsureChatOrchestrator(ctx context.Context, projectID domain.ProjectID) (EnsureChatResult, error) {
	project, err := s.requireProject(ctx, projectID)
	if err != nil {
		return EnsureChatResult{}, err
	}
	_, cancelBudget := ports.ExtendSpawnRequestBudget(ctx, s.setupBudget(ctx, project)+sessionmanager.ReplacementCleanupBudget(project))
	defer cancelBudget()
	unlock := s.lockOrchestratorProject(projectID)
	defer unlock()

	existing, err := s.activeOrchestrators(ctx, projectID)
	if err != nil {
		return EnsureChatResult{}, err
	}
	if len(existing) == 0 {
		return s.startChatOrchestrator(ctx, project, nil)
	}
	home := newestSession(existing)
	if domain.NormalizeSessionMode(home.Mode) == domain.SessionModeChat {
		return EnsureChatResult{State: EnsureChatReady, Session: &home}, nil
	}
	status, err := s.InterfaceTransitionStatus(ctx, home.ID)
	if err != nil {
		return EnsureChatResult{}, err
	}
	result := EnsureChatResult{Session: &home, Transition: status.Transition}
	if status.Transition != nil && status.Transition.Active() {
		result.State = EnsureChatSwitching
		return result, nil
	}
	if !status.Supported {
		switch {
		case status.ReasonCode == "CHAT_UNSUPPORTED" || status.ReasonCode == "INTERFACE_HANDOFF_UNSUPPORTED":
			return s.startChatOrchestrator(ctx, project, &home)
		case busyReasonCodes[status.ReasonCode]:
			result.State = EnsureChatWaiting
		default:
			result.State = EnsureChatFailed
		}
		result.ReasonCode, result.Reason = status.ReasonCode, status.Reason
		return result, nil
	}
	transition, err := s.StartInterfaceTransition(ctx, home.ID, domain.SessionModeChat,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryProvider)
	if err != nil {
		var apiErr *apierr.Error
		if !errors.As(err, &apiErr) {
			return EnsureChatResult{}, err
		}
		result.ReasonCode, result.Reason = apiErr.Code, apiErr.Message
		switch {
		case apiErr.Code == "INTERFACE_TRANSITION_IN_PROGRESS":
			result.State = EnsureChatSwitching
		case busyReasonCodes[apiErr.Code]:
			result.State = EnsureChatWaiting
		default:
			result.State = EnsureChatFailed
		}
		return result, nil
	}
	result.State, result.Transition = EnsureChatSwitching, &transition
	return result, nil
}

// startChatOrchestrator starts a Chat orchestrator on an agent that can run
// in Chat, saving that agent as the project's orchestrator agent when the one
// saved cannot, so V1 sees the same choice. With old, the orchestrator whose
// agent cannot run in Chat ends first, but only while no turn runs in it.
// Nothing is saved or ended until a usable agent is found.
func (s *Service) startChatOrchestrator(ctx context.Context, project domain.ProjectRecord, old *domain.Session) (EnsureChatResult, error) {
	harness := project.Config.Orchestrator.Harness
	switchAgent := old != nil || (harness != "" && !s.canRunInChat(ctx, harness))
	if switchAgent {
		// Changing the orchestrator agent is a settings change, so a token
		// caller needs the level project settings need.
		if refusal := projectSettingsRefusal(ctx, project.ID); refusal != "" {
			return EnsureChatResult{State: EnsureChatFailed, Session: old, ReasonCode: "ORCHESTRATOR_REPLACE_NEEDS_MANAGE",
				Reason: "This orchestrator's agent cannot run in Chat, and replacing it changes the project's settings: " + refusal}, nil
		}
		harness = s.chatHarnessFor(ctx, project)
		if harness == "" {
			return EnsureChatResult{State: EnsureChatFailed, Session: old, ReasonCode: "CHAT_AGENT_UNAVAILABLE",
				Reason: "No installed agent can run this orchestrator in Chat. Install or sign in to one that supports Chat, then try again."}, nil
		}
	}
	if old != nil {
		retirer, ok := s.manager.(idleRetirer)
		if !ok {
			return EnsureChatResult{}, apierr.Conflict("INTERFACE_HANDOFF_UNSUPPORTED", "This build cannot replace an orchestrator safely", nil)
		}
		retireCtx := context.WithoutCancel(ctx)
		before, live := s.liveSessionBeforeEnd(retireCtx, old.ID)
		err := retirer.RetireIdleForReplacement(ports.WithStopReport(retireCtx), old.ID)
		if errors.Is(err, sessionmanager.ErrSessionTurnActive) {
			return EnsureChatResult{State: EnsureChatWaiting, Session: old, ReasonCode: "SESSION_TURN_ACTIVE",
				Reason: "Waiting for the orchestrator to finish its turn before replacing it with one that runs in Chat."}, nil
		}
		s.recordKillOutcome(retireCtx, before, live, err)
		if err != nil {
			return EnsureChatResult{}, toAPIError(err)
		}
	}
	if switchAgent && harness != project.Config.Orchestrator.Harness {
		setter, ok := s.store.(projectOrchestratorAgentSetter)
		if !ok {
			return EnsureChatResult{}, apierr.Internal("PROJECT_SETTINGS_UPDATE_FAILED", "Cannot save the project's orchestrator agent")
		}
		cfg := project.Config
		cfg.Orchestrator.Harness = harness
		cfg.Orchestrator.AgentConfig = domain.AgentConfig{}
		if _, err := setter.UpdateProjectSettings(ctx, project.ID, project.DisplayName, cfg); err != nil {
			return EnsureChatResult{}, apierr.Internal("PROJECT_SETTINGS_UPDATE_FAILED", "Failed to save the project's orchestrator agent")
		}
		fresh, err := s.requireProject(ctx, domain.ProjectID(project.ID))
		if err != nil {
			return EnsureChatResult{}, err
		}
		project = fresh
	}
	sess, err := s.spawnOrchestratorLocked(ctx, domain.ProjectID(project.ID), project, false, domain.SessionModeChat, "")
	if err != nil {
		return EnsureChatResult{}, err
	}
	// Another live orchestrator may still be the newest; the next call
	// handles it the same way.
	if domain.NormalizeSessionMode(sess.Mode) != domain.SessionModeChat {
		return EnsureChatResult{State: EnsureChatSwitching, Session: &sess}, nil
	}
	return EnsureChatResult{State: EnsureChatReady, Session: &sess, Replaced: old != nil}, nil
}

// projectSettingsRefusal says why the caller may not change project settings,
// or "" when it may. A caller without a grant has no limit.
func projectSettingsRefusal(ctx context.Context, projectID string) string {
	grant := access.CallerFrom(ctx).Grant
	if grant == nil {
		return ""
	}
	action, ok := access.ActionByID("project.configure")
	if !ok {
		return "project settings are not in the access catalog"
	}
	if refusal := grant.Check(action, projectID, true); refusal != nil {
		return refusal.Message
	}
	return ""
}

func (s *Service) canRunInChat(ctx context.Context, harness domain.AgentHarness) bool {
	checker, ok := s.manager.(chatHarnessChecker)
	return ok && checker.CanRunInChat(ctx, harness)
}

// chatHarnessFor picks the agent a Chat orchestrator runs on: the project's
// worker agent when it can run in Chat here, else the first known Chat agent
// that can.
func (s *Service) chatHarnessFor(ctx context.Context, project domain.ProjectRecord) domain.AgentHarness {
	for _, candidate := range []domain.AgentHarness{project.Config.Worker.Harness, domain.HarnessClaudeCode, domain.HarnessCodex} {
		if candidate != "" && s.canRunInChat(ctx, candidate) {
			return candidate
		}
	}
	return ""
}

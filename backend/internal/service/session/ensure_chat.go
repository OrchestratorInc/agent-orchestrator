package session

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// EnsureChatState is where a project's orchestrator stands on its way to Chat.
type EnsureChatState string

const (
	// EnsureChatReady means the orchestrator runs in Chat.
	EnsureChatReady EnsureChatState = "ready"
	// EnsureChatSwitching means a switch to Chat is under way; ask again.
	EnsureChatSwitching EnsureChatState = "switching"
	// EnsureChatWaiting means the orchestrator is busy; ask again once it is idle.
	EnsureChatWaiting EnsureChatState = "waiting"
	// EnsureChatFailed means the switch cannot go ahead; ReasonCode says why.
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
	// Draft is the unsent text in the orchestrator's terminal. The move waits until an ask says it was kept.
	Draft string `json:"draft,omitempty"`
}

// EnsureChatInput is what the caller has done for the move to Chat.
type EnsureChatInput struct {
	// KeptDraft is the terminal's unsent text the caller saved for the chat.
	KeptDraft string `json:"keptDraft,omitempty" description:"The terminal's unsent text, as this route returned it in draft, once the caller has saved it for the chat."`
}

// chatHarnessChecker reports whether an agent can run in Chat on this machine.
type chatHarnessChecker interface {
	CanRunInChat(ctx context.Context, harness domain.AgentHarness) (bool, error)
	CanStartOrchestratorInChat(ctx context.Context, harness domain.AgentHarness, project domain.ProjectConfig) (bool, error)
}

// chatDriverChecker reports whether an agent has a Chat driver at all.
type chatDriverChecker interface {
	SupportsChat(harness domain.AgentHarness) bool
}

// hasChatDriver reports whether harness has a Chat driver; a manager that
// cannot tell counts every agent as having one.
func (s *Service) hasChatDriver(harness domain.AgentHarness) bool {
	checker, ok := s.manager.(chatDriverChecker)
	return !ok || checker.SupportsChat(harness)
}

// chatUnsupported is ensure-chat's answer for an orchestrator whose agent has
// no Chat driver: Orchestrator V2 shows that project as a project, so nothing
// is replaced and the project's agent is never changed for it.
func chatUnsupported(old *domain.Session, harness domain.AgentHarness) EnsureChatResult {
	return EnsureChatResult{State: EnsureChatFailed, Session: old, ReasonCode: "CHAT_UNSUPPORTED",
		Reason: string(harness) + " does not support Chat UI, so this project stays a project in Orchestrator V2."}
}

// terminalReader reads what the user left in a terminal: text not sent, and work not finished.
type terminalReader interface {
	TerminalDraft(ctx context.Context, id domain.SessionID) (draft string, held bool, err error)
	TerminalWork(ctx context.Context, id domain.SessionID) (sessionmanager.TerminalWork, error)
}

// workMover moves a terminal to Chat without waiting for its turn.
type workMover interface {
	MoveWorkToChat(ctx context.Context, id domain.SessionID, kind domain.OrchestratorMoveNoteKind, note string) (domain.SessionInterfaceTransition, error)
}

func (s *Service) terminalDraft(ctx context.Context, id domain.SessionID) (string, bool) {
	reader, ok := s.manager.(terminalReader)
	if !ok {
		return "", false
	}
	draft, held, err := reader.TerminalDraft(ctx, id)
	return draft, err == nil && held
}

func (s *Service) terminalWork(ctx context.Context, id domain.SessionID) sessionmanager.TerminalWork {
	reader, ok := s.manager.(terminalReader)
	if !ok {
		return sessionmanager.TerminalIdle
	}
	work, err := reader.TerminalWork(ctx, id)
	if err != nil {
		return sessionmanager.TerminalIdle
	}
	return work
}

// idleRetirer retires an orchestrator only while no turn runs in it.
type idleRetirer interface {
	RetireIdleForReplacement(ctx context.Context, id domain.SessionID) error
}

// projectOrchestratorAgentSetter changes only a project's orchestrator agent,
// and only while the project still names from.
type projectOrchestratorAgentSetter interface {
	SetProjectOrchestratorAgent(ctx context.Context, id string, from, to domain.AgentHarness) (bool, error)
}

// busyReasonCodes are switches that wait for the orchestrator to go idle.
var busyReasonCodes = map[string]bool{
	"SESSION_AWAITING_DECISION":     true,
	"SESSION_OPERATION_IN_PROGRESS": true,
	"NATIVE_SESSION_MISSING":        true,
	"NATIVE_SESSION_UNVERIFIED":     true,
}

// failedSwitchShown is how long a failed switch is the answer to an ask, so a client polling every few seconds
// hears of it before a later ask, its Retry, starts another.
const failedSwitchShown = 5 * time.Second

// orchestratorIDEnsurer gives a project its permanent orchestrator id.
type orchestratorIDEnsurer interface {
	EnsureProjectOrchestratorID(ctx context.Context, id string) (string, error)
}

// ensureOrchestratorID gives the project its permanent orchestrator id: opening
// its orchestrator in V2 is a use in V2. A failure is retried on the next open.
func (s *Service) ensureOrchestratorID(ctx context.Context, projectID string) {
	ensurer, ok := s.store.(orchestratorIDEnsurer)
	if !ok {
		return
	}
	if _, err := ensurer.EnsureProjectOrchestratorID(ctx, projectID); err != nil && s.logger != nil {
		s.logger.Warn("ensure-chat: set the orchestrator id", "project", projectID, "err", err)
	}
}

// EnsureChatOrchestrator makes sure a project has one orchestrator and that it
// runs in Chat, restoring, starting or switching it as needed. A turn in its
// terminal is stopped and goes on in Chat; it never falls back to a terminal. The whole decision holds the
// project's orchestrator lock, so a second caller sees what the first did and
// joins it.
func (s *Service) EnsureChatOrchestrator(ctx context.Context, projectID domain.ProjectID, in EnsureChatInput) (EnsureChatResult, error) {
	result, err := s.ensureChatOrchestrator(ctx, projectID, in)
	if err == nil && result.State == EnsureChatReady && result.Session != nil {
		s.markOrchestratorV2(ctx, projectID, *result.Session)
	}
	return result, err
}

// orchestratorV2Marker writes a conversation's "V1 → V2" marker and records
// that the project has it.
type orchestratorV2Marker interface {
	ConversationForSession(ctx context.Context, session domain.SessionID) (domain.ConversationRecord, error)
	UpsertActivity(ctx context.Context, conversationID, providerTurnID string, activity domain.ConversationActivity, now time.Time) error
	MarkProjectOrchestratorV2(ctx context.Context, id string) (bool, error)
}

// markOrchestratorV2 marks, once per stay in V2, where a project's
// orchestrator's conversation moved to V2: the first time its orchestrator is
// ready in Chat here, a "V1 → V2" line follows the history before it. With no history there is
// nothing to mark, and that is recorded too. A failure is retried on the next
// call. The orchestrator then greets the user.
func (s *Service) markOrchestratorV2(ctx context.Context, projectID domain.ProjectID, sess domain.Session) {
	project, err := s.requireProject(ctx, projectID)
	if err != nil {
		return
	}
	if project.Config.Identity != nil && project.Config.Identity.V2Marked {
		if asksFirstFocus(project) {
			s.GreetSetUpOrchestrator(ctx, projectID)
		} else if project.Config.Identity.FirstFocus == domain.FirstFocusAsked {
			s.reopenLostFirstFocus(ctx, projectID, sess.ID)
		}
		return
	}
	if empty, due := s.writeOrchestratorV2Marker(ctx, project, sess); due {
		s.greetMovedOrchestrator(ctx, project, sess, empty)
	}
}

// OrchestratorMovedToChat marks where an orchestrator that just left its terminal starts in V2, before anything is sent
// to its chat. One whose work goes on there got a note for that, so it gets no greeting.
func (s *Service) OrchestratorMovedToChat(ctx context.Context, id domain.SessionID, carriesWork bool) {
	sess, err := s.Get(ctx, id)
	if err != nil || sess.Kind != domain.KindOrchestrator || s.orchestratorMode == nil || s.orchestratorMode(ctx) != domain.OrchestratorModeV2 {
		return
	}
	if carriesWork {
		s.greetedInV2.Store(string(sess.ProjectID), true)
		move := ""
		if status, err := s.InterfaceTransitionStatus(ctx, id); err == nil && status.Transition != nil {
			move = status.Transition.ID
		}
		s.movedWork.Store(string(sess.ProjectID), move)
	}
	s.markOrchestratorV2(ctx, sess.ProjectID, sess)
}

// SavedTerminal is the V1 terminal chat of an orchestrator that moved to Chat.
type SavedTerminal struct {
	// MovedAt is when the terminal closed for Chat, zero for a session that never ran in one.
	MovedAt time.Time
	// Output is what the terminal held as it closed, if it was kept.
	Output *sessionmanager.SavedTerminal
}

// SavedTerminal returns the terminal chat a session had before it moved to Chat.
func (s *Service) SavedTerminal(ctx context.Context, id domain.SessionID) (SavedTerminal, error) {
	if _, err := s.Get(ctx, id); err != nil {
		return SavedTerminal{}, err
	}
	reader, ok := s.manager.(interface {
		SavedTerminal(id domain.SessionID) (sessionmanager.SavedTerminal, bool, error)
	})
	if ok {
		output, found, err := reader.SavedTerminal(id)
		if err != nil {
			return SavedTerminal{}, err
		}
		if found {
			return SavedTerminal{MovedAt: output.SavedAt, Output: &output}, nil
		}
	}
	status, err := s.InterfaceTransitionStatus(ctx, id)
	if err != nil {
		return SavedTerminal{}, err
	}
	last := status.Transition
	if last == nil || last.Phase != domain.SessionInterfaceTransitionCompleted || last.SourceMode != domain.SessionModeTUI || last.TargetMode != domain.SessionModeChat {
		return SavedTerminal{}, nil
	}
	return SavedTerminal{MovedAt: last.CreatedAt}, nil
}

// writeOrchestratorV2Marker writes the line unless the project has it. It reports whether the chat was
// empty, and whether this stay in V2 still owes its greeting.
func (s *Service) writeOrchestratorV2Marker(ctx context.Context, project domain.ProjectRecord, sess domain.Session) (empty, due bool) {
	s.v2MarkMu.Lock()
	defer s.v2MarkMu.Unlock()
	if latest, err := s.requireProject(ctx, domain.ProjectID(project.ID)); err == nil {
		project = latest
	}
	marker, ok := s.store.(orchestratorV2Marker)
	if !ok || project.Config.Identity != nil && project.Config.Identity.V2Marked {
		return false, false
	}
	conversation, err := marker.ConversationForSession(ctx, sess.ID)
	empty, due = conversation.LatestSequence == 0, err == nil || errors.Is(err, domain.ErrNoConversation)
	if err != nil {
		// Not written yet (the orchestrator is still starting); ask again next time.
		return empty, due
	}
	if conversation.LatestSequence > 0 {
		detail, _ := json.Marshal(map[string]string{"event": domain.OrchestratorV2Event})
		if err := marker.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
			ID:             uuid.NewString(),
			Kind:           domain.ActivityKindSystem,
			Status:         domain.ActivityStatusCompleted,
			Summary:        "V1 → V2",
			Detail:         detail,
			ProviderItemID: domain.OrchestratorMarkerProviderItemID(domain.OrchestratorV2ProviderItemID, conversation.LatestSequence),
		}, s.now()); err != nil {
			if s.logger != nil {
				s.logger.Warn("ensure-chat: write the V1 → V2 marker", "project", project.ID, "err", err)
			}
			return empty, due
		}
	}
	if _, err := marker.MarkProjectOrchestratorV2(ctx, project.ID); err != nil && s.logger != nil {
		s.logger.Warn("ensure-chat: record the V1 → V2 marker", "project", project.ID, "err", err)
	}
	return empty, due
}

// orchestratorV1Marker writes a conversation's "V2 → V1" marker and clears
// the project's record of its "V1 → V2" one.
type orchestratorV1Marker interface {
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
	ConversationForSession(ctx context.Context, session domain.SessionID) (domain.ConversationRecord, error)
	ConversationActivities(ctx context.Context, conversationID string) ([]domain.ConversationActivity, error)
	UpsertActivity(ctx context.Context, conversationID, providerTurnID string, activity domain.ConversationActivity, now time.Time) error
	UnmarkProjectOrchestratorV2(ctx context.Context, id string) (bool, error)
}

// MarkOrchestratorsV1 marks, when Orchestrator V2 is turned off, where each
// project's orchestrator conversation went back to V1: a "V2 → V1" line
// follows what was said as a bot, so that stretch stays told apart from what
// comes next. Only projects marked as being in V2 get one, and their mark is
// cleared so the next move to V2 is marked again. A project whose
// orchestrator cannot be read is left as it is.
func (s *Service) MarkOrchestratorsV1(ctx context.Context) {
	s.greetedInV2.Clear()
	s.movedWork.Clear()
	marker, ok := s.store.(orchestratorV1Marker)
	if !ok {
		return
	}
	projects, err := marker.ListProjects(ctx)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("orchestrator mode: list projects for the V2 → V1 marker", "err", err)
		}
		return
	}
	for _, project := range projects {
		if project.Config.Identity == nil || !project.Config.Identity.V2Marked {
			continue
		}
		s.markOrchestratorV1(ctx, marker, domain.ProjectID(project.ID))
	}
}

func (s *Service) markOrchestratorV1(ctx context.Context, marker orchestratorV1Marker, projectID domain.ProjectID) {
	unlock := s.lockOrchestratorProject(projectID)
	defer unlock()
	if project, err := s.requireProject(ctx, projectID); err != nil || project.Config.Identity == nil || !project.Config.Identity.V2Marked {
		return
	}
	existing, err := s.activeOrchestrators(ctx, projectID)
	if err != nil {
		return
	}
	if len(existing) == 0 {
		// An ended orchestrator keeps its conversation, and an ensure-chat restores it.
		ended := false
		if existing, err = s.List(ctx, ListFilter{ProjectID: projectID, Active: &ended, OrchestratorOnly: true}); err != nil {
			return
		}
	}
	if len(existing) == 0 {
		if _, err := marker.UnmarkProjectOrchestratorV2(ctx, string(projectID)); err != nil && s.logger != nil {
			s.logger.Warn("orchestrator mode: clear the V1 → V2 marker", "project", projectID, "err", err)
		}
		return
	}
	conversation, err := marker.ConversationForSession(ctx, newestSession(existing).ID)
	if err != nil && !errors.Is(err, domain.ErrNoConversation) {
		return
	}
	if err == nil && conversation.LatestSequence > 0 {
		activities, err := marker.ConversationActivities(ctx, conversation.ID)
		if err != nil {
			return
		}
		if latestOrchestratorMarkerIsV1(activities) {
			if _, err := marker.UnmarkProjectOrchestratorV2(ctx, string(projectID)); err != nil && s.logger != nil {
				s.logger.Warn("orchestrator mode: clear the V1 → V2 marker", "project", projectID, "err", err)
			}
			return
		}
		detail, _ := json.Marshal(map[string]string{"event": domain.OrchestratorV1Event})
		if err := marker.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
			ID:             uuid.NewString(),
			Kind:           domain.ActivityKindSystem,
			Status:         domain.ActivityStatusCompleted,
			Summary:        "V2 → V1",
			Detail:         detail,
			ProviderItemID: domain.OrchestratorMarkerProviderItemID(domain.OrchestratorV1ProviderItemID, conversation.LatestSequence),
		}, s.now()); err != nil {
			if s.logger != nil {
				s.logger.Warn("orchestrator mode: write the V2 → V1 marker", "project", projectID, "err", err)
			}
			return
		}
	}
	if _, err := marker.UnmarkProjectOrchestratorV2(ctx, string(projectID)); err != nil && s.logger != nil {
		s.logger.Warn("orchestrator mode: clear the V1 → V2 marker", "project", projectID, "err", err)
	}
}

// movingToChat is the session's unfinished switch from its terminal, if any. The session's mode changes before the
// switch brings its history over, so its chat still looks empty until this is nil.
func (s *Service) movingToChat(ctx context.Context, id domain.SessionID) *domain.SessionInterfaceTransition {
	status, err := s.InterfaceTransitionStatus(ctx, id)
	if err != nil || status.Transition == nil || status.Transition.SourceMode != domain.SessionModeTUI || status.Transition.TargetMode != domain.SessionModeChat {
		return nil
	}
	if status.Transition.Active() && status.Transition.Phase != domain.SessionInterfaceTransitionRecovery || s.moveNotePending(ctx, *status.Transition) {
		return status.Transition
	}
	return nil
}

// moveNoteWait is how long a finished move waits for its note to reach the agent, so what the user typed follows it.
const moveNoteWait = 30 * time.Second

func (s *Service) moveNotePending(ctx context.Context, move domain.SessionInterfaceTransition) bool {
	reader, ok := s.manager.(interface {
		MoveNotePending(ctx context.Context, transitionID string) (bool, error)
	})
	if !ok || move.Phase != domain.SessionInterfaceTransitionCompleted || s.now().Sub(move.UpdatedAt) > moveNoteWait {
		return false
	}
	pending, err := reader.MoveNotePending(ctx, move.ID)
	return err == nil && pending
}

func (s *Service) ensureChatOrchestrator(ctx context.Context, projectID domain.ProjectID, in EnsureChatInput) (EnsureChatResult, error) {
	project, err := s.requireProject(ctx, projectID)
	if err != nil {
		return EnsureChatResult{}, err
	}
	s.ensureOrchestratorID(ctx, project.ID)
	_, cancelBudget := ports.ExtendSpawnRequestBudget(ctx, s.setupBudget(ctx, project)+sessionmanager.ReplacementCleanupBudget(project))
	defer cancelBudget()
	unlock := s.lockOrchestratorProject(projectID)
	defer unlock()

	existing, err := s.activeOrchestrators(ctx, projectID)
	if err != nil {
		return EnsureChatResult{}, err
	}
	if len(existing) == 0 {
		// The orchestrator keeps its conversation: an ended one comes back
		// before a new one starts.
		restored, ok := s.restoreEndedOrchestrator(ctx, project, "", true)
		if !ok {
			return s.startChatOrchestrator(ctx, project, nil)
		}
		existing = []domain.Session{restored}
	}
	home := newestSession(existing)
	if domain.NormalizeSessionMode(home.Mode) == domain.SessionModeChat {
		if transition := s.movingToChat(ctx, home.ID); transition != nil {
			return EnsureChatResult{State: EnsureChatSwitching, Session: &home, Transition: transition}, nil
		}
		s.resumeStoppedWork(ctx, project, home)
		return EnsureChatResult{State: EnsureChatReady, Session: &home}, nil
	}
	status, err := s.InterfaceTransitionStatus(ctx, home.ID)
	if err != nil {
		return EnsureChatResult{}, err
	}
	result := EnsureChatResult{Session: &home, Transition: status.Transition}
	if status.Transition != nil && status.Transition.Active() {
		result.State = EnsureChatSwitching
		if status.Transition.Policy == domain.SessionInterfaceTransitionDrain && status.Transition.SourceMode == domain.SessionModeTUI &&
			s.terminalWork(ctx, home.ID) != sessionmanager.TerminalIdle {
			// Orchestrator began this move itself and waits for the turn. The user is here now, so the next ask moves it with its work.
			if err := s.CancelInterfaceTransition(ctx, home.ID); err == nil {
				result.Transition = nil
			} else if s.logger != nil {
				s.logger.Info("ensure-chat: the move did not wait any longer", "session", home.ID, "err", err)
			}
		}
		return result, nil
	}
	if last := status.Transition; last != nil && last.TargetMode == domain.SessionModeChat && last.Phase == domain.SessionInterfaceTransitionFailed &&
		last.ErrorCode != "DRAIN_DECISION_PENDING" && s.now().Sub(last.UpdatedAt) < failedSwitchShown {
		result.State, result.ReasonCode, result.Reason = EnsureChatFailed, last.ErrorCode, last.ErrorDetail
		return result, nil
	}
	unused := (status.ReasonCode == "NATIVE_SESSION_MISSING" || status.ReasonCode == "NATIVE_SESSION_UNVERIFIED" && home.Metadata.AgentSessionID == "") &&
		home.Metadata.LatestUserPrompt == "" && home.Metadata.LatestUserPromptAt.IsZero()
	draft, drafted := "", false
	if status.Supported || unused || status.ReasonCode == "INTERFACE_HANDOFF_UNSUPPORTED" {
		draft, drafted = s.terminalDraft(ctx, home.ID)
	}
	if drafted && (draft == "" || draft != in.KeptDraft) {
		result.State, result.ReasonCode, result.Draft = EnsureChatWaiting, "TERMINAL_DRAFT", draft
		result.Reason = "The orchestrator's terminal has text you have not sent. Send or clear it, and the orchestrator moves to Chat."
		return result, nil
	}
	work := sessionmanager.TerminalIdle
	if status.Supported || unused || status.ReasonCode == "INTERFACE_HANDOFF_UNSUPPORTED" {
		work = s.terminalWork(ctx, home.ID)
	}
	if !status.Supported {
		switch {
		case status.ReasonCode == "INTERFACE_HANDOFF_UNSUPPORTED":
			// Its agent runs Chat but cannot take a live session over: a new
			// orchestrator replaces it on the same agent.
			return s.startChatOrchestratorWith(ctx, project, &home, work)
		case unused && (home.Activity.State == domain.ActivityExited || drafted || work == sessionmanager.TerminalAsking):
			// Its agent stopped, or stands on a startup question or unsent text, before any conversation began, so
			// waiting would never end and there is nothing to move.
			return s.startChatOrchestrator(ctx, project, &home)
		case busyReasonCodes[status.ReasonCode]:
			result.State = EnsureChatWaiting
		default:
			result.State = EnsureChatFailed
		}
		result.ReasonCode, result.Reason = status.ReasonCode, status.Reason
		return result, nil
	}
	transition, err := s.moveToChat(ctx, project, home.ID, work)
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

// moveToChat starts the move. An idle terminal just moves; one in the middle of something has its agent pick that up in Chat.
func (s *Service) moveToChat(ctx context.Context, project domain.ProjectRecord, id domain.SessionID, work sessionmanager.TerminalWork) (domain.SessionInterfaceTransition, error) {
	mover, ok := s.manager.(workMover)
	if !ok || work == sessionmanager.TerminalIdle {
		return s.StartInterfaceTransition(ctx, id, domain.SessionModeChat, domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
	}
	kind, note := domain.OrchestratorMoveContinues, orchestratorv2.ContinueTask(project.ID)
	if work == sessionmanager.TerminalAsking {
		// The question ends with the terminal, so the orchestrator asks it again in its chat.
		kind, note = domain.OrchestratorMoveAsksAgain, orchestratorv2.AskAgain
	}
	transition, err := mover.MoveWorkToChat(ctx, id, kind, note)
	return transition, toAPIError(err)
}

// restoreEndedOrchestrator brings back the project's most recently ended
// orchestrator, with its conversation, so a project keeps its orchestrator's
// conversation across a stop. It does so only when that orchestrator is what
// a new one would be: on the project's saved agent and, when mode is set, in
// that mode; with needChat, only on an agent that can run in Chat here. It
// reports false when there is none or it cannot come back, so a new
// orchestrator starts instead.
func (s *Service) restoreEndedOrchestrator(ctx context.Context, project domain.ProjectRecord, mode domain.SessionMode, needChat bool) (domain.Session, bool) {
	ended := false
	sessions, err := s.List(ctx, ListFilter{ProjectID: domain.ProjectID(project.ID), Active: &ended, OrchestratorOnly: true})
	if err != nil || len(sessions) == 0 {
		return domain.Session{}, false
	}
	last := newestSession(sessions)
	if saved := project.Config.Orchestrator.Harness; saved != "" && last.Harness != saved && !s.standsInFor(ctx, last.Harness, saved) {
		return domain.Session{}, false
	}
	if mode != "" && domain.NormalizeSessionMode(last.Mode) != domain.NormalizeSessionMode(mode) {
		return domain.Session{}, false
	}
	if needChat {
		// Restored only on a clear yes; a failed check leaves it for the next ask.
		if canRun, err := s.canRunInChat(ctx, last.Harness); err != nil || !canRun {
			return domain.Session{}, false
		}
	}
	outcome, err := s.Restore(ctx, last.ID)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("restore the ended orchestrator", "project", project.ID, "session", last.ID, "err", err)
		}
		return domain.Session{}, false
	}
	return outcome.Session, true
}

// startChatOrchestrator starts a Chat orchestrator. It keeps the saved agent
// when that agent can run in Chat here, even one that cannot hand a live
// session over (old is then replaced on the same agent). Otherwise it picks an
// agent that can and saves it as the project's orchestrator agent, so V1 sees
// the same choice; only that save needs the settings level. With old, the old
// orchestrator ends first, but only while no turn runs in it. Nothing is saved
// or ended until a usable agent is found.
func (s *Service) startChatOrchestrator(ctx context.Context, project domain.ProjectRecord, old *domain.Session) (EnsureChatResult, error) {
	return s.startChatOrchestratorWith(ctx, project, old, sessionmanager.TerminalIdle)
}

// startChatOrchestratorWith is startChatOrchestrator for an old one that may be in the middle of something: its turn is
// stopped and the new one gets the request it had not finished.
func (s *Service) startChatOrchestratorWith(ctx context.Context, project domain.ProjectRecord, old *domain.Session, work sessionmanager.TerminalWork) (EnsureChatResult, error) {
	harness := project.Config.Orchestrator.Harness
	current := harness
	if current == "" && old != nil {
		current = old.Harness
	}
	if current != "" && !s.hasChatDriver(current) {
		return chatUnsupported(old, current), nil
	}
	switchAgent := false
	if current != "" {
		canRun, err := s.canStartInChat(ctx, current, project.Config)
		if chatUnavailable(err) {
			s.invalidateAgentReadinessAfterLaunchFailure(ports.SavedOpenCode(ctx, s.agentReadiness, current), err)
			return EnsureChatResult{}, toAPIError(err)
		}
		if err != nil {
			// A readiness check that failed once is no reason to retire the
			// orchestrator or change its agent: wait and ask again.
			if s.logger != nil {
				s.logger.Warn("ensure-chat: agent readiness unknown", "project", project.ID, "harness", current, "err", err)
			}
			return EnsureChatResult{State: EnsureChatWaiting, Session: old, ReasonCode: "AGENT_READINESS_UNKNOWN",
				Reason: "Couldn't check whether this orchestrator's agent can run in Chat yet. Trying again."}, nil
		}
		switchAgent = !canRun
	}
	if switchAgent {
		// Changing the orchestrator agent is a settings change, so a token
		// caller needs the level project settings need.
		if refusal := projectSettingsRefusal(ctx, project.ID); refusal != "" {
			return EnsureChatResult{State: EnsureChatFailed, Session: old, ReasonCode: "ORCHESTRATOR_REPLACE_NEEDS_MANAGE",
				Reason: "This orchestrator's agent cannot run in Chat, and replacing it changes the project's settings: " + refusal}, nil
		}
		harness = s.chatHarnessFor(ctx, project, current)
		if harness == "" {
			return EnsureChatResult{State: EnsureChatFailed, Session: old, ReasonCode: "CHAT_AGENT_UNAVAILABLE",
				Reason: "No installed agent can run this orchestrator in Chat. Install or sign in to one that supports Chat, then try again."}, nil
		}
		latest, err := s.requireProject(ctx, domain.ProjectID(project.ID))
		if err != nil {
			return EnsureChatResult{}, err
		}
		if latest.Config.Orchestrator.Harness != project.Config.Orchestrator.Harness {
			return EnsureChatResult{State: EnsureChatWaiting, Session: old, ReasonCode: "ORCHESTRATOR_AGENT_CHANGED",
				Reason: "This orchestrator's agent was just changed. Checking the new one."}, nil
		}
	}
	if old != nil {
		retirer, ok := s.manager.(idleRetirer)
		if !ok {
			return EnsureChatResult{}, apierr.Conflict("INTERFACE_HANDOFF_UNSUPPORTED", "This build cannot replace an orchestrator safely", nil)
		}
		retireCtx := context.WithoutCancel(ctx)
		if store, ok := s.store.(stoppedWorkStore); ok && unfinishedRequest(old, work) != "" {
			if err := store.SetProjectStoppedWork(retireCtx, project.ID, domain.StoppedOrchestratorWork{SessionID: old.ID, StoppedAt: s.now()}); err != nil {
				return EnsureChatResult{}, err
			}
		}
		before, live := s.liveSessionBeforeEnd(retireCtx, old.ID)
		retire := retirer.RetireIdleForReplacement
		if work != sessionmanager.TerminalIdle {
			retire = s.manager.RetireForReplacement
		}
		err := retire(ports.WithStopReport(retireCtx), old.ID)
		if errors.Is(err, sessionmanager.ErrSessionTurnActive) {
			return EnsureChatResult{State: EnsureChatWaiting, Session: old, ReasonCode: "SESSION_TURN_ACTIVE",
				Reason: "Waiting for the orchestrator to finish its turn before replacing it with one that runs in Chat."}, nil
		}
		s.recordKillOutcome(retireCtx, before, live, err)
		if err != nil {
			return EnsureChatResult{}, toAPIError(err)
		}
		// The old one is gone, so the new one starts even if whoever asked has left.
		startCtx, cancel := context.WithTimeout(retireCtx, s.setupBudget(retireCtx, project)+orchestratorReplaceLimit)
		defer cancel()
		ctx = startCtx
	}
	var unsavedHarness domain.AgentHarness
	if switchAgent && harness != project.Config.Orchestrator.Harness {
		var saved bool
		project, saved = s.saveOrchestratorAgent(ctx, project, harness)
		if !saved {
			unsavedHarness = ports.SavedOpenCode(ctx, s.agentReadiness, harness)
		}
	}
	sess, err := s.spawnOrchestratorLocked(ctx, domain.ProjectID(project.ID), project, false, domain.SessionModeChat, "", unsavedHarness)
	if err != nil {
		return EnsureChatResult{}, err
	}
	// The user may have answered the first-open setup while this orchestrator started.
	if latest, err := s.requireProject(ctx, domain.ProjectID(project.ID)); err == nil {
		project = latest
	}
	resumes := s.resumeStoppedWork(ctx, project, sess)
	if domain.NormalizeSessionMode(sess.Mode) == domain.SessionModeChat && s.startsInV2(ctx, project.ID) && !resumes {
		s.greetMovedOrchestrator(ctx, project, sess, true)
	}
	// Another live orchestrator may still be the newest; the next call
	// handles it the same way.
	if domain.NormalizeSessionMode(sess.Mode) != domain.SessionModeChat {
		return EnsureChatResult{State: EnsureChatSwitching, Session: &sess}, nil
	}
	return EnsureChatResult{State: EnsureChatReady, Session: &sess, Replaced: old != nil}, nil
}

// startsInV2 records a new orchestrator's chat as V2 from its first message, so no switch line lands in it later.
func (s *Service) startsInV2(ctx context.Context, projectID string) bool {
	marker, ok := s.store.(orchestratorV2Marker)
	if !ok || s.orchestratorMode == nil || s.orchestratorMode(ctx) != domain.OrchestratorModeV2 {
		return false
	}
	if _, err := marker.MarkProjectOrchestratorV2(ctx, projectID); err != nil {
		if s.logger != nil {
			s.logger.Warn("ensure-chat: record a new orchestrator as V2", "project", projectID, "err", err)
		}
		return false
	}
	return true
}

// orchestratorReplaceLimit bounds starting the orchestrator that replaces a stopped one, besides the project's Setup.
const orchestratorReplaceLimit = 3 * time.Minute

// stoppedWorkStore remembers whose unfinished request a new orchestrator still has to get.
type stoppedWorkStore interface {
	SetProjectStoppedWork(ctx context.Context, id string, work domain.StoppedOrchestratorWork) error
	ClearProjectStoppedWork(ctx context.Context, id string, stopped domain.SessionID) error
}

// resumeStoppedWork gives an orchestrator the request the one it replaced had not finished, and reports whether there is
// one. It stays recorded until it is delivered, so the next open sends what a failed start or a restart left unsent.
func (s *Service) resumeStoppedWork(ctx context.Context, project domain.ProjectRecord, sess domain.Session) bool {
	store, ok := s.store.(stoppedWorkStore)
	if !ok || project.Config.Identity == nil || project.Config.Identity.StoppedWork == nil || domain.NormalizeSessionMode(sess.Mode) != domain.SessionModeChat {
		return false
	}
	stopped := *project.Config.Identity.StoppedWork
	old, found, err := s.store.GetSession(ctx, stopped.SessionID)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("ensure-chat: read the stopped orchestrator", "project", project.ID, "session", stopped.SessionID, "err", err)
		}
		return false
	}
	request := strings.TrimSpace(old.Metadata.LatestUserPrompt)
	// A newer prompt means the user went on in the old terminal after it came back.
	if !found || request == "" || old.Metadata.LatestUserPromptAt.After(stopped.StoppedAt) {
		if err := store.ClearProjectStoppedWork(ctx, project.ID, stopped.SessionID); err != nil && s.logger != nil {
			s.logger.Warn("ensure-chat: drop a stopped request", "project", project.ID, "err", err)
		}
		return false
	}
	s.greetedInV2.Store(project.ID, true)
	s.movedWork.Store(project.ID, string(stopped.SessionID))
	if _, running := s.resumingWork.LoadOrStore(project.ID, true); running {
		return true
	}
	go func() {
		defer s.resumingWork.Delete(project.ID)
		bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), orchestratorGreetingBudget)
		defer cancel()
		note, err := s.openingNote(bg, sess.ID, domain.OrchestratorMoveNoteMessageID(domain.OrchestratorMoveContinues, string(stopped.SessionID)))
		if err == nil && !note.Sent {
			err = s.deliverOrchestratorNote(bg, sess.ID, orchestratorv2.ContinueRequest(request), note.MessageID)
		}
		if err == nil {
			err = store.ClearProjectStoppedWork(bg, project.ID, stopped.SessionID)
		}
		if err != nil && s.logger != nil {
			s.logger.Warn("ensure-chat: hand over a stopped request", "project", project.ID, "session", sess.ID, "err", err)
		}
	}()
	return true
}

func unfinishedRequest(old *domain.Session, work sessionmanager.TerminalWork) string {
	if old == nil || work == sessionmanager.TerminalIdle {
		return ""
	}
	return strings.TrimSpace(old.Metadata.LatestUserPrompt)
}

// saveOrchestratorAgent saves harness as the project's orchestrator agent and
// returns the project as saved, and whether the save happened. The old
// orchestrator may already be gone, so a failed save never stops the
// replacement: it starts on harness anyway, and only the saved setting stays
// as it was. An agent the user picked meanwhile is kept and started instead.
func (s *Service) saveOrchestratorAgent(ctx context.Context, project domain.ProjectRecord, harness domain.AgentHarness) (domain.ProjectRecord, bool) {
	unsaved := project
	unsaved.Config.Orchestrator = domain.RoleOverride{Harness: harness, AgentConfig: project.Config.Orchestrator.AgentConfig.ForAnotherAgent()}
	setter, ok := s.store.(projectOrchestratorAgentSetter)
	if !ok {
		return unsaved, false
	}
	if _, err := setter.SetProjectOrchestratorAgent(ctx, project.ID, project.Config.Orchestrator.Harness, harness); err != nil {
		if s.logger != nil {
			s.logger.Warn("ensure-chat: save the project's orchestrator agent", "project", project.ID, "harness", harness, "err", err)
		}
		return unsaved, false
	}
	if fresh, err := s.requireProject(ctx, domain.ProjectID(project.ID)); err == nil {
		return fresh, true
	}
	return unsaved, true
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

// canRunInChat reports whether harness can run in Chat here. An error means
// its readiness could not be checked, which is neither yes nor no.
func (s *Service) canRunInChat(ctx context.Context, harness domain.AgentHarness) (bool, error) {
	checker, ok := s.manager.(chatHarnessChecker)
	if !ok {
		return false, nil
	}
	return checker.CanRunInChat(ctx, harness)
}

// canStartInChat is canRunInChat for a new orchestrator of a project with config.
func (s *Service) canStartInChat(ctx context.Context, harness domain.AgentHarness, config domain.ProjectConfig) (bool, error) {
	checker, ok := s.manager.(chatHarnessChecker)
	if !ok {
		return false, nil
	}
	return checker.CanStartOrchestratorInChat(ctx, harness, config)
}

// chatHarnessFor picks the agent a Chat orchestrator runs on: the project's
// worker agent when it can start in Chat here, else the first agent AO prefers
// that can. The agent that failed is left out; the role's permissions carry over.
func (s *Service) chatHarnessFor(ctx context.Context, project domain.ProjectRecord, failed domain.AgentHarness) domain.AgentHarness {
	for _, candidate := range append([]domain.AgentHarness{project.Config.Worker.Harness}, domain.DefaultAgentPriority...) {
		if candidate == "" || candidate == failed {
			continue
		}
		config := project.Config
		config.Orchestrator = domain.RoleOverride{Harness: candidate, AgentConfig: config.Orchestrator.AgentConfig.ForAnotherAgent()}
		if canStart, err := s.canStartInChat(ctx, candidate, config); err == nil && canStart {
			return candidate
		}
	}
	return ""
}

func latestOrchestratorMarkerIsV1(activities []domain.ConversationActivity) bool {
	for i := len(activities) - 1; i >= 0; i-- {
		id := activities[i].ProviderItemID
		if strings.HasPrefix(id, domain.OrchestratorV1ProviderItemID+"@") {
			return true
		}
		if strings.HasPrefix(id, domain.OrchestratorV2ProviderItemID+"@") {
			return false
		}
	}
	return false
}

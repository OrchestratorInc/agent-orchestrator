package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TerminalProviderSwitcher is late-bound during daemon construction.
type TerminalProviderSwitcher interface {
	SwitchTUIProvider(context.Context, domain.SessionID, domain.ProviderSwitchRequest) error
}

// SetTerminalProviderSwitcher gives the service the terminal side of a switch.
func (s *Service) SetTerminalProviderSwitcher(switcher TerminalProviderSwitcher) {
	s.terminalSwitcher = switcher
}

// AgentChoiceRecorder notes that a session's agent was chosen by a switch, so
// the board never reads the switch as the project's agent setting drifting.
type AgentChoiceRecorder interface {
	RecordAgentChoice(context.Context, domain.SessionID) error
}

// SetAgentChoiceRecorder gives the service where to record a switch's choice.
func (s *Service) SetAgentChoiceRecorder(recorder AgentChoiceRecorder) {
	s.agentChoices = recorder
}

// TargetEnvPreparer builds the launch environment of a chat as the given agent
// would start it: that agent's endpoint and credential policy, then its own
// runtime environment (an AO-saved Claude setup token). A switch needs it
// because the source's prepared environment follows the source agent's policy.
type TargetEnvPreparer interface {
	PrepareChatEnvForHarness(context.Context, domain.SessionID, domain.AgentHarness, domain.SessionControllerOwner) (map[string]string, error)
}

// SetTargetEnvPreparer gives the service where to build a switch target's env.
func (s *Service) SetTargetEnvPreparer(preparer TargetEnvPreparer) {
	s.targetEnv = preparer
}

// SetAgentReadiness lets a switch whose target could not start mark that agent for a recheck.
func (s *Service) SetAgentReadiness(readiness ports.AgentReadinessProvider) {
	s.agentReadiness = readiness
}

func (s *Service) recheckSwitchTarget(target domain.AgentHarness, err error) {
	if s.agentReadiness == nil || target == "" {
		return
	}
	id := string(target)
	switch {
	case targetFailureIs(err, ports.ErrAgentBinaryNotFound):
		s.agentReadiness.InvalidateAgentInstallation(id)
	case targetFailureIs(err, ports.ErrChatAuthRequired), targetFailureIs(err, ports.ErrAgentAuthRequired):
		s.agentReadiness.InvalidateAgentAuthentication(id)
	case targetFailureIs(err, ports.ErrChatDriverUnavailable), targetFailureIs(err, ports.ErrChatDriverIncompatible):
	default:
		return
	}
	s.agentReadiness.RecheckAgent(id)
}

type sourceRestoreError struct{ error }

func (e sourceRestoreError) Unwrap() error { return e.error }

// targetFailureIs is errors.Is that skips the source's restore or resume failure.
func targetFailureIs(err, sentinel error) bool {
	switch e := err.(type) { //nolint:errorlint // walks the tree itself to skip sourceRestoreError
	case nil, sourceRestoreError:
		return false
	case interface{ Unwrap() []error }:
		for _, inner := range e.Unwrap() {
			if targetFailureIs(inner, sentinel) {
				return true
			}
		}
		return false
	}
	if err == sentinel { //nolint:errorlint // compares this node only; the walk unwraps
		return true
	}
	if match, ok := err.(interface{ Is(error) bool }); ok && match.Is(sentinel) { //nolint:errorlint // this node's own Is
		return true
	}
	return targetFailureIs(errors.Unwrap(err), sentinel)
}

type providerSwitchActivityDetail struct {
	Event         string              `json:"event"`
	SourceHarness domain.AgentHarness `json:"sourceHarness"`
	TargetHarness domain.AgentHarness `json:"targetHarness"`
	// What AO knows of each side's settings. A side on its agent's default has none.
	SourceModel  string `json:"sourceModel,omitempty"`
	TargetModel  string `json:"targetModel,omitempty"`
	TargetEffort string `json:"targetEffort,omitempty"`
	// TargetAutoCompactWindow is the auto-compaction the target started with: Claude Code's window, or OpenCode's "off".
	TargetAutoCompactWindow string `json:"targetAutoCompactWindow,omitempty"`
	BranchID                string `json:"branchId"`
	// PermissionMode is the mode the target started in. ChatPermissionMode is the
	// chat's own when the target cannot run in it, for a later switch to go back to.
	PermissionMode     ports.PermissionMode `json:"permissionMode,omitempty"`
	ChatPermissionMode ports.PermissionMode `json:"chatPermissionMode,omitempty"`
	// Silent hides the marker from the transcript when an untouched chat switched
	// before its first message, while keeping the newest marker aligned with the
	// current agent for permission-mode restoration.
	Silent       bool   `json:"silent,omitempty"`
	ResumeTurnID string `json:"resumeTurnId,omitempty"`
}

// SwitchProvider performs an idle-only Chat-to-Chat handoff. It retains the
// canonical AO conversation and publishes a new provider branch only after the
// target has started successfully.
func (s *Service) SwitchProvider(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest) error {
	_, err := s.SwitchProviderReport(ctx, id, request)
	return err
}

// SwitchProviderReport switches as SwitchProvider does and reports what it stopped
// on the way. Picks for the agent already running are applied to it in place.
func (s *Service) SwitchProviderReport(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest) (domain.ProviderSwitchResult, error) {
	if strings.TrimSpace(request.ResumeTurnID) != "" {
		return domain.ProviderSwitchResult{}, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: "resuming on another agent requires a message sent with the switch"}
	}
	unlock, err := s.lockProviderSwitch(ctx, id)
	if err != nil {
		return domain.ProviderSwitchResult{}, err
	}
	defer unlock()
	var result domain.ProviderSwitchResult
	if request.QueueWhenBusy {
		if !request.TargetHarness.IsKnown() || request.Force || request.ResetContext {
			return result, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: "invalid queued agent selection"}
		}
		controller, err := s.Controller(id)
		if err != nil {
			return result, err
		}
		pick := ""
		if request.TargetHarness != controller.harness {
			pick, err = s.encodeQueuedProviderSwitch(ctx, id, request)
			if err != nil {
				return result, err
			}
		}
		controller.sendMu.Lock()
		defer controller.sendMu.Unlock()
		count, err := s.store.SetQueuedComposerSwitch(ctx, controller.conversation.ID, pick)
		if err != nil || count == 0 {
			return result, err
		}
		result.SettingsUpdated = true
		controller.mu.Lock()
		waiting := controller.queuedSwitchAsked
		controller.mu.Unlock()
		if pick == "" && waiting {
			return result, controller.drainLocked(ctx, true)
		}
		return result, nil
	}
	ctx, raise := s.holdRaise(ctx)
	err = s.switchProvider(ctx, id, request, &result, false)
	if err == nil {
		return result, s.finishRaise(ctx, id, raise)
	}
	if !errors.Is(err, domain.ErrProviderAlreadyActive) || (request.Model == "" && request.Effort == "" && request.PermissionMode == "") {
		return result, err
	}
	changed, applyErr := s.applyPicksToActiveTarget(ctx, id, request, &result)
	if errors.Is(applyErr, ErrNotChatMode) {
		return result, err
	}
	if applyErr != nil || (!changed && raise.mode == "") {
		return result, cmp.Or(applyErr, err)
	}
	result.SettingsUpdated = true
	return result, s.finishRaise(ctx, id, raise)
}

// ProviderSwitchSendResult describes the send and the active chat before releasing the switch lock.
type ProviderSwitchSendResult struct {
	Turn     domain.ConversationTurn
	Switched bool // A failure after this point is a send failure.
	State    *domain.ProviderSwitchState
}

// A target can accept ordinary sends as soon as it is published. Keep its
// held queue reserved until Resume is recorded or the attempt fails.
type resumeSwitchKey struct{}

type switchResume struct{ done atomic.Bool }

func (c *Controller) waitingForResume(ctx context.Context) bool {
	return c.pendingResume != nil && !c.pendingResume.done.Load() && ctx.Value(resumeSwitchKey{}) != c.pendingResume
}

// SwitchProviderAndSend switches, then sends msg to the agent it switched to:
// no other switch runs between the two. A message already delivered is not
// switched for again, so its retry cannot take the chat back from a later
// switch.
func (s *Service) SwitchProviderAndSend(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest, msg ports.ChatUserMessage) (ProviderSwitchSendResult, error) {
	if err := validateFileReferenceContent(msg, string(id)); err != nil {
		return ProviderSwitchSendResult{}, err
	}
	unlock, err := s.lockProviderSwitch(ctx, id)
	if err != nil {
		return ProviderSwitchSendResult{}, err
	}
	defer unlock()
	delivered, err := s.messageDelivered(ctx, id, msg.ClientMessageID)
	if err != nil {
		return ProviderSwitchSendResult{}, err
	}
	request.ResumeTurnID = strings.TrimSpace(request.ResumeTurnID)
	if request.ResumeTurnID != "" {
		msg, err = s.resumeSwitchMessage(ctx, id, request, msg, delivered)
		if err != nil {
			return ProviderSwitchSendResult{}, err
		}
		if !delivered {
			if err := s.refuseQueuedResume(ctx, id, request.ResumeTurnID); err != nil {
				return ProviderSwitchSendResult{}, err
			}
			resume := &switchResume{}
			defer resume.done.Store(true)
			ctx = context.WithValue(ctx, resumeSwitchKey{}, resume)
		}
	}
	// A queued pick has not switched yet. Resume has already switched once,
	// even if it needs to switch back when its message reaches the front.
	ctx, raise := s.holdRaise(ctx)
	switched := !delivered || request.ResumeTurnID != "" || !s.waitsForQueuedSwitch(ctx, id, msg.ClientMessageID)
	if !delivered {

		// A retry after the switch went through finds the target already active,
		// and so does a window that picked the agent another one already brought
		// in. Either way the message runs with what its sender picked.
		if err := s.switchProvider(ctx, id, request, &domain.ProviderSwitchResult{}, true); errors.Is(err, domain.ErrProviderAlreadyActive) {
			if request.QueueWhenBusy && request.ResumeTurnID == "" && s.queueLeavesAgent(ctx, id, request.TargetHarness) {
				// A message queued ahead takes the chat to another agent before this one
				// runs, so it queues with the switch back to the agent it was sent to.
				if msg.QueuedProviderSwitch, err = s.encodeQueuedProviderSwitch(ctx, id, request); err != nil {
					return ProviderSwitchSendResult{}, err
				}
				switched = false
			} else if _, err := s.applyPicksToActiveTarget(ctx, id, request, &domain.ProviderSwitchResult{}); err != nil {
				return ProviderSwitchSendResult{}, err
			}
		} else if request.QueueWhenBusy && request.ResumeTurnID == "" && s.switchWaitsForAgent(ctx, id, err) {
			// The agent is still working. The message queues with the switch, which
			// runs when the message's turn comes.
			if msg.QueuedProviderSwitch, err = s.encodeQueuedProviderSwitch(ctx, id, request); err != nil {
				return ProviderSwitchSendResult{}, err
			}
			switched = false
		} else if err != nil {
			return ProviderSwitchSendResult{}, err
		}
	}
	if raise.mode != "" {
		// Only the mode waits: the other picks are applied already.
		if msg.SwitchIfQueued, err = s.encodeQueuedProviderSwitch(ctx, id, domain.ProviderSwitchRequest{
			TargetHarness: request.TargetHarness, IdempotencyKey: s.newID(),
			PermissionMode: request.PermissionMode, PickedByPerson: request.PickedByPerson,
		}); err != nil {
			return ProviderSwitchSendResult{Switched: switched}, errors.Join(err, s.dropRaise(ctx, id, raise))
		}
	}
	turn, err := s.Send(ctx, id, msg)
	result := ProviderSwitchSendResult{Turn: turn, Switched: switched}
	if err != nil {
		return result, errors.Join(err, s.dropRaise(ctx, id, raise))
	}
	// A queued message carries its pick, which is saved once the message is sent.
	if !unsent(turn.State) {
		if err := s.finishRaise(ctx, id, raise); err != nil {
			return result, err
		}
	} else if err := s.dropRaise(ctx, id, raise); err != nil {
		return result, err
	}
	result.State = s.acceptedSwitchState(ctx, id)
	return result, nil
}

// acceptedSwitchState reads the position before another switch can commit. A
// metadata read failure cannot change the outcome of a message the daemon has
// already accepted.
func (s *Service) acceptedSwitchState(ctx context.Context, id domain.SessionID) *domain.ProviderSwitchState {
	record, sessionErr := s.requireChatSession(ctx, id)
	conversation, conversationErr := s.store.ConversationForSession(ctx, id)
	if err := errors.Join(sessionErr, conversationErr); err != nil {
		s.log.Warn("read accepted provider switch state", "session", id, "error", err)
		return nil
	}
	return &domain.ProviderSwitchState{
		Harness: record.Harness, ConversationID: conversation.ID,
		ActiveBranchID: conversation.ActiveBranchID, LatestSequence: conversation.LatestSequence,
	}
}

// queuedProviderSwitch is the switch a queued message waits for, as its turn stores it.
type queuedProviderSwitch struct {
	TargetHarness  domain.AgentHarness   `json:"targetHarness"`
	IdempotencyKey string                `json:"idempotencyKey,omitempty"`
	ResetContext   bool                  `json:"resetContext,omitempty"`
	Model          string                `json:"model,omitempty"`
	Effort         string                `json:"effort,omitempty"`
	FastMode       bool                  `json:"fastMode,omitempty"`
	PermissionMode domain.PermissionMode `json:"permissionMode,omitempty"`
	PickedByPerson bool                  `json:"pickedByPerson,omitempty"`
	// PickedAt and Limit are heldRaise's at and limit.
	PickedAt          int64                  `json:"pickedAt,omitempty"`
	Limit             *domain.PermissionMode `json:"limit,omitempty"`
	Ultracode         bool                   `json:"ultracode,omitempty"`
	AutoCompactWindow string                 `json:"autoCompactWindow,omitempty"`
}

func (s *Service) encodeQueuedProviderSwitch(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest) (string, error) {
	var limit *domain.PermissionMode
	var pickedAt int64
	if request.PermissionMode != "" && request.PickedByPerson {
		record, err := s.requireChatSession(ctx, id)
		if err != nil {
			return "", err
		}
		if record.Metadata.Permissions == domain.PermissionModeAsk {
			limit, pickedAt = &record.Metadata.RaisedPermissions, s.nextPickAt()
			if held := raiseHeldBy(ctx); held != nil {
				pickedAt = held.at
			}
		}
	}
	encoded, err := json.Marshal(queuedProviderSwitch{
		TargetHarness: request.TargetHarness, IdempotencyKey: request.IdempotencyKey,
		Model: request.Model, Effort: request.Effort, FastMode: request.FastMode,
		PermissionMode: request.PermissionMode, PickedByPerson: request.PickedByPerson, PickedAt: pickedAt, Limit: limit, Ultracode: request.Ultracode,
		AutoCompactWindow: request.AutoCompactWindow, ResetContext: request.ResetContext,
	})
	if err != nil {
		return "", errors.Errorf("encode queued provider switch: %w", err)
	}
	return string(encoded), nil
}

// QueuedSwitchTarget is the agent a queued turn's stored switch names, or empty.
func QueuedSwitchTarget(stored string) domain.AgentHarness {
	var picked queuedProviderSwitch
	if stored == "" || json.Unmarshal([]byte(stored), &picked) != nil {
		return ""
	}
	return picked.TargetHarness
}

// QueuedSwitchResetsContext identifies queued messages that need a fresh session.
func QueuedSwitchResetsContext(stored string) bool {
	var picked queuedProviderSwitch
	return json.Unmarshal([]byte(stored), &picked) == nil && picked.ResetContext
}

// waitsForQueuedSwitch reports whether the message is queued with a switch that
// has not run yet.
func (s *Service) waitsForQueuedSwitch(ctx context.Context, id domain.SessionID, clientMessageID string) bool {
	return slices.ContainsFunc(s.queuedForSwitch(ctx, id), func(turn domain.QueuedTurn) bool {
		return turn.ClientMessageID == clientMessageID
	})
}

// queueLeavesAgent reports whether a queued message takes the chat off harness, or to a fresh session.
func (s *Service) queueLeavesAgent(ctx context.Context, id domain.SessionID, harness domain.AgentHarness) bool {
	return slices.ContainsFunc(s.queuedForSwitch(ctx, id), func(turn domain.QueuedTurn) bool {
		return QueuedSwitchTarget(turn.ProviderSwitchJSON) != harness || QueuedSwitchResetsContext(turn.ProviderSwitchJSON)
	})
}

// queuedForSwitch lists the queued messages that wait on a switch.
func (s *Service) queuedForSwitch(ctx context.Context, id domain.SessionID) []domain.QueuedTurn {
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return nil
	}
	queued, err := s.store.ListQueuedBatch(ctx, conversation.ID, 0)
	if err != nil {
		return nil
	}
	return slices.DeleteFunc(queued, func(turn domain.QueuedTurn) bool { return turn.ProviderSwitchJSON == "" })
}

// switchWaitsForAgent reports whether err refused a switch only because the
// chat's agent has a turn running or messages queued, which a message sent with
// the switch can wait out in the queue. An approval or question belongs to the
// running turn, so the switch waits for its answer as that turn does. Any other
// busy refusal (another handoff) has no drain coming to run the switch, so it
// stays a refusal.
func (s *Service) switchWaitsForAgent(ctx context.Context, id domain.SessionID, err error) bool {
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) ||
		(refusal.Kind != domain.ProviderSwitchRefusalBusy && refusal.Kind != domain.ProviderSwitchRefusalPendingInteraction) {
		return false
	}
	controller, controllerErr := s.Controller(id)
	if controllerErr != nil {
		return false
	}
	if controller.busy() {
		return true
	}
	if refusal.Kind != domain.ProviderSwitchRefusalBusy || !errors.Is(err, ErrTurnRunning) {
		return false
	}
	_, queueErr := controller.store.NextQueuedTurn(ctx, controller.conversation.ID)
	return queueErr == nil
}

// queuedSwitchLimit bounds a switch the queue runs on its own; no request waits on it.
const queuedSwitchLimit = 3 * time.Minute

// runQueuedSwitch moves the chat to the agent its next queued message was sent
// to, then lets the queue go on. A controller calls it when that message reaches
// the head of the queue; it returns at once.
func (s *Service) runQueuedSwitch(id domain.SessionID) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), queuedSwitchLimit)
		defer cancel()
		if err := s.switchForQueuedMessage(ctx, id); err != nil {
			s.log.Warn("provider switch for a queued message", "session", id, "error", err)
		}
	}()
}

// pastQueuedSwitchLimit gives what must still run after a queued switch has spent
// its limit a new one. Nothing else comes back for a queue left there.
func pastQueuedSwitchLimit(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx.Err() == nil {
		return ctx, func() {}
	}
	return context.WithTimeout(context.WithoutCancel(ctx), queuedSwitchLimit)
}

func (s *Service) switchForQueuedMessage(ctx context.Context, id domain.SessionID) error {
	unlock, err := s.lockProviderSwitch(ctx, id)
	if err != nil {
		// Another switch held the chat for the whole limit. Whatever it left queued
		// is drained again, which asks for this switch anew if it is still wanted.
		drainCtx, cancel := pastQueuedSwitchLimit(ctx)
		defer cancel()
		controller, controllerErr := s.Controller(id)
		if controllerErr != nil {
			return errors.Join(err, controllerErr)
		}
		return errors.Join(err, controller.drain(drainCtx))
	}
	defer unlock()
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return err
	}
	// Read under the lock: an earlier run may have switched for this message already.
	queued, err := s.store.NextQueuedTurn(ctx, conversation.ID)
	if errors.Is(err, domain.ErrNoQueuedTurn) || (err == nil && queued.ProviderSwitchJSON == "") {
		return nil
	} else if err != nil {
		return err
	}
	ctx, raise := s.holdRaise(ctx)
	var picked queuedProviderSwitch
	err = json.Unmarshal([]byte(queued.ProviderSwitchJSON), &picked)
	if err == nil {
		raise.limit, raise.at = picked.Limit, cmp.Or(picked.PickedAt, raise.at)
		request := domain.ProviderSwitchRequest{
			TargetHarness: picked.TargetHarness, IdempotencyKey: picked.IdempotencyKey,
			Model: picked.Model, Effort: picked.Effort, FastMode: picked.FastMode,
			PermissionMode: picked.PermissionMode, PickedByPerson: picked.PickedByPerson, Ultracode: picked.Ultracode,
			AutoCompactWindow: picked.AutoCompactWindow, QueuedTurnID: queued.TurnID, ResetContext: picked.ResetContext,
		}
		// The agent may be the picked one by now: another window switched to it, or
		// the daemon restarted after the switch and before the message was released.
		if err = s.switchProvider(context.WithValue(ctx, queuedSwitchKey{}, true), id, request, &domain.ProviderSwitchResult{}, true); errors.Is(err, domain.ErrProviderAlreadyActive) {
			// A mode picked in the chat while this message waited is the newer choice.
			record, readErr := s.requireChatSession(ctx, id)
			if readErr == nil && s.outdated(record, raise) {
				request.PermissionMode = ""
			}
			if err = readErr; err == nil {
				_, err = s.applyPicksToActiveTarget(ctx, id, request, &domain.ProviderSwitchResult{})
			}
		}
	}
	var refusal *domain.ProviderSwitchError
	var failure string
	switched := err == nil
	timedOut := !switched && ctx.Err() != nil
	switch {
	case switched:
	case errors.Is(err, errQueuedSwitchMoved):
		// The queue changed while the switch was being prepared, and the chat has not
		// moved. The drain below starts again from the message that is next now.
		err = nil
	case !timedOut && errors.As(err, &refusal) && (refusal.Kind == domain.ProviderSwitchRefusalBusy ||
		refusal.Kind == domain.ProviderSwitchRefusalPendingInteraction ||
		refusal.Kind == domain.ProviderSwitchRefusalRecoveryRequired):
		// Something has the agent again, or it is not up yet. The message stays
		// queued, and the next drain comes back here.
		return err
	default:
		// The switch cannot run, so the message fails where the user can see why
		// and send it again, and the messages behind it go on. One that ran out of
		// time fails too: no drain is coming to try it again.
		failure = fmt.Sprintf("Could not switch to %s: %v", picked.TargetHarness, err)
		if timedOut {
			failure = fmt.Sprintf("Could not switch to %s in time. Send the message again.", picked.TargetHarness)
		}
	}
	ctx, cancel := pastQueuedSwitchLimit(ctx)
	defer cancel()
	if failure != "" {
		return errors.Join(err, s.failQueuedSwitch(ctx, id, conversation.ID, queued.TurnID, failure))
	}
	controller, controllerErr := s.Controller(id)
	if controllerErr != nil {
		return controllerErr
	}
	if switched {
		if err := controller.drainAfterQueuedSwitch(ctx, queued.TurnID); err != nil {
			return errors.Join(err, s.dropRaise(ctx, id, raise))
		}
		sent, err := s.store.TurnByID(ctx, queued.TurnID)
		if err != nil || unsent(sent.State) {
			return errors.Join(err, s.dropRaise(ctx, id, raise))
		}
		return s.finishRaise(ctx, id, raise)
	}
	return controller.drain(ctx)
}

func unsent(state domain.TurnState) bool {
	return state == domain.TurnStateQueued || state == domain.TurnStateFailed || state == domain.TurnStateCancelled || state == domain.TurnStateInterrupted
}

// saveSteeredPick saves the mode sent with a queued message that the running turn took in.
func (s *Service) saveSteeredPick(id domain.SessionID, stored string) {
	var picked queuedProviderSwitch
	if json.Unmarshal([]byte(stored), &picked) != nil || !picked.PickedByPerson || picked.PickedAt == 0 || picked.PermissionMode == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), nativeEditHandoffLimit)
		defer cancel()
		controller, err := s.Controller(id)
		if err != nil || controller.harness != domain.HarnessCodex || picked.TargetHarness != domain.HarnessCodex {
			return
		}
		if err := s.finishRaise(ctx, id, &heldRaise{mode: picked.PermissionMode, at: picked.PickedAt, limit: picked.Limit}); err != nil {
			s.log.Warn("save the permission mode of a steered message", "session", id, "error", err)
		}
	}()
}

// failQueuedSwitch fails the queued message turnID, whose switch cannot run, and
// lets the queue go on. The user may have cancelled or moved the message while the
// switch was being prepared, so it fails only if it is still next in the queue.
//
// A failed switch can leave the chat with no agent: the new one did not start and
// the old one did not come back. Nothing can cancel or move a queued message
// then, and the gate keeps an agent from starting while the message is failed.
func (s *Service) failQueuedSwitch(ctx context.Context, id domain.SessionID, conversationID, turnID, reason string) error {
	gate := s.controllerGate(domain.SessionConversationOwner(id))
	if err := gate.lock(ctx); err != nil {
		return err
	}
	if controller, err := s.Controller(id); err == nil {
		gate.unlock()
		return controller.failQueuedSwitch(ctx, turnID, reason)
	}
	defer gate.unlock()
	next, err := s.store.NextQueuedTurn(ctx, conversationID)
	if errors.Is(err, domain.ErrNoQueuedTurn) || (err == nil && next.TurnID != turnID) {
		return nil
	} else if err != nil {
		return err
	}
	return s.store.SettleTurnByID(ctx, turnID, domain.TurnStateFailed, reason, s.now())
}

// applyPicksToActiveTarget gives the agent already running the model, effort
// and permission mode a switch to it named. A pick it cannot take refuses the
// message before anything is sent.
func (s *Service) applyPicksToActiveTarget(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest, result *domain.ProviderSwitchResult) (bool, error) {
	if request.Model == "" && request.Effort == "" && request.PermissionMode == "" {
		return false, nil
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return false, err
	}
	defer release()
	unchanged, err := s.commitPicks(ctx, controller, id, request)
	if err != nil {
		return false, err
	}
	controller.mu.Lock()
	running := controller.pendingTurnID != ""
	controller.mu.Unlock()
	switch {
	case request.Force && running:
		queued, _ := controller.store.ListQueuedBatch(ctx, controller.conversation.ID, 0)
		switch err := controller.Interrupt(ctx); {
		case err == nil:
			result.StoppedTurn, result.CancelledQueued = true, len(queued)
		case !errors.Is(err, ErrNoActiveTurn):
			result.Warnings = append(result.Warnings, fmt.Sprintf("the running turn did not stop: %v", err))
		}
	case unchanged:
		return false, nil
	case running:
		result.Warnings = append(result.Warnings, "the running turn keeps its old settings; the next turn uses the new ones (--force stops it now)")
	}
	return true, nil
}

// commitPicks holds the settings from read to write, so request changes only what it names.
func (s *Service) commitPicks(ctx context.Context, controller *Controller, id domain.SessionID, request domain.ProviderSwitchRequest) (unchanged bool, err error) {
	if err := controller.settingsGate.lock(ctx); err != nil {
		return false, err
	}
	defer controller.settingsGate.unlock()
	picked, err := pickedSettings(ctx, controller, request)
	if err != nil {
		return false, err
	}
	settingsCtx := context.WithValue(ctx, personPickKey{}, request.PickedByPerson)
	if held := raiseHeldBy(ctx); held != nil && request.PermissionMode != "" {
		held.remember(ctx, controller)
		if err := s.savePickedMode(settingsCtx, controller, request.PermissionMode, true); err != nil {
			return false, err
		}
	}
	if picked == controller.Settings() {
		return true, nil
	}
	if _, err := s.setTurnSettingsLocked(settingsCtx, controller, domain.SessionConversationOwner(id), picked); err != nil {
		return false, picksRefused(request, err)
	}
	return false, nil
}

// pickedSettings is the chat's settings with request's model, effort and
// permission mode, or a refusal of a model the agent does not offer.
func pickedSettings(ctx context.Context, controller *Controller, request domain.ProviderSwitchRequest) (domain.ConversationSettings, error) {
	picked := controller.Settings()
	if choices := liveModelChoices(ctx, controller); request.Model != "" && len(choices) > 0 {
		i := slices.IndexFunc(choices, func(choice ports.ChatConfigOptionChoice) bool { return strings.EqualFold(choice.Value, request.Model) })
		if i < 0 {
			offered := make([]string, 0, len(choices))
			for _, choice := range choices {
				offered = append(offered, choice.Value)
			}
			return picked, &domain.ProviderSwitchError{
				Kind:   domain.ProviderSwitchRefusalUnsupported,
				Detail: fmt.Sprintf("%s is not one of this chat's models: %s", request.Model, strings.Join(offered, ", ")),
			}
		}
		request.Model = choices[i].Value
	}
	picked.Model = cmp.Or(request.Model, picked.Model)
	picked.ReasoningEffort = cmp.Or(request.Effort, picked.ReasoningEffort)
	if mode := ports.NormalizePermissionMode(request.PermissionMode); request.PermissionMode != "" && mode != ports.NormalizePermissionMode(picked.ApprovalMode) {
		picked.ApprovalMode = mode
	}
	return picked, nil
}

func picksRefused(request domain.ProviderSwitchRequest, err error) error {
	return &domain.ProviderSwitchError{
		Kind:   domain.ProviderSwitchRefusalUnsupported,
		Detail: fmt.Sprintf("%s is already active and did not take the picked settings: %v", request.TargetHarness, err),
		Cause:  err,
	}
}

func liveModelChoices(ctx context.Context, controller *Controller) []ports.ChatConfigOptionChoice {
	configurer, ok := controller.conv.(ports.ChatConfigOptionController)
	if !ok {
		return nil
	}
	options, err := configurer.ListConfigOptions(ctx)
	if err != nil {
		return nil
	}
	for _, option := range options {
		if option.ID == "model" {
			return option.Choices
		}
	}
	return nil
}

// lockProviderSwitch admits one provider switch per session at a time.
func (s *Service) lockProviderSwitch(ctx context.Context, id domain.SessionID) (func(), error) {
	value, _ := s.providerSwitches.LoadOrStore(id, make(chan struct{}, 1))
	slot, _ := value.(chan struct{})
	select {
	case slot <- struct{}{}:
		return func() { <-slot }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *Service) messageDelivered(ctx context.Context, id domain.SessionID, clientMessageID string) (bool, error) {
	if clientMessageID == "" {
		return false, nil
	}
	// A session without a conversation has nothing delivered; the switch says why.
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return false, nil //nolint:nilerr // The switch reports the session's state itself.
	}
	_, found, err := s.store.ConversationMessageByClientID(ctx, conversation.ID, clientMessageID)
	return found, err
}

// switchProvider moves the session to request's agent and, when that changed
// the agent, records the choice. A failed record is logged, not the switch's error.
func (s *Service) switchProvider(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest, result *domain.ProviderSwitchResult, withMessage bool) error {
	if request.ResetContext && s.reader != nil {
		conversation, err := s.store.ConversationForSession(ctx, id)
		if err != nil {
			return err
		}
		rows, err := s.reader.LoadConversationSnapshot(ctx, conversation.ID)
		if err != nil {
			return err
		}
		for _, activity := range rows.Activities {
			var marker providerSwitchActivityDetail
			if activity.RequestID == request.IdempotencyKey && json.Unmarshal(activity.Detail, &marker) == nil && marker.Event == "context_reset" {
				request.ResetContext = false
				break
			}
		}
	}
	var before domain.AgentHarness
	var report *agentSwitchReport
	if stored, found, err := s.sessions.GetSession(ctx, id); err == nil && found {
		before = stored.Harness
		report = s.beginAgentSwitch(ctx, id, stored, request, withMessage)
	}
	err := s.switchProviderAgent(ctx, id, request, result)
	if request.QueueWhenBusy && withMessage && ctx.Value(queuedSwitchKey{}) == nil && s.switchWaitsForAgent(ctx, id, err) {
		report.queued()
	} else {
		report.finish(err)
	}
	if err != nil {
		s.recheckSwitchTarget(request.TargetHarness, err)
		return err
	}
	if s.agentChoices != nil && before != request.TargetHarness {
		if err := s.agentChoices.RecordAgentChoice(context.WithoutCancel(ctx), id); err != nil {
			s.log.Warn("record agent choice after provider switch", "session", id, "error", err)
		}
	}
	return nil
}

type pauseDrainOnStartKey struct{}

func withPauseDrainOnStart(ctx context.Context) context.Context {
	return context.WithValue(ctx, pauseDrainOnStartKey{}, true)
}

func pauseDrainOnStart(ctx context.Context) bool {
	v, _ := ctx.Value(pauseDrainOnStartKey{}).(bool)
	return v
}

type switchAgentOptions struct {
	expectedTurnID           string
	refusePendingInteraction bool
	pauseTargetDrain         bool
	target                   **Controller
}

func (s *Service) switchProviderAgent(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest, result *domain.ProviderSwitchResult) error {
	return s.switchProviderAgentWithOptions(ctx, id, request, result, switchAgentOptions{})
}

func (s *Service) switchProviderAgentWithOptions(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest, result *domain.ProviderSwitchResult, opts switchAgentOptions) error {
	if request.TargetHarness == "" {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: "target provider is required"}
	}
	if !request.TargetHarness.IsKnown() {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: fmt.Sprintf("unknown agent %q; run ao agent ls for the agents you can switch to", request.TargetHarness)}
	}
	stored, found, err := s.sessions.GetSession(ctx, id)
	if err != nil {
		return err
	} else if !found {
		return errors.Errorf("switch %s: %w", id, ports.ErrSessionNotFound)
	} else if ports.InRemovedCloudSandbox(stored.Metadata.WorkspacePath) {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: ports.ErrCloudSandboxRemoved.Error()}
	} else if request.ResetContext && domain.NormalizeSessionMode(stored.Mode) != domain.SessionModeChat {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: "fresh sessions require Chat mode"}
	} else if domain.NormalizeSessionMode(stored.Mode) == domain.SessionModeTUI && s.terminalSwitcher != nil {
		// One builder writes the note for both UIs.
		started := time.Now()
		sameAgent := stored.Harness == request.TargetHarness
		if !sameAgent {
			if request.HandoffNote, err = s.HandoffNote(ctx, stored, request.TargetHarness, strings.TrimSpace(request.IdempotencyKey)); err != nil {
				return err
			}
		}
		noteReady := time.Since(started)
		if err := s.terminalSwitcher.SwitchTUIProvider(ctx, id, request); err != nil {
			return err
		}
		result.SettingsUpdated = sameAgent
		if request.Force {
			result.StoppedTurn = stored.Activity.State == domain.ActivityActive
			result.FailedApprovals = stored.Activity.State == domain.ActivityWaitingInput || stored.Activity.State == domain.ActivityBlocked
		}
		s.log.Info("provider switch timing", "session", id, "mode", "terminal",
			"source", stored.Harness, "target", request.TargetHarness,
			"handoff_note", noteReady, "total", time.Since(started))
		return nil
	}
	if !s.SupportsChat(request.TargetHarness) {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: fmt.Sprintf("%s does not support Chat", request.TargetHarness)}
	}
	// A chat asleep, or still waking, has no source agent to hand over from
	// yet. It is woken first, as a message to it would be.
	if !s.HasLiveChatController(id) {
		err := s.wakeHibernated(ctx, id)
		resumed := false
		if errors.Is(err, ErrNoController) && !stored.IsTerminated && s.resumeAgent != nil {
			resumeCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
			err = s.resumeAgent(resumeCtx, id)
			cancel()
			resumed = true
			if err == nil && !s.HasLiveChatController(id) {
				// A resume can succeed by recovering the session's status alone,
				// leaving no agent to hand over; that is a start that did not happen.
				err = errors.New("the resume finished without starting the agent")
			}
		}
		if err != nil && !errors.Is(err, ErrNoController) {
			if opts.expectedTurnID == "" && s.coldSwitchLaunch != nil && !stored.IsTerminated && ctx.Err() == nil {
				// The agent cannot start, so it cannot take part in the handoff.
				// The note is built from AO's stored transcript either way; only
				// stopping a running source is skipped.
				s.log.Warn("provider switch: source agent could not start; handing over from the stored transcript",
					"session", id, "source", stored.Harness, "target", request.TargetHarness, "error", err)
				return s.coldSwitchProvider(ctx, id, request, result, err)
			}
			if resumed {
				return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalRecoveryRequired, Detail: fmt.Sprintf("the chat's %s agent has exited and could not be started to hand over: %v", stored.Harness, err), Cause: sourceRestoreError{err}}
			}
			return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalRecoveryRequired, Detail: "the chat's agent could not be woken: " + err.Error(), Cause: sourceRestoreError{err}}
		}
	}
	owner := domain.SessionConversationOwner(id)
	gate := s.controllerGate(owner)
	if err := gate.lock(ctx); err != nil {
		return err
	}
	defer gate.unlock()
	// Read under the lock: a switch that ran while this one waited has moved the
	// session to another agent and owner.
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return err
	}
	if record.IsTerminated {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalRecoveryRequired, Detail: "terminated sessions must be restored before switching"}
	}

	source, err := s.Controller(id)
	if err != nil {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalRecoveryRequired, Detail: "the source Chat controller is not ready", Cause: err}
	}
	if source.harness == request.TargetHarness && !request.ResetContext {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalAlreadyActive, Detail: "target provider is already active", Cause: domain.ErrProviderAlreadyActive}
	}
	if request.ResetContext {
		settingsCtx, cancel := context.WithTimeout(ctx, nativeEditHandoffLimit)
		err := source.settingsGate.lock(settingsCtx)
		cancel()
		if err != nil {
			return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: "the agent's settings are still changing"}
		}
		defer source.settingsGate.unlock()
	}
	if request.ResetContext && source.harness == request.TargetHarness {
		settings := source.Settings()
		preserveResetSettings(&request, settings)
	}
	// The target runs under the chat's own permission mode, so an agent that only
	// runs with permissions bypassed (Pi) can take over a chat that has them.
	permissions, chatPermissions, err := s.switchPermissions(ctx, source, request)
	if err != nil {
		return err
	}
	if err := s.PreflightChat(ctx, request.TargetHarness, permissions); err != nil {
		kind := domain.ProviderSwitchRefusalUnavailable
		if errors.Is(err, ports.ErrChatUnsupported) {
			kind = domain.ProviderSwitchRefusalUnsupported
		}
		return &domain.ProviderSwitchError{Kind: kind, Detail: err.Error(), Cause: err}
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return err
	}
	pending, err := s.store.HasPendingConversationInteractions(ctx, conversation.ID)
	if err != nil {
		return err
	} else if pending && (!request.Force || opts.refusePendingInteraction) {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalPendingInteraction, Detail: "the agent is waiting on an approval or question"}
	}
	if !request.Force && source.busy() {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: "the provider is still working"}
	}
	started := time.Now()
	var noteInput domain.HandoffNoteInput
	if !request.ResetContext {
		noteInput, err = s.handoffNoteInput(ctx, record, request.TargetHarness, strings.TrimSpace(request.IdempotencyKey), time.Time{})
		if err != nil {
			return err
		}
	}
	// Read before anything stops, so a request that is no longer the chat's latest
	// refuses the switch while the source still runs.
	if noteInput.UnfinishedRequest, err = s.unfinishedRequest(ctx, conversation.ID, request.ResumeTurnID); err != nil {
		return err
	}
	startCfg, sourceDriver, err := s.branchLaunchConfig(ctx, source)
	if err != nil {
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalRecoveryRequired, Detail: "source launch configuration is unavailable", Cause: err}
	}
	// The saved settings can name the owner from before an earlier switch; the
	// target start and source restore check it against the session as it is now.
	startCfg.ExpectedControllerOwner = record.ControllerOwner()
	activeBranch, err := s.store.ConversationBranch(ctx, conversation.ID, conversation.ActiveBranchID)
	if err != nil {
		return err
	}
	hasPrior, err := s.hasPriorConversation(ctx, conversation, activeBranch, noteInput.Turns)
	if err != nil {
		return err
	}
	// Only a switch lets queued messages stay, and only those a failed turn's
	// queue hold explains; an edit or a branch activation refuses them.
	beginHandoff := func(ctx context.Context) (domain.ProviderSwitchResult, error) {
		return domain.ProviderSwitchResult{}, source.BeginIdleProviderSwitchHandoff(ctx, request.QueuedTurnID)
	}
	if request.Force {
		if request.KeepQueue {
			beginHandoff = func(ctx context.Context) (domain.ProviderSwitchResult, error) {
				return source.beginForcedBranchHandoff(ctx, opts.expectedTurnID)
			}
		} else {
			beginHandoff = source.BeginForcedBranchHandoff
		}
	}
	if opts.refusePendingInteraction {
		if latestPending, pendingErr := s.store.HasPendingConversationInteractions(ctx, conversation.ID); pendingErr != nil {
			return pendingErr
		} else if latestPending {
			return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalPendingInteraction, Detail: "the agent is waiting on an approval or question"}
		}
	}
	forced, err := beginHandoff(ctx)
	if err != nil {
		if errors.Is(err, ErrForcedHandoffStoppedSource) {
			restoreCtx, cancelRestore := context.WithTimeout(context.WithoutCancel(ctx), nativeEditHandoffLimit)
			defer cancelRestore()
			if restoreErr := s.restoreClosedSourceController(restoreCtx, id, source, activeBranch, startCfg, sourceDriver); restoreErr != nil {
				err = errors.Join(err, sourceRestoreError{restoreErr})
			}
			source.AbortHandoff()
		}
		var refusal *domain.ProviderSwitchError
		if errors.As(err, &refusal) {
			return err
		}
		detail := err.Error()
		if errors.Is(err, ErrTurnRunning) {
			// ErrTurnRunning's own text names a rollback; this refusal is a switch.
			detail = "the agent is still working, or has queued messages to run; switch when it is idle"
		}
		return &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalBusy, Detail: detail, Cause: err}
	}
	*result = forced
	result.FailedApprovals = request.Force && pending
	abortSource := true
	defer func() {
		if abortSource {
			source.AbortHandoff()
		}
	}()
	// The outgoing provider's model, for the handoff marker. Read before it is stopped.
	sourceModel := cmp.Or(source.Settings().Model, record.Metadata.Model)
	operationCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), nativeEditHandoffLimit)
	defer cancel()
	// The source is idle, so list the changed files while it stops when there is
	// a prior conversation to hand over.
	var changedFiles chan []string
	if hasPrior && !request.ResetContext {
		changedFiles = make(chan []string, 1)
		go func() {
			changedFiles <- handoffChangedFiles(operationCtx, record.Metadata.WorkspacePath, record.Metadata.DiffBaseSHA)
		}()
	}
	// restore brings a stopped source back, or the session would sit idle with
	// no provider behind it.
	restore := func(err error) error {
		if restoreErr := s.restoreClosedSourceController(operationCtx, id, source, activeBranch, startCfg, sourceDriver); restoreErr != nil {
			return errors.Join(err, sourceRestoreError{restoreErr})
		}
		abortSource = false
		return err
	}
	stopStarted := time.Now()
	if err := source.closeForBranchHandoff(operationCtx); err != nil {
		if err = errors.Errorf("stop source provider: %w", err); source.State() == ports.ChatControllerStopped {
			return restore(err)
		}
		return err
	}
	stopped := time.Since(stopStarted)
	var handoffNote string
	if hasPrior && !request.ResetContext {
		noteInput.ChangedFiles = <-changedFiles
		handoffNote = domain.BuildHandoffNote(noteInput)
	}
	noteReady := time.Since(stopStarted)

	targetCfg := cloneStartConfig(startCfg)
	targetCfg.Harness = request.TargetHarness
	targetCfg.ProviderConversationID = ""
	// The source may have been rejoined after a daemon restart. The target is a
	// new provider with no host to rejoin, so it must be allowed to start one.
	targetCfg.ReconnectOnly = false
	// The prepared env follows the source agent's endpoint and credential
	// policy. Without the target's own, an agent signed in through AO (Claude
	// Code's saved setup token) reads as signed out and the start fails as an
	// unavailable driver.
	s.useTargetEnv(id, &targetCfg)
	targetCfg.ProviderSwitch = &domain.ChatProviderSwitch{
		ConversationID: conversation.ID, SourceBranchID: activeBranch.ID,
		SourceSequence: conversation.LatestSequence, Bootstrap: handoffNote, ResetContext: request.ResetContext,
		KeepQueue: source.queueKeptThroughHandoff(),
	}
	if request.TargetHarness == domain.HarnessClaudeCode || domain.CanTurnOffAutoCompact(request.TargetHarness) {
		targetCfg.ProviderSwitch.AutoCompactWindow = request.AutoCompactWindow
	}
	targetCfg.Model, targetCfg.Effort = request.Model, request.Effort
	targetCfg.Permissions = permissions
	targetCfg.ControllerReady = s.commitProviderSwitch(operationCtx, id, request, providerSwitchSource{
		harness: source.harness, model: sourceModel,
		autoCompactWindow: targetCfg.ProviderSwitch.AutoCompactWindow,
		permissions:       permissions, chatPermissions: chatPermissions,
		recordMarker: hasPrior,
		planMode:     request.ResetContext && source.harness == request.TargetHarness && source.Settings().PlanMode,
	})

	// The context reading is the outgoing model's; the target reports its own.
	if err := s.store.RecordUsage(operationCtx, conversation.ID, domain.ConversationUsage{}); err != nil {
		s.log.Warn("clear source usage before provider switch", "session", id, "error", err)
	}
	targetStarted := time.Now()
	startCtx := operationCtx
	if opts.pauseTargetDrain {
		startCtx = withPauseDrainOnStart(operationCtx)
	}
	target, err := s.startLocked(startCtx, targetCfg)
	if err != nil {
		return errors.Errorf("start target provider: %w", restore(err))
	}
	if opts.target != nil {
		*opts.target = target
	}
	source.completeBranchHandoff()
	abortSource = false
	s.log.Info("provider switch timing", "session", id, "mode", "chat",
		"source", source.harness, "target", request.TargetHarness,
		"stop_source", stopped, "stop_and_note", noteReady, "start_target", time.Since(targetStarted),
		"total", time.Since(started))
	s.adoptTargetsLiveModel(operationCtx, id, target, request.Model)
	if request.FastMode {
		// Fast mode is a setting of the running controller, not of its launch.
		settings := target.Settings()
		settings.FastMode = true
		if err := target.SetSettings(operationCtx, settings); err != nil {
			s.log.Warn("apply fast mode after provider switch", "session", id, "error", err)
		}
	}
	return nil
}

// switchPermissions is the permission mode a switch target starts with, and
// the chat's own: the one picked for the target, else the chat's current one,
// else the one its agent was launched with, else Auto. The chat's current mode
// is the one it had before the source was brought in, when the source could not
// run in it. A target that cannot run in the chat's mode starts in the strictest
// one it can: Kimi in its default, Pi with permissions bypassed, as the picker
// shows beforehand.
func (s *Service) switchPermissions(ctx context.Context, source *Controller, request domain.ProviderSwitchRequest) (start, chat ports.PermissionMode, err error) {
	return s.switchPermissionsFrom(ctx, source.sessionID, source.conversation.ID, source.harness, s.sourcePermissions(ctx, source), request)
}

// switchPermissionsFrom is switchPermissions for a source whose current mode is
// already known, including one with no running controller.
func (s *Service) switchPermissionsFrom(
	ctx context.Context,
	id domain.SessionID,
	conversationID string,
	sourceHarness domain.AgentHarness,
	mode ports.PermissionMode,
	request domain.ProviderSwitchRequest,
) (start, chat ports.PermissionMode, err error) {
	if request.PermissionMode != "" {
		mode = ports.NormalizePermissionMode(request.PermissionMode)
	} else {
		marker, ok, err := s.latestSwitchMarker(ctx, conversationID)
		if err != nil {
			return "", "", &domain.ProviderSwitchError{
				Kind: domain.ProviderSwitchRefusalUnavailable, Detail: "could not read this chat's saved permission mode; try again", Cause: err,
			}
		}
		if ok && marker.TargetHarness == sourceHarness && marker.ChatPermissionMode != "" && marker.PermissionMode == mode {
			mode = marker.ChatPermissionMode
		}
	}
	limitMode, _, err := s.permissionLimit(ctx, id, request.TargetHarness)
	if err != nil {
		return "", "", &domain.ProviderSwitchError{
			Kind: domain.ProviderSwitchRefusalUnavailable, Detail: "could not read this session's permission limit; try again", Cause: err,
		}
	}
	within := limitMode(mode)
	if within != mode && request.PermissionMode != "" && !request.PickedByPerson {
		return "", "", &domain.ProviderSwitchError{
			Kind: domain.ProviderSwitchRefusalUnsupported, Detail: ErrOnlyPersonRaisesMode.Error(), Cause: ErrOnlyPersonRaisesMode,
		}
	}
	mode = within
	start = mode
	if mode == ports.PermissionModeAsk {
		if request.TargetHarness == domain.HarnessCodex {
			return mode, mode, nil
		}
		start = ports.PermissionModeDefault
	}
	modes, err := s.PermissionModes(ctx, request.TargetHarness)
	if err == nil && len(modes) > 0 && !slices.Contains(modes, start) {
		return modes[0], mode, nil
	}
	// An agent that cannot run at all is refused by the preflight after this.
	return start, mode, nil
}

// latestSwitchMarker is the conversation's newest switch marker: the one that
// brought in its current agent.
func (s *Service) latestSwitchMarker(ctx context.Context, conversationID string) (providerSwitchActivityDetail, bool, error) {
	if s.reader == nil {
		return providerSwitchActivityDetail{}, false, nil
	}
	rows, err := s.reader.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		return providerSwitchActivityDetail{}, false, err
	}
	for index := len(rows.Activities) - 1; index >= 0; index-- {
		var marker providerSwitchActivityDetail
		if json.Unmarshal(rows.Activities[index].Detail, &marker) == nil && (marker.Event == "provider_switch" || marker.Event == "context_reset") {
			return marker, true, nil
		}
	}
	return providerSwitchActivityDetail{}, false, nil
}

func (s *Service) sourcePermissions(ctx context.Context, source *Controller) ports.PermissionMode {
	s.mu.RLock()
	launched := s.startConfigs[source.owner()].Permissions
	s.mu.RUnlock()
	return ports.NormalizePermissionMode(cmp.Or(s.releasedSettings(ctx, source).ApprovalMode, launched, ports.PermissionModeAuto))
}

// adoptTargetsLiveModel saves the model the target runs when its chat does not
// offer the picked one (Claude Code's lists the newest of each family by alias),
// or the chat would show one model and save another. A pick the chat runs as a
// base model plus a reasoning level is offered, so it stays as picked.
func (s *Service) adoptTargetsLiveModel(ctx context.Context, id domain.SessionID, target *Controller, picked string) {
	configurer, ok := target.conv.(ports.ChatConfigOptionController)
	if picked == "" || !ok {
		return
	}
	options, err := configurer.ListConfigOptions(ctx)
	if err != nil {
		return
	}
	for _, option := range options {
		if option.Category != "model" && option.ID != "model" {
			continue
		}
		live := option.Current.Select
		if live == "" || live == picked || slices.ContainsFunc(option.Choices, func(choice ports.ChatConfigOptionChoice) bool { return choice.Value == picked }) {
			return
		}
		// A pick that folds its reasoning level into the model id (Antigravity's
		// gemini-3.8-flash-low) runs as the base model plus that level. The
		// picked id is kept, or a restart would apply the base at its default level.
		if resolver, ok := target.conv.(ports.ChatModelVariantResolver); ok {
			if base, split := resolver.ModelVariantBase(picked); split && base == live {
				return
			}
		}
		settings := target.Settings()
		settings.Model = live
		if err := target.SetSettings(ctx, settings); err != nil {
			s.log.Warn("save the switch target's own model", "session", id, "error", err)
		}
		return
	}
}

// useTargetEnv makes the target's launch env come from the target agent's own
// policy instead of the source's. It replaces, never wraps, the saved
// preparation, so repeated switches do not stack layers.
func (s *Service) useTargetEnv(id domain.SessionID, cfg *StartConfig) {
	if s.targetEnv == nil || cfg.PrepareControllerEnv == nil {
		return
	}
	preparer, harness := s.targetEnv, cfg.Harness
	cfg.PrepareControllerEnv = func(ctx context.Context, owner domain.SessionControllerOwner) (map[string]string, error) {
		return preparer.PrepareChatEnvForHarness(ctx, id, harness, owner)
	}
}

func preserveResetSettings(request *domain.ProviderSwitchRequest, settings domain.ConversationSettings) {
	if request.Model == "" {
		request.Model = settings.Model
		request.Effort = cmp.Or(request.Effort, settings.ReasoningEffort)
		request.FastMode = request.FastMode || settings.FastMode
		request.AutoCompactWindow = cmp.Or(request.AutoCompactWindow, settings.AutoCompactWindow)
	}
}

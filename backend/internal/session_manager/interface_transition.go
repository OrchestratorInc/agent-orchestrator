package sessionmanager

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	interfaceTransitionPoll               = 150 * time.Millisecond
	interfaceTransitionIdleSettle         = 750 * time.Millisecond
	interfaceTransitionSurfaceIdleSamples = 3
	interfaceTransitionStaleIdleLimit     = 5 * time.Second
	interfaceTransitionOutputLines        = 40
	interfaceInterruptSettle              = 2 * time.Second
	interfaceTransitionStopLimit          = 15 * time.Second
	interfaceTransitionStepLimit          = 45 * time.Second
	interfaceTransitionMoveLimit          = 30 * time.Second
	interfaceDeliveryRetry                = 2 * time.Second
	interfaceDeliveryIdlePoll             = 30 * time.Second
)

var (
	errDrainQuiescenceUnverified = errors.New("the Orchestrator daemon could not verify that the terminal was idle after the latest input. The source interface was left untouched; retry after the terminal settles")
	errDrainDecisionPending      = errors.New("the Orchestrator daemon found a provider decision waiting in Terminal. The source interface was left untouched; answer it in Terminal and retry, or choose Cancel request and switch")
)

// interfaceTransitionStore is optional so the existing narrow Manager Store
// port and its many focused fakes do not grow methods unrelated to their tests.
// Production's SQLite store implements the full capability.
type interfaceTransitionStore interface {
	CreateSessionInterfaceTransition(context.Context, domain.SessionInterfaceTransition) (domain.SessionInterfaceTransition, bool, error)
	// CreateSessionInterfaceTransitionAfter atomically verifies the exact latest
	// terminal predecessor and claims the next transition. predecessorMatched is
	// false when another saga superseded the user's recovery consent.
	CreateSessionInterfaceTransitionAfter(context.Context, domain.SessionInterfaceTransition, string) (domain.SessionInterfaceTransition, bool, bool, error)
	GetSessionInterfaceTransition(context.Context, string) (domain.SessionInterfaceTransition, bool, error)
	GetActiveSessionInterfaceTransition(context.Context, domain.SessionID) (domain.SessionInterfaceTransition, bool, error)
	GetLatestSessionInterfaceTransition(context.Context, domain.SessionID) (domain.SessionInterfaceTransition, bool, error)
	ListActiveSessionInterfaceTransitions(context.Context) ([]domain.SessionInterfaceTransition, error)
	ListDeliverableSessionInterfaceTransitions(context.Context) ([]domain.SessionInterfaceTransition, error)
	AdvanceSessionInterfaceTransition(context.Context, string, domain.SessionInterfaceTransitionPhase, domain.SessionInterfaceTransitionPhase, string, string, string, time.Time) (bool, error)
	CompleteSessionInterfaceTransition(context.Context, string, domain.SessionInterfaceTransitionPhase, string, time.Time) (bool, error)
	AcknowledgeSessionInterfaceTransitionNotice(context.Context, domain.SessionID, string, time.Time) (domain.SessionInterfaceTransition, bool, error)
	EnqueueSessionInterfaceTransitionMessage(context.Context, string, string, string, time.Time, ports.MessageDeliveryOptions) error
	ListPendingSessionInterfaceTransitionMessages(context.Context, string) ([]domain.SessionInterfaceTransitionMessage, error)
	MarkSessionInterfaceTransitionMessageDelivered(context.Context, int64, time.Time) error
	ListSessionInterfaceTransitionsAwaitingResume(context.Context) ([]domain.SessionInterfaceTransition, error)
	FinishSessionInterfaceTransitionResume(context.Context, string) error
}

type chatHandoffLauncher interface {
	ArmChatHandoff(context.Context, domain.SessionID, domain.SessionInterfaceTransitionPolicy) error
	PrepareChatHandoff(context.Context, domain.SessionID, domain.SessionInterfaceTransitionPolicy) error
	AbortChatHandoff(domain.SessionID)
}

type chatHandoffHistoryStore interface {
	ConversationForSession(context.Context, domain.SessionID) (domain.ConversationRecord, error)
	ConversationBranch(context.Context, string, string) (domain.ConversationBranch, error)
	HasConversationTurns(context.Context, string) (bool, error)
}

type runtimeInterrupter interface {
	Interrupt(context.Context, ports.RuntimeHandle) error
}

type interfaceTransitionRun struct {
	cancel  context.CancelFunc
	release func()
	done    chan struct{}
	// carriesWork is set for an orchestrator whose terminal work goes on in Chat.
	carriesWork bool
}

// InterfaceTransitionStatus is the controller-facing view used by desktop and
// mobile to decide whether to draw the switch and to render any durable attempt.
type InterfaceTransitionStatus struct {
	Supported  bool
	TargetMode domain.SessionMode
	ReasonCode string
	Reason     string
	Transition *domain.SessionInterfaceTransition
}

// InterfaceTransitionStatus reports target availability plus the latest durable
// attempt. It checks native-conversation readiness and preflights a Chat target
// without launching a Chat session, so a missing driver runtime does not leave
// the switch enabled. Launch-time auth and races can still fail after status.
func (m *Manager) InterfaceTransitionStatus(
	ctx context.Context,
	id domain.SessionID,
) (InterfaceTransitionStatus, error) {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return InterfaceTransitionStatus{}, errors.Errorf("interface transition status %s: %w", id, err)
	}
	if !ok {
		return InterfaceTransitionStatus{}, ErrNotFound
	}
	target := oppositeSessionMode(rec.Mode)
	status := InterfaceTransitionStatus{TargetMode: target}
	if target == domain.SessionModeTUI && m.chatOnlyOrchestrator(ctx, rec.Kind) {
		status.ReasonCode = "ORCHESTRATOR_CHAT_ONLY"
		status.Reason = "An orchestrator runs in Chat only. Its workers can switch to Terminal UI."
	} else if rec.Kind == domain.KindSubagent {
		status.ReasonCode = "SUBAGENT_CHAT_ONLY"
		status.Reason = "A subagent runs in Chat only."
	} else if rec.IsTerminated {
		status.ReasonCode = "SESSION_TERMINATED"
		status.Reason = "Terminated sessions must be restored before switching interfaces."
	} else if interfaceWorkspaceUnavailable(rec) {
		status.ReasonCode = "WORKSPACE_UNAVAILABLE"
		status.Reason = "This session's workspace was never set up. Retry start before switching interfaces."
	} else if rec.NeedsImportResume() {
		status.ReasonCode = "WORKSPACE_UNAVAILABLE"
		status.Reason = "Open this imported chat once before switching interfaces."
	} else if target == domain.SessionModeChat && (m.chat == nil || !m.chat.SupportsChat(rec.Harness)) {
		status.ReasonCode = "CHAT_UNSUPPORTED"
		status.Reason = fmt.Sprintf("%s does not support Chat UI.", rec.Harness)
	} else if target == domain.SessionModeChat {
		if err := m.preflightInterfaceTarget(ctx, rec, domain.SessionInterfaceTransition{TargetMode: target}); err != nil {
			status.ReasonCode = interfaceTransitionErrorCode(err)
			status.Reason = err.Error()
		}
	}
	if status.ReasonCode == "" {
		if _, err := m.handoffNativeConversationID(ctx, rec); err != nil {
			if errors.Is(err, ErrInterfaceHandoffUnsupported) {
				// A degraded hermes Chat→TUI switch never needs the identity
				// pair: it resumes the native terminal when it can still be
				// resolved and starts a fresh TUI otherwise. A degraded hermes
				// TUI→Chat switch starts a fresh Chat conversation instead of
				// resuming one. Neither direction needs the pair.
				if target == domain.SessionModeTUI && m.hermesChatToTUIDegraded(rec) {
					status.Supported = true
				} else if target == domain.SessionModeChat && m.hermesIdentityDegraded(rec, domain.NormalizeSessionMode(rec.Mode)) {
					status.Supported = true
				} else {
					status.ReasonCode = "INTERFACE_HANDOFF_UNSUPPORTED"
				}
			} else if errors.Is(err, ErrNativeConversationMissing) {
				status.ReasonCode = "NATIVE_SESSION_MISSING"
			} else {
				// Config-load or transcript-inspection blips must not hard-error
				// the polled status: report unverified so the client keeps
				// polling with the control disabled. Start still fails hard.
				status.ReasonCode = "NATIVE_SESSION_UNVERIFIED"
			}
			status.Reason = err.Error()
		} else {
			status.Supported = true
		}
	}
	if store, ok := m.store.(interfaceTransitionStore); ok {
		latest, found, err := store.GetLatestSessionInterfaceTransition(ctx, id)
		if err != nil {
			return InterfaceTransitionStatus{}, err
		}
		if found {
			status.Transition = &latest
		}
	}
	return status, nil
}

// interfaceWorkspaceUnavailable reports a session whose start failed before
// its workspace existed. Neither controller can launch without one, so a switch
// would only fail and leave both stopped. A session still provisioning is not
// refused: its workspace is on the way.
func interfaceWorkspaceUnavailable(rec domain.SessionRecord) bool {
	return strings.TrimSpace(rec.Metadata.WorkspacePath) == "" && !rec.ProvisionState.IsProvisioning()
}

// StartInterfaceTransition durably claims the session and starts the handoff in
// the background. The caller gets the transition immediately; long-running
// drain mode therefore does not depend on an HTTP request timeout.
func (m *Manager) StartInterfaceTransition(
	ctx context.Context,
	id domain.SessionID,
	target domain.SessionMode,
	policy domain.SessionInterfaceTransitionPolicy,
	historyPolicy domain.SessionInterfaceTransitionHistoryPolicy,
) (domain.SessionInterfaceTransition, error) {
	return m.startInterfaceTransition(ctx, id, target, policy, historyPolicy, "", "")
}

// MoveWorkToChat moves an orchestrator's terminal to Chat without waiting for its turn, and has note be the first
// thing its agent reads there. The note waits in the durable outbox, so the agent gets it once, however the move ends.
func (m *Manager) MoveWorkToChat(ctx context.Context, id domain.SessionID, kind domain.OrchestratorMoveNoteKind, note string) (domain.SessionInterfaceTransition, error) {
	return m.startInterfaceTransition(ctx, id, domain.SessionModeChat, domain.SessionInterfaceTransitionInterrupt,
		domain.SessionInterfaceTransitionHistoryStrict, kind, note)
}

func (m *Manager) startInterfaceTransition(
	ctx context.Context,
	id domain.SessionID,
	target domain.SessionMode,
	policy domain.SessionInterfaceTransitionPolicy,
	historyPolicy domain.SessionInterfaceTransitionHistoryPolicy,
	noteKind domain.OrchestratorMoveNoteKind,
	note string,
) (domain.SessionInterfaceTransition, error) {
	if !target.Valid() {
		return domain.SessionInterfaceTransition{}, errors.Errorf("target mode %q is invalid", target)
	}
	if !policy.Valid() {
		return domain.SessionInterfaceTransition{}, errors.Errorf("transition policy %q is invalid", policy)
	}
	if !historyPolicy.Valid() {
		return domain.SessionInterfaceTransition{}, errors.Errorf("transition history policy %q is invalid", historyPolicy)
	}
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if !found {
		return domain.SessionInterfaceTransition{}, ErrNotFound
	}
	if target == domain.SessionModeTUI && m.chatOnlyOrchestrator(ctx, rec.Kind) {
		return domain.SessionInterfaceTransition{}, ErrOrchestratorChatOnly
	}
	if rec.Kind == domain.KindSubagent {
		return domain.SessionInterfaceTransition{}, errors.Errorf("%w: a subagent runs in Chat only", ErrSubagentInvalid)
	}
	if ports.InRemovedCloudSandbox(rec.Metadata.WorkspacePath) {
		return domain.SessionInterfaceTransition{}, ports.ErrCloudSandboxRemoved
	}
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return domain.SessionInterfaceTransition{}, ErrInterfaceHandoffUnsupported
	}
	if rec.IsTerminated {
		return domain.SessionInterfaceTransition{}, ErrTerminated
	}
	if err := m.refuseMoved(ctx, id); err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	source := domain.NormalizeSessionMode(rec.Mode)
	if target == source {
		return domain.SessionInterfaceTransition{}, errors.Errorf("%w: session %s is already in %s mode",
			ErrInterfaceAlreadySelected, id, source)
	}
	if interfaceWorkspaceUnavailable(rec) {
		return domain.SessionInterfaceTransition{}, errors.Errorf("%w: session %s", ErrInterfaceWorkspaceUnavailable, id)
	}
	// An import is copied into AO and checked for an outside owner on its first
	// open. A switch would launch without either step.
	if rec.NeedsImportResume() {
		return domain.SessionInterfaceTransition{}, errors.Errorf("%w: imported session %s has not been opened yet", ErrInterfaceWorkspaceUnavailable, id)
	}
	nativeID, err := m.handoffNativeConversationID(ctx, rec)
	// A hermes Chat session whose adapter never declared the compatible
	// identity pair is admitted degraded instead of refused: Chat→TUI only
	// needs to find the native terminal, which the adapter's own recorded
	// conversation evidence already names. A hermes Terminal session is
	// likewise admitted degraded toward Chat: the target starts a fresh Chat
	// conversation instead of resuming one.
	degradedChatToTUI := err != nil && errors.Is(err, ErrInterfaceHandoffUnsupported) &&
		target == domain.SessionModeTUI && m.hermesChatToTUIDegraded(rec)
	degradedTUItoChat := err != nil && errors.Is(err, ErrInterfaceHandoffUnsupported) &&
		target == domain.SessionModeChat && m.hermesIdentityDegraded(rec, source)
	if err != nil && !degradedChatToTUI && !degradedTUItoChat {
		return domain.SessionInterfaceTransition{}, err
	}
	// An identity-reset handoff is admitted with no native conversation: the
	// target starts a fresh Chat conversation instead of resuming one. A
	// degraded hermes Chat→TUI switch instead restores the native terminal
	// when it can still be resolved, and starts a fresh TUI otherwise.
	var degradedKind string
	if degradedChatToTUI {
		if resolved, found := m.hermesNativeTerminalResumeID(ctx, rec); found {
			nativeID = resolved
		}
		degradedKind = domain.SessionInterfaceTransitionDegradedIdentityReset
	} else if degradedTUItoChat || (err == nil && nativeID == "" && m.hermesIdentityDegraded(rec, source)) {
		degradedKind = domain.SessionInterfaceTransitionDegradedIdentityReset
	}
	expectedPredecessorID := ""
	if historyPolicy == domain.SessionInterfaceTransitionHistoryProvider {
		latest, found, latestErr := store.GetLatestSessionInterfaceTransition(ctx, id)
		if latestErr != nil {
			return domain.SessionInterfaceTransition{}, latestErr
		}
		if source != domain.SessionModeTUI || target != domain.SessionModeChat ||
			!providerHistoryRecoveryAuthorized(id, nativeID, latest, found) {
			return domain.SessionInterfaceTransition{}, ErrInterfaceProviderHistoryRecoveryUnavailable
		}
		expectedPredecessorID = latest.ID
	}
	now := m.clock()
	pending := domain.SessionInterfaceTransition{
		ID: m.newLaunchID(), SessionID: id, SourceMode: source, TargetMode: target,
		Policy: policy, HistoryPolicy: historyPolicy, Phase: domain.SessionInterfaceTransitionRequested,
		NativeConversationID: nativeID, DegradedKind: degradedKind, CreatedAt: now, UpdatedAt: now,
	}
	var transition domain.SessionInterfaceTransition
	var created bool
	if expectedPredecessorID != "" {
		var predecessorMatched bool
		transition, created, predecessorMatched, err = store.CreateSessionInterfaceTransitionAfter(
			ctx, pending, expectedPredecessorID,
		)
		if err == nil && !predecessorMatched {
			return domain.SessionInterfaceTransition{}, ErrInterfaceProviderHistoryRecoveryUnavailable
		}
	} else {
		transition, created, err = store.CreateSessionInterfaceTransition(ctx, pending)
	}
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if !created {
		return transition, ErrInterfaceTransitionInProgress
	}
	if note != "" {
		if err := store.EnqueueSessionInterfaceTransitionMessage(ctx, transition.ID,
			domain.OrchestratorMoveNoteMessageID(noteKind, transition.ID), note, now, ports.MessageDeliveryOptions{}); err != nil {
			_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionFailed, "TRANSITION_STATE_FAILED", err.Error())
			return domain.SessionInterfaceTransition{}, err
		}
	}
	if err := m.launchInterfaceTransition(ctx, transition, note != ""); err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	return transition, nil
}

// launchInterfaceTransition fences a Chat source and starts the handoff worker
// for a freshly claimed transition.
func (m *Manager) launchInterfaceTransition(ctx context.Context, transition domain.SessionInterfaceTransition, carriesWork bool) error {
	if transition.SourceMode == domain.SessionModeChat {
		handoff, ok := m.chat.(chatHandoffLauncher)
		if !ok {
			err := ErrInterfaceHandoffUnsupported
			_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionFailed,
				"SOURCE_FENCE_FAILED", err.Error())
			return err
		}
		// This is the acceptance boundary visible to the caller. The transition
		// must not return while a Chat completion can still promote queued work;
		// target preflight and provider cancellation happen asynchronously later.
		err := m.waitForResumeToEnd(ctx, transition.SessionID)
		if err == nil {
			if store, ok := m.store.(interfaceTransitionStore); ok {
				if current, found, getErr := store.GetActiveSessionInterfaceTransition(ctx, transition.SessionID); getErr == nil && (!found || current.ID != transition.ID) {
					return nil
				}
			}
			err = handoff.ArmChatHandoff(ctx, transition.SessionID, transition.Policy)
		}
		if resumer, ok := m.chat.(accountMoveResumer); err == nil && ok && transition.ResumeTurnID != "" {
			// Another resume may have run the request before the source was armed. None can from here.
			pending, readErr := resumer.ResumePending(ctx, transition.SessionID, transition.ResumeTurnID)
			if err = readErr; err == nil && !pending {
				err = ErrResumeTurnChanged
			}
			if err != nil {
				m.abortSourceHandoff(transition)
			}
		}
		if err != nil {
			finishErr := m.finishInterfaceTransition(transition.ID,
				domain.SessionInterfaceTransitionFailed, "SOURCE_FENCE_FAILED", err.Error())
			if finishErr != nil {
				return errors.Join(err, errors.Errorf("record source fence failure: %w", finishErr))
			}
			return err
		}
	}

	runCtx, cancelRun, releaseShutdown := m.newTransitionRunContext()
	run := &interfaceTransitionRun{
		cancel:      func() { cancelRun(context.Canceled) },
		release:     releaseShutdown,
		done:        make(chan struct{}),
		carriesWork: carriesWork,
	}
	m.transitionMu.Lock()
	m.transitions[transition.SessionID] = run
	m.transitionMu.Unlock()
	go m.runInterfaceTransition(runCtx, transition, run)
	return nil
}

func providerHistoryRecoveryAuthorized(
	sessionID domain.SessionID,
	nativeConversationID string,
	latest domain.SessionInterfaceTransition,
	found bool,
) bool {
	nativeConversationID = strings.TrimSpace(nativeConversationID)
	if !found || latest.SessionID != sessionID ||
		latest.SourceMode != domain.SessionModeTUI || latest.TargetMode != domain.SessionModeChat ||
		nativeConversationID == "" ||
		strings.TrimSpace(latest.NativeConversationID) != nativeConversationID {
		return false
	}
	if latest.Phase == domain.SessionInterfaceTransitionFailed &&
		latest.ErrorCode == "TARGET_HISTORY_UNTRUSTED_TEXT_MISMATCH" {
		return true
	}
	// Boot recovery deliberately restores the source controller instead of
	// continuing target startup. Retain only the explicit provider-history
	// consent carried by that exact interrupted saga so the user can retry it;
	// a strict or unrelated DAEMON_RESTARTED row must never manufacture consent.
	return latest.Phase == domain.SessionInterfaceTransitionRecovery &&
		latest.ErrorCode == "DAEMON_RESTARTED" &&
		latest.HistoryPolicy == domain.SessionInterfaceTransitionHistoryProvider
}

// CancelInterfaceTransition cancels only while the source controller is still
// intact. Once source_stopping begins, finishing or rolling back is safer than
// reopening a controller whose process state is ambiguous.
func (m *Manager) CancelInterfaceTransition(ctx context.Context, id domain.SessionID) error {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return ErrInterfaceHandoffUnsupported
	}
	writeCtx, release := m.cancelOnShutdown(ctx)
	defer release()
	var transitionID string
	var moved bool
	for attempt := 0; attempt < 4; attempt++ {
		var transition domain.SessionInterfaceTransition
		var found bool
		var err error
		if attempt == 0 {
			transition, found, err = store.GetActiveSessionInterfaceTransition(writeCtx, id)
			if err != nil {
				return err
			}
			if !found {
				return ErrInterfaceTransitionNotFound
			}
			transitionID = transition.ID
		} else {
			transition, found, err = store.GetSessionInterfaceTransition(writeCtx, transitionID)
			if err != nil {
				return err
			}
			if !found {
				return ErrInterfaceTransitionNotFound
			}
		}
		switch transition.Phase {
		case domain.SessionInterfaceTransitionRequested,
			domain.SessionInterfaceTransitionPreflighting,
			domain.SessionInterfaceTransitionDraining:
		default:
			return ErrInterfaceTransitionNotCancellable
		}
		// Cancellation must win durably before it signals the in-memory worker. If
		// the worker crossed into source_stopping after our read, this CAS loses and
		// we refuse the cancellation instead of acknowledging it while proceeding to
		// tear down the source controller.
		moved, err = store.AdvanceSessionInterfaceTransition(
			writeCtx,
			transition.ID,
			transition.Phase,
			domain.SessionInterfaceTransitionCancelled,
			transition.NativeConversationID,
			"TRANSITION_CANCELLED",
			transitionDetail(transition, "TRANSITION_CANCELLED", "The interface switch was cancelled."),
			m.clock(),
		)
		if err != nil {
			return err
		}
		if moved {
			break
		}
	}
	if !moved {
		return ErrInterfaceTransitionNotCancellable
	}
	m.transitionMu.Lock()
	run := m.transitions[id]
	m.transitionMu.Unlock()
	if run != nil {
		run.cancel()
	}
	m.wakeTransitionMessageDispatcher()
	return nil
}

// AcknowledgeInterfaceTransitionNotice records that a failed/recovered handoff
// notice has been seen without deleting the transition's audit history. Both
// ids are checked so a stale client cannot accidentally dismiss a newer row or
// a transition owned by another session.
func (m *Manager) AcknowledgeInterfaceTransitionNotice(
	ctx context.Context,
	id domain.SessionID,
	transitionID string,
) (domain.SessionInterfaceTransition, error) {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return domain.SessionInterfaceTransition{}, ErrInterfaceHandoffUnsupported
	}
	transition, found, err := store.GetSessionInterfaceTransition(ctx, transitionID)
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if !found || transition.SessionID != id {
		return domain.SessionInterfaceTransition{}, ErrInterfaceTransitionNotFound
	}
	if transition.Phase != domain.SessionInterfaceTransitionFailed &&
		transition.Phase != domain.SessionInterfaceTransitionRecovery {
		return domain.SessionInterfaceTransition{}, ErrInterfaceTransitionNoticeNotAcknowledgeable
	}
	acknowledged, changed, err := store.AcknowledgeSessionInterfaceTransitionNotice(
		ctx, id, transitionID, m.clock(),
	)
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if !changed {
		return domain.SessionInterfaceTransition{}, ErrInterfaceTransitionNoticeNotAcknowledgeable
	}
	return acknowledged, nil
}

func (m *Manager) runInterfaceTransition(
	ctx context.Context,
	transition domain.SessionInterfaceTransition,
	run *interfaceTransitionRun,
) {
	defer m.settleTransitionMessages(transition)
	defer close(run.done)
	defer func() {
		if run.release != nil {
			run.release()
		}
		if run.cancel != nil {
			run.cancel()
		}
		m.transitionMu.Lock()
		if current := m.transitions[transition.SessionID]; current == run {
			delete(m.transitions, transition.SessionID)
		}
		m.transitionMu.Unlock()
	}()

	// Chat was armed synchronously before StartInterfaceTransition returned. TUI
	// installs its raw-input gate below because that gate is tied to this worker's
	// lifetime. Any failure before Chat stops must therefore reopen Chat intake.
	sourcePrepared := transition.SourceMode == domain.SessionModeChat
	sourceStopped := false
	modeChanged := false
	// accountStarting marks an account move whose target may have started under
	// the new account; rollback must stop it before restoring the source.
	accountStarting := false
	var sourceRuntimeHandle ports.RuntimeHandle
	fail := func(code string, cause error) {
		if m.transitionBackgroundContext().Err() != nil {
			return
		}
		if sourcePrepared && !sourceStopped {
			m.abortSourceHandoff(transition)
		}
		if errors.Is(cause, context.Canceled) && !sourceStopped {
			_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionCancelled,
				"TRANSITION_CANCELLED", transitionDetail(transition, "TRANSITION_CANCELLED", "The interface switch was cancelled."))
			return
		}
		captureBackgroundFault(context.WithoutCancel(ctx), cause, "interface_transition", "")
		if sourceStopped {
			m.rollbackInterfaceTransition(transition, sourceRuntimeHandle, modeChanged, accountStarting, code, cause)
			return
		}
		_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionFailed, code,
			transitionDetail(transition, code, cause.Error()))
	}

	if err := m.moveInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionPreflighting, "", ""); err != nil {
		fail("TRANSITION_STATE_FAILED", err)
		return
	}
	rec, ok, err := m.store.GetSession(ctx, transition.SessionID)
	if err != nil || !ok {
		if err == nil {
			err = ErrNotFound
		}
		fail("SESSION_NOT_FOUND", err)
		return
	}
	if rec.IsTerminated || domain.NormalizeSessionMode(rec.Mode) != transition.SourceMode {
		fail("SESSION_CHANGED", errors.Errorf("session changed before the interface switch could start"))
		return
	}
	sourceRuntimeHandle = runtimeHandle(rec.Metadata)
	// Claim the raw terminal input path before target preflight or the first idle
	// observation. Without this gate a mux client can submit work after the TUI is
	// observed idle but before Destroy, and that accepted work is then killed by
	// the handoff. Chat intake has its equivalent gate in BeginHandoff below.
	lastTerminalInputAt, releaseTerminalInput := m.beginTerminalInputDrain(rec)
	if releaseTerminalInput != nil {
		defer releaseTerminalInput()
	}
	preflight := m.preflightInterfaceTarget
	if transition.AccountMove() {
		preflight = m.preflightAccountTarget
	}
	if err := preflight(ctx, rec, transition); err != nil {
		fail(interfaceTransitionErrorCode(err), err)
		return
	}
	if err := m.moveInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionDraining, "", ""); err != nil {
		fail("TRANSITION_STATE_FAILED", err)
		return
	}
	var queued []ports.QueuedTerminalMessage
	if err := func() (err error) {
		if run.carriesWork {
			queued, err = m.stopTerminalWork(ctx, rec, lastTerminalInputAt)
			return err
		}
		return m.prepareSourceHandoff(ctx, rec, transition.Policy, lastTerminalInputAt)
	}(); err != nil {
		code := "SOURCE_QUIESCE_FAILED"
		switch {
		case errors.Is(err, errDrainQuiescenceUnverified):
			code = "DRAIN_QUIESCENCE_UNVERIFIED"
		case errors.Is(err, errDrainDecisionPending):
			code = "DRAIN_DECISION_PENDING"
		}
		fail(code, err)
		return
	}
	sourcePrepared = true
	// Re-resolve every TUI conversation after input is frozen and drain is
	// complete. A promptless TUI may create its first conversation, and an
	// existing provider may change identity (for example after /clear) between
	// admission and the gate. The target must receive the current identity, never
	// the stale admission snapshot. A promptless Chat source must likewise prove
	// it is still untouched after fencing, or transfer its newly created native ID.
	// A degraded hermes Chat→TUI switch is excluded: the admission decision
	// (native terminal found, or fresh TUI) stands, and the strict identity gate
	// would only re-refuse the switch it already admitted.
	// A degraded identity-reset handoff is excluded from the strict identity
	// gate in BOTH directions: admission already decided the target starts
	// fresh (fresh Chat for TUI→Chat; native terminal or fresh TUI for
	// Chat→TUI), and the gate would only re-refuse the switch it admitted.
	degradedIdentityReset := transition.DegradedKind == domain.SessionInterfaceTransitionDegradedIdentityReset
	if !degradedIdentityReset {
		current, found, refreshErr := m.store.GetSession(ctx, rec.ID)
		if refreshErr != nil || !found {
			if refreshErr == nil {
				refreshErr = ErrNotFound
			}
			fail("SESSION_NOT_FOUND", refreshErr)
			return
		}
		if current.Metadata.RuntimeLaunchID != rec.Metadata.RuntimeLaunchID ||
			current.Metadata.ControllerGeneration != rec.Metadata.ControllerGeneration ||
			domain.NormalizeSessionMode(current.Mode) != transition.SourceMode {
			fail("SESSION_CHANGED", errors.Errorf("session changed while the interface switch was draining"))
			return
		}
		resolvedID, handoff, refreshErr := m.nativeConversationID(ctx, current)
		if refreshErr == nil {
			resolvedID, refreshErr = m.persistedNativeConversationID(ctx, current, resolvedID, handoff)
		}
		if refreshErr != nil {
			fail(interfaceTransitionErrorCode(refreshErr), refreshErr)
			return
		}
		if transition.HistoryPolicy == domain.SessionInterfaceTransitionHistoryProvider &&
			resolvedID != transition.NativeConversationID {
			recoveryErr := errors.Errorf("%w: native conversation changed after recovery admission",
				ErrInterfaceProviderHistoryRecoveryUnavailable)
			fail(interfaceTransitionErrorCode(recoveryErr), recoveryErr)
			return
		}
		rec = current
		transition.NativeConversationID = resolvedID
	}
	if err := m.moveInterfaceTransitionWithNativeID(
		transition.ID,
		domain.SessionInterfaceTransitionSourceStopping,
		transition.NativeConversationID,
		"",
		"",
	); err != nil {
		fail("TRANSITION_STATE_FAILED", err)
		return
	}
	// Cancellation is deliberately no longer inherited after source_stopping was
	// committed. At this boundary the old process may already have received its
	// stop signal; abandoning the operation could leave its liveness ambiguous.
	// Retry the idempotent stop under fresh bounded contexts. If it still cannot
	// be proven stopped, do not launch either controller: recovery is safer than
	// two writers racing on one native conversation.
	m.saveTerminalHistory(rec)
	if err := m.stopSourceControllerConclusive(rec); err != nil {
		detail := "Orchestrator could not prove that the old controller stopped. Restart Orchestrator to reconcile this session before sending more work: " + err.Error()
		_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionRecovery,
			"SOURCE_STOP_UNCERTAIN", detail)
		return
	}
	sourceStopped = true
	if err := m.carryQueuedMessages(transition, queued); err != nil {
		fail("TRANSITION_STATE_FAILED", err)
		return
	}
	if err := m.moveInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionSourceStopped, "", ""); err != nil {
		fail("TRANSITION_STATE_FAILED", err)
		return
	}
	if bridge, ok := m.agents.Agent(rec.Harness); ok && transition.NativeConversationID != "" && !transition.AccountMove() {
		if storageBridge, supported := bridge.(ports.AgentInterfaceHandoffStorageBridge); supported {
			env, envErr := m.SessionRuntimeEnv(ctx, rec)
			if envErr != nil {
				fail("HANDOFF_STORAGE_BRIDGE_FAILED", envErr)
				return
			}
			m.augmentAgentRuntimeEnv(bridge, env)
			m.applyImportedConfigEnv(ctx, rec, env)
			if bridgeErr := storageBridge.PrepareInterfaceHandoffStorage(ctx, ports.SessionRef{
				ID: string(rec.ID), WorkspacePath: rec.Metadata.WorkspacePath,
				Metadata: map[string]string{
					ports.MetadataKeyAgentSessionID: transition.NativeConversationID,
					"providerConversationId":        rec.Metadata.ProviderConversationID,
					"latestUserPrompt":              rec.Metadata.LatestUserPrompt,
					"latestAssistantUpdate":         rec.Metadata.LatestAssistantUpdate,
					"model":                         rec.Metadata.Model,
					"effort":                        rec.Metadata.Effort,
				},
			}, transition.SourceMode, transition.TargetMode, transition.NativeConversationID, env); bridgeErr != nil {
				fail("HANDOFF_STORAGE_BRIDGE_FAILED", bridgeErr)
				return
			}
		}
	}
	if transition.AccountMove() {
		// The target starts under the new account before the session's binding
		// changes. The binding is the commit point below, so a failure or a
		// daemon exit before it leaves the session on its old account.
		m.setAccountOverride(rec.ID, transition.TargetAccountID)
		defer m.clearAccountOverride(rec.ID)
		accountStarting = true
	} else {
		if m.lcm == nil {
			fail("LIFECYCLE_UNAVAILABLE", errors.Errorf("lifecycle manager is unavailable"))
			return
		}
		// A degraded identity-reset handoff may leave the source Chat archived
		// with its messages; the strict path must still prove the root untouched.
		commitEpoch := m.lcm.CommitControllerEpoch
		if transition.DegradedKind != "" {
			commitEpoch = m.lcm.CommitControllerEpochArchivedChat
		}
		changed, err := commitEpoch(ctx, rec.ID, transition.SourceMode,
			transition.TargetMode, transition.NativeConversationID, transition.NativeConversationID == "")
		if err != nil || !changed {
			if err == nil {
				err = errors.Errorf("session mode compare-and-swap failed")
			}
			fail("SESSION_CHANGED", err)
			return
		}
		modeChanged = true
	}
	if err := m.moveInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionTargetStarting, "", ""); err != nil {
		fail("TRANSITION_STATE_FAILED", err)
		return
	}
	// Native-history replay is the TUI -> Chat barrier; an account move resumes
	// the same controller kind, so ordinary context resume applies.
	replayHistory := !transition.AccountMove()
	// As in rollback: without an epoch commit (an account move) a Chat still owns
	// its provider id durably, so it resumes, replacing a never-messaged provider
	// in place. A fresh start would present an owner the database does not hold.
	fresh := transition.NativeConversationID == "" &&
		(modeChanged || transition.SourceMode != domain.SessionModeChat ||
			!m.chatHoldsProviderConversation(ctx, rec.ID))
	err = m.startTransitionTarget(ctx, rec.ID, fresh, replayHistory, transition.HistoryPolicy)
	if errors.Is(err, ports.ErrChatHistoryUnsettled) &&
		!errors.Is(err, ports.ErrChatRecoveryInconclusive) &&
		!errors.Is(err, ports.ErrChatHistoryLoadFailed) &&
		len(ports.ChatHistoryMismatchDimensions(err)) == 0 && transition.TargetMode == domain.SessionModeChat {
		// An ACP history reader may expose an immutable snapshot for one provider
		// session. Its unsettled result is authoritative for that controller, but
		// not a permanent verdict on the native conversation: closing it and
		// starting the target once more obtains a fresh provider observation. Keep
		// the retry inside this durable transition, after the source was stopped,
		// so the source is not relaunched and two target controllers never overlap.
		// A provider that rejected the load outright is not retried: a second
		// target would spend another full settle budget on the same refusal.
		if stopErr := m.stopTransitionTargetConclusive(ctx, transition); stopErr != nil {
			_ = m.retainUnconfirmedTransitionTarget(m.transitionBackgroundContext(), transition, errors.Join(err, stopErr))
			return
		}
		err = m.startTransitionTarget(ctx, rec.ID, fresh, replayHistory, transition.HistoryPolicy)
	}
	if err != nil {
		code := "TARGET_RESUME_FAILED"
		switch {
		case errors.Is(err, ports.ErrChatHistoryLoadFailed):
			code = "TARGET_HISTORY_LOAD_FAILED"
		case errors.Is(err, ports.ErrChatHistoryUnavailable):
			code = "TARGET_HISTORY_UNAVAILABLE"
		case ports.ChatHistoryMismatchOnlyUntrustedText(err):
			code = "TARGET_HISTORY_UNTRUSTED_TEXT_MISMATCH"
		case errors.Is(err, ports.ErrChatHistoryUnsettled):
			code = "TARGET_HISTORY_UNSETTLED"
		}
		fail(code, err)
		return
	}
	if transition.AccountMove() {
		// Commit: the new agent is live, so the session now belongs to the account.
		if err := m.agentAccounts.CommitSession(ctx, rec.ID, rec.Harness, transition.TargetAccountID); err != nil {
			fail("ACCOUNT_BIND_FAILED", err)
			return
		}
		m.clearAccountOverride(rec.ID)
		accountStarting = false
		m.markAccountSwitch(ctx, rec, transition)
	}
	if transition.SourceMode == domain.SessionModeTUI && transition.TargetMode == domain.SessionModeChat &&
		transition.NativeConversationID != "" {
		// Chat resumed this provider thread and imported its history into the
		// conversation tables, so the terminal copy of those turns would now be a
		// duplicate. Turns of other threads were not imported and stay.
		if cleaner, ok := m.store.(interface {
			DeleteTerminalTurnsForThread(context.Context, domain.SessionID, domain.AgentHarness, string) error
		}); ok {
			if err := cleaner.DeleteTerminalTurnsForThread(ctx, rec.ID, rec.Harness, transition.NativeConversationID); err != nil {
				m.logger.Warn("delete imported terminal turns", "sessionID", rec.ID, "error", err)
			}
		}
	}
	if err := m.moveInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionActivating, "", ""); err != nil {
		if m.transitionBackgroundContext().Err() != nil {
			return
		}
		// The target is live. Do not tear it down merely because diagnostics failed
		// to advance; mark recovery so a user is never left with no controller.
		captureBackgroundFault(context.WithoutCancel(ctx), err, "interface_transition", "state_record")
		_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionRecovery,
			"TRANSITION_STATE_FAILED", err.Error())
		return
	}
	if m.movedToChat != nil && transition.SourceMode == domain.SessionModeTUI && transition.TargetMode == domain.SessionModeChat {
		m.movedToChat(ctx, transition.SessionID, run.carriesWork)
	}
	if err := m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionCompleted, "", ""); err != nil {
		if m.transitionBackgroundContext().Err() != nil {
			return
		}
		m.logger.Error("interface transition completed but durable completion failed",
			"sessionID", rec.ID, "transitionID", transition.ID, "error", err)
		captureBackgroundFault(context.WithoutCancel(ctx), err, "interface_transition", "durable_completion")
		return
	}
	if transition.ResumeTurnID == "" {
		m.deliverQueuedAfterAccountMove(transition)
	}
}

// hermesNativeConversationID reads the native state.db session id the
// conversation is recorded under. On this branch a chat conversation's native
// identity is the ACP session id hermes persists into its shared state.db,
// recorded as ProviderConversationID; interface handoffs additionally bind
// AgentSessionID, so it stays the fallback.
func hermesNativeConversationID(rec domain.SessionRecord) string {
	if id := rec.Metadata.ProviderConversationID; id != "" {
		return id
	}
	return rec.Metadata.AgentSessionID
}

// handoffNativeConversationID is the readiness check shared by status and
// start. A reserved native id alone is not enough for a handoff: Claude Code
// only writes its transcript after the first prompt, so the id must also have
// durable provider history behind it (or positive fresh-start proof).
func (m *Manager) handoffNativeConversationID(
	ctx context.Context,
	rec domain.SessionRecord,
) (string, error) {
	id, handoff, err := m.nativeConversationID(ctx, rec)
	if err != nil {
		return "", err
	}
	return m.persistedNativeConversationID(ctx, rec, id, handoff)
}

// hermesIdentityDegraded reports a hermes Terminal session whose installed
// adapter never declared the compatible TUI+Chat identity pair. Upstream hermes
// main has no identity chain, so the strict handoff gate would refuse every
// switch regardless of session state. Such a switch degrades to a fresh Chat
// start instead of failing: the Chat target opens a new conversation and the
// native history stays in Terminal. Handoffs whose adapter CAN prove identity
// keep the strict path, and Chat→TUI switches are untouched.
func (m *Manager) hermesIdentityDegraded(rec domain.SessionRecord, mode domain.SessionMode) bool {
	if rec.Harness != domain.HarnessHermes || mode != domain.SessionModeTUI {
		return false
	}
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return false
	}
	_, declared := agent.(ports.AgentInterfaceHandoff)
	return !declared
}

// degradedHandoffMarkerText is the boundary notice shown in the Chat timeline
// after a degraded identity-reset handoff completes, so the timeline states
// honestly that native history did not transfer. It is a system row, never a
// prompt (see deliverTransitionMessages).
const degradedHandoffMarkerText = "Chat started fresh — the terminal's native history stays in Terminal."

const (
	// degradedTerminalResumeMarkerText marks, in the Chat timeline left behind,
	// a degraded hermes Chat→TUI switch that resumed the terminal through its
	// recorded native conversation.
	degradedTerminalResumeMarkerText = "Resumed your Terminal session."
	// degradedTerminalFreshMarkerText marks one that could resolve no native
	// terminal and started a fresh TUI instead.
	degradedTerminalFreshMarkerText = "Terminal started fresh — the Chat conversation stays archived in Chat."
)

// degradedHandoffMarkerTextFor words the boundary notice for the direction the
// degraded handoff actually took, so each timeline states honestly what
// transferred and what stayed behind.
func degradedHandoffMarkerTextFor(transition domain.SessionInterfaceTransition) string {
	if transition.SourceMode == domain.SessionModeChat && transition.TargetMode == domain.SessionModeTUI {
		if transition.NativeConversationID != "" {
			return degradedTerminalResumeMarkerText
		}
		return degradedTerminalFreshMarkerText
	}
	return degradedHandoffMarkerText
}

// hermesChatToTUIDegraded reports a hermes Chat session whose installed adapter
// never declared the compatible TUI+Chat identity pair. The strict Chat→TUI
// gate would refuse every such switch regardless of whether the native terminal
// still exists, so the switch degrades instead: resume the native terminal when
// the adapter can still resolve it, else start a fresh TUI. Handoffs whose
// adapter CAN prove identity keep the strict path.
func (m *Manager) hermesChatToTUIDegraded(rec domain.SessionRecord) bool {
	if rec.Harness != domain.HarnessHermes || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return false
	}
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return false
	}
	_, declared := agent.(ports.AgentInterfaceHandoff)
	return !declared
}

// hermesNativeTerminalResume is the hermes adapter capability a degraded
// Chat→TUI switch needs: materialize the terminal's resume identity for the
// recorded native conversation. found=false reports that no matching native
// conversation exists, so the caller starts a fresh TUI instead.
type hermesNativeTerminalResume interface {
	PrepareNativeTerminalResume(ctx context.Context, dataDir, sessionID, nativeConversationID, workspacePath string) (found bool, err error)
}

// hermesNativeTerminalResumeID resolves the recorded native conversation for a
// degraded hermes Chat→TUI switch. A resolution failure is not fatal: the fresh
// TUI fallback is always safe, and the transition's degraded marker records the
// identity reset either way.
func (m *Manager) hermesNativeTerminalResumeID(ctx context.Context, rec domain.SessionRecord) (string, bool) {
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return "", false
	}
	resolver, ok := agent.(hermesNativeTerminalResume)
	if !ok {
		return "", false
	}
	nativeID := hermesNativeConversationID(rec)
	if nativeID == "" {
		return "", false
	}
	found, err := resolver.PrepareNativeTerminalResume(ctx, m.dataDir, string(rec.ID), nativeID, rec.Metadata.WorkspacePath)
	if err != nil {
		m.logger.Warn("interface transition: hermes native terminal lookup failed; degrading to a fresh TUI",
			"sessionID", rec.ID, "error", err)
		return "", false
	}
	if !found {
		return "", false
	}
	return nativeID, true
}

// nativeConversationID resolves the adapter's native conversation id for the
// session's current interface. A missing id requires positive untouched-terminal
// or durable empty-Chat proof. Chat may also reserve a ProviderConversationID
// before persisting history; persistedNativeConversationID checks whether that
// id can resume or qualifies for a fresh launch. Conversation activity without
// a resumable identity must fail closed instead of discarding existing work.
func (m *Manager) nativeConversationID(
	ctx context.Context,
	rec domain.SessionRecord,
) (string, ports.AgentInterfaceHandoff, error) {
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return "", nil, errors.Errorf("%w: no adapter for %s", ErrInterfaceHandoffUnsupported, rec.Harness)
	}
	handoff, ok := agent.(ports.AgentInterfaceHandoff)
	if !ok {
		return "", nil, errors.Errorf("%w: %s has not declared compatible TUI and Chat identities",
			ErrInterfaceHandoffUnsupported, rec.Harness)
	}
	mode := domain.NormalizeSessionMode(rec.Mode)
	ref := ports.SessionRef{
		ID: string(rec.ID), WorkspacePath: rec.Metadata.WorkspacePath,
		Metadata: map[string]string{
			ports.MetadataKeyAgentSessionID: rec.Metadata.AgentSessionID,
			"dataDir":                       m.dataDir,
		},
	}
	id, ok, err := handoff.NativeConversationID(ctx, ref, mode, rec.Metadata.ProviderConversationID)
	if err != nil {
		return "", handoff, err
	}
	id = strings.TrimSpace(id)
	if !ok || id == "" {
		if m.nativeConversationNotStarted(ctx, rec, agent) {
			return "", handoff, nil
		}
		return "", handoff, errors.Errorf("%w for %s", ErrNativeConversationMissing, rec.Harness)
	}
	// AgentSessionID is also the resume hint used to launch a TUI, so it can
	// legitimately outlive the runtime generation that originally reported it.
	// That makes it insufficient as handoff proof by itself: a failed resume may
	// leave a fresh visible TUI beside the old durable id. Only a native-id hook
	// accepted under this exact launch generation proves the two still match.
	if mode == domain.SessionModeTUI {
		launchID := strings.TrimSpace(rec.Metadata.RuntimeLaunchID)
		identityLaunchID := strings.TrimSpace(rec.Metadata.AgentSessionIDLaunchID)
		if launchID == "" || identityLaunchID != launchID {
			return "", handoff, errors.Errorf("%w for %s", ErrNativeConversationUnverified, rec.Harness)
		}
	}
	return id, handoff, nil
}

// nativeConversationNotStarted is the only evidence that may turn a missing
// provider history into an intentional fresh handoff. A missing file or a
// reserved native id is not enough: both are also observable when persistence
// is lagging or broken after real work. Chat requires durable emptiness — an
// empty root conversation, or no conversation at all; TUI requires an
// untouched initial composer. AO must have no hook-derived conversation facts
// that contradict either proof.
func (m *Manager) nativeConversationNotStarted(
	ctx context.Context,
	rec domain.SessionRecord,
	agent ports.Agent,
) bool {
	// A hook can identify a real turn without carrying its text. Neither a
	// missing transcript nor an apparently untouched composer can override that
	// durable evidence and authorize discarding the conversation.
	if rec.Metadata.LatestUserPrompt != "" || rec.Metadata.LatestAssistantUpdate != "" ||
		!rec.Metadata.LatestUserPromptAt.IsZero() || rec.Metadata.ConversationCheckpointUnsettled {
		return false
	}
	switch rec.Metadata.ConversationCheckpointState {
	case "", domain.ConversationCheckpointLegacy, domain.ConversationCheckpointEmpty:
		// Blank legacy rows and an explicit empty checkpoint can accompany the
		// independent untouched-terminal / empty-Chat proof below.
	default:
		return false
	}
	if rec.Metadata.ConversationCheckpointGeneration != "" || rec.Metadata.ConversationCheckpointNativeID != "" {
		return false
	}
	if path := rec.Metadata.NativeTranscriptPath; path != "" {
		// SessionStart may announce a filename before creating the transcript;
		// that hint can survive a fresh switch back to Chat. Only a definitely
		// absent absolute path can accompany the mode-specific freshness proof.
		// Existing entries (including symlinks) and lookup errors block it.
		if !filepath.IsAbs(path) {
			return false
		}
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			return false
		}
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		if rec.Metadata.Prompt != "" {
			return false
		}
		store, ok := m.store.(chatHandoffHistoryStore)
		if !ok {
			return false
		}
		// The sequence is monotonic even when turns are rolled back or hidden.
		// Zero proves no message or activity was ever accepted; an empty visible
		// timeline would not. Startup settings do not consume this sequence.
		conversation, err := store.ConversationForSession(ctx, rec.ID)
		switch {
		case errors.Is(err, domain.ErrNoConversation):
			// The Chat lifecycle never began: no conversation row means no
			// branches, turns, or provider history could exist for this
			// session. A switch into Chat materializes that row only once the
			// controller starts, so its absence is fresh, not broken. Any other
			// read failure stays fail-closed below.
			return true
		case err != nil || conversation.SessionID != rec.ID || conversation.LatestSequence != 0:
			return false
		}
		branch, err := store.ConversationBranch(ctx, conversation.ID, conversation.ActiveBranchID)
		// A project root's session_id records the orchestrator that created it;
		// after a rebind the owner is the conversation's current session.
		if err != nil || branch.ParentBranchID != "" ||
			(branch.SessionID != rec.ID && conversation.Scope != domain.ConversationScopeProject) ||
			branch.ProviderConversationID != rec.Metadata.ProviderConversationID {
			return false
		}
		// A provider can announce a turn before its first message/activity takes
		// a sequence. Include those turns, even if they were later hidden.
		hasTurns, err := store.HasConversationTurns(ctx, conversation.ID)
		return err == nil && !hasTurns
	}
	if _, ok := agent.(ports.AgentInterfaceHandoffHistoryProbe); !ok {
		return false
	}
	return m.terminalProvesNativeConversationNotStarted(ctx, rec, agent)
}

func (m *Manager) terminalProvesNativeConversationNotStarted(
	ctx context.Context,
	rec domain.SessionRecord,
	agent ports.Agent,
) bool {
	inspector, ok := agent.(ports.TerminalSurfaceInspector)
	if !ok {
		return false
	}
	styled, ok := m.runtime.(ports.StyledTerminalOutputReader)
	if !ok || strings.TrimSpace(rec.Metadata.RuntimeHandleID) == "" {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, interfaceInterruptSettle)
	defer cancel()
	output, err := styled.GetStyledOutput(
		probeCtx,
		ports.RuntimeHandle{ID: rec.Metadata.RuntimeHandleID},
		interfaceTransitionOutputLines,
	)
	if err != nil {
		return false
	}
	return inspector.InspectTerminalSurface(output).NativeConversationNotStarted
}

// persistedNativeConversationID verifies that a reserved native id has durable
// provider history behind it. A failed lookup is not proof of freshness: only
// positive untouched-terminal or durable empty-Chat proof may start fresh.
func (m *Manager) persistedNativeConversationID(
	ctx context.Context,
	rec domain.SessionRecord,
	id string,
	handoff ports.AgentInterfaceHandoff,
) (string, error) {
	if strings.TrimSpace(id) == "" {
		return "", nil
	}
	probe, ok := handoff.(ports.AgentInterfaceHandoffHistoryProbe)
	if !ok {
		return id, nil
	}
	env, err := m.SessionRuntimeEnv(ctx, rec)
	if err != nil {
		return "", err
	}
	m.applyImportedConfigEnv(ctx, rec, env)
	exists, err := probe.NativeConversationExists(ctx, ports.SessionRef{
		ID:            string(rec.ID),
		WorkspacePath: rec.Metadata.WorkspacePath,
		Metadata: map[string]string{
			ports.MetadataKeyAgentSessionID: rec.Metadata.AgentSessionID,
			ports.MetadataKeySessionMode:    string(rec.Mode),
		},
	}, id, env)
	if err != nil {
		return "", errors.Errorf("inspect native conversation %s: %w", id, err)
	}
	if !exists {
		agent, registered := m.agents.Agent(rec.Harness)
		if registered && m.nativeConversationNotStarted(ctx, rec, agent) {
			return "", nil
		}
		return "", errors.Errorf("%w for %s", ErrNativeConversationMissing, rec.Harness)
	}
	return id, nil
}

func (m *Manager) preflightInterfaceTarget(
	ctx context.Context,
	rec domain.SessionRecord,
	transition domain.SessionInterfaceTransition,
) error {
	if transition.TargetMode == domain.SessionModeChat {
		if m.chat == nil {
			return errors.WithStack(ports.ErrChatUnsupported)
		}
		project, err := m.loadSessionProject(ctx, rec)
		if err != nil {
			return err
		}
		launch := launchSource{env: project.Config.Env}
		permissions := m.importedChatPermissions(ctx, rec, restoredAgentConfig(rec, project.Config).Permissions)
		if _, err := m.loadHarnessEndpointEnv(rec.Harness, launch.env, envKeysCaseInsensitive); err != nil {
			return err
		}
		return m.chat.PreflightChat(ctx, rec.Harness, permissions)
	}
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return ErrUnknownHarness
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return err
	}
	launch := launchSource{env: project.Config.Env}
	config := restoredAgentConfig(rec, project.Config)
	env, err := m.sourceRuntimeEnv(rec, launch, rec.Harness)
	if err != nil {
		return err
	}
	pinRuntimePermissionEnv(env, config.Permissions)
	m.augmentAgentRuntimeEnv(agent, env)
	m.applyImportedConfigEnv(ctx, rec, env)
	if err := m.preflightLaunchAuth(ctx, agent, rec, env); err != nil {
		return err
	}
	return m.preflightTerminalLaunch(ctx, agent, rec, project, transition.NativeConversationID, env)
}

// preflightLaunchAuth refuses a target whose login the provider reports as
// unauthorized in the exact launch environment. An inconclusive probe passes.
func (m *Manager) preflightLaunchAuth(ctx context.Context, agent ports.Agent, rec domain.SessionRecord, env map[string]string) error {
	validator, ok := agent.(ports.AgentLaunchAuthValidator)
	if !ok {
		return nil
	}
	status, authErr := validator.ValidateLaunchAuth(ctx, rec.Metadata.WorkspacePath, env)
	if authErr != nil {
		m.logger.Debug("interface transition: launch authentication probe inconclusive; continuing",
			"sessionID", rec.ID, "harness", rec.Harness, "error", authErr)
		return nil
	}
	if status == ports.AgentAuthStatusUnauthorized {
		return errors.WithStack(ports.ErrAgentAuthRequired)
	}
	return nil
}

// preflightTerminalLaunch builds the terminal target's launch command, so a
// missing native conversation or binary fails before the source stops.
func (m *Manager) preflightTerminalLaunch(
	ctx context.Context,
	agent ports.Agent,
	rec domain.SessionRecord,
	project domain.ProjectRecord,
	nativeConversationID string,
	env map[string]string,
) error {
	launch := launchSource{env: project.Config.Env}
	systemPrompt, err := m.launchSystemPrompt(ctx, rec, launch, false)
	if err != nil {
		return err
	}
	config := restoredAgentConfig(rec, project.Config)
	config.Launch = m.sessionLaunchOptions(ctx, rec.ID)
	_, launchPath, err := m.importLaunch(ctx, "preflight terminal", rec, rec.Metadata.WorkspacePath, env, false)
	if err != nil {
		return err
	}
	var cmd []string
	if nativeConversationID == "" {
		cmd, _, _, err = freshLaunchArgv(ctx, agent, rec.ID, launchPath,
			rec.Metadata, systemPrompt, "", config, rec.Kind, m.dataDir, true, "", env)
	} else {
		var resumable bool
		restoreRec := rec
		restoreRec.Metadata.AgentSessionID = nativeConversationID
		metadata := nativeRestoreMetadata(restoreRec)
		// Preflight runs before storage bridging. Let adapters validate the
		// current interface's binding; actual launches get fresh restore metadata.
		metadata[ports.MetadataKeySessionMode] = string(rec.Mode)
		cmd, resumable, err = agent.GetRestoreCommand(ctx, ports.RestoreConfig{
			Env: env,
			Session: ports.SessionRef{
				ID: string(rec.ID), WorkspacePath: launchPath,
				Metadata: metadata,
			},
			Kind: rec.Kind, DataDir: m.dataDir, SystemPrompt: systemPrompt,
			Config: config, Permissions: config.Permissions,
		})
		if err == nil && !resumable {
			return ErrNativeConversationMissing
		}
	}
	if err != nil {
		return err
	}
	return m.validateAgentBinary(cmd)
}

// cancelTerminalTurn cancels a waiting question with the agent's own key for it, and anything else as an interrupt.
func (m *Manager) cancelTerminalTurn(ctx context.Context, rec domain.SessionRecord) error {
	if awaits, err := m.TerminalAwaitsAnswer(ctx, rec.ID); err == nil && awaits {
		agent, _ := m.agents.Agent(rec.Harness)
		canceller, cancels := agent.(ports.AgentQuestionCancelInputProvider)
		sender, sends := m.runtime.(interface {
			SendInput(context.Context, ports.RuntimeHandle, string) error
		})
		if cancels && sends {
			return sender.SendInput(ctx, runtimeHandle(rec.Metadata), canceller.QuestionCancelInput())
		}
	}
	return m.interruptTerminal(ctx, rec)
}

func (m *Manager) prepareSourceHandoff(
	ctx context.Context,
	rec domain.SessionRecord,
	policy domain.SessionInterfaceTransitionPolicy,
	lastTerminalInputAt time.Time,
) error {
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		handoff, ok := m.chat.(chatHandoffLauncher)
		if !ok {
			return ErrInterfaceHandoffUnsupported
		}
		return handoff.PrepareChatHandoff(ctx, rec.ID, policy)
	}
	handle := runtimeHandle(rec.Metadata)
	if handle.ID == "" {
		if rec.Activity.State == domain.ActivityExited {
			return nil
		}
		return ErrIncompleteHandle
	}
	if policy == domain.SessionInterfaceTransitionInterrupt {
		if rec.Activity.State == domain.ActivityExited {
			return nil
		}
		// Explicit Stop now is authoritative even when the durable activity row
		// says idle: approval screens can be user-blocked while that row is idle.
		// Sending the interrupt is what makes “Cancel request and switch” true.
		if err := m.cancelTerminalTurn(ctx, rec); err != nil {
			return err
		}
		// Let the provider observe cancellation and begin flushing its native history
		// before an already-idle activity row can end the loop immediately.
		initialSettle := time.NewTimer(m.interfaceTransition.pollInterval)
		select {
		case <-ctx.Done():
			initialSettle.Stop()
			return ctx.Err()
		case <-initialSettle.C:
		}
		// Give the provider a short, bounded window to flush its native transcript
		// after cancellation. The subsequent Destroy is still authoritative, so a stale
		// activity hook cannot turn "stop now" into an unbounded drain.
		deadline := time.NewTimer(interfaceInterruptSettle)
		defer deadline.Stop()
		ticker := time.NewTicker(interfaceTransitionPoll)
		defer ticker.Stop()
		for {
			current, found, readErr := m.store.GetSession(ctx, rec.ID)
			if readErr != nil {
				return readErr
			}
			if !found {
				return ErrNotFound
			}
			if current.Activity.State == domain.ActivityExited {
				return nil
			}
			if tuiIdleAfterInput(current, lastTerminalInputAt) {
				return m.terminateInterruptedTerminal(ctx, current)
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-deadline.C:
				return m.terminateInterruptedTerminal(ctx, current)
			case <-ticker.C:
			}
		}
	}

	var detector ports.TerminalActivityDetector
	var surfaceInspector ports.TerminalSurfaceInspector
	if agent, ok := m.agents.Agent(rec.Harness); ok {
		detector, _ = agent.(ports.TerminalActivityDetector)
		surfaceInspector, _ = agent.(ports.TerminalSurfaceInspector)
	}
	styledOutput, _ := m.runtime.(ports.StyledTerminalOutputReader)
	// Surface proof is a joint capability: the adapter must understand its TUI
	// and the runtime must provide a rendered viewport with the styling that
	// distinguishes provider chrome from human-authored text. Runtimes without
	// that capability retain the causally-fresh idle / legacy fallback below.
	surfaceProofAvailable := surfaceInspector != nil && styledOutput != nil
	ticker := time.NewTicker(m.interfaceTransition.pollInterval)
	defer ticker.Stop()
	idleSince := time.Time{}
	idleSamples := 0
	unverifiedIdleSince := time.Time{}
	for {
		current, ok, err := m.store.GetSession(ctx, rec.ID)
		if err != nil {
			return err
		}
		if !ok {
			return ErrNotFound
		}
		if current.Activity.State == domain.ActivityExited {
			return nil
		}
		switch current.Activity.State {
		case domain.ActivityWaitingInput, domain.ActivityBlocked:
			// This typed provider state outranks terminal-screen heuristics. The
			// input gate is already closed, so continuing to wait would make the
			// decision impossible to answer and deadlock the drain on runtimes
			// without styled current-screen capture.
			return errDrainDecisionPending
		}
		now := time.Now()
		durableIdleProven := tuiIdleAfterInput(current, lastTerminalInputAt)
		idleProven := durableIdleProven && !surfaceProofAvailable
		unverifiedIdle := current.Activity.State == domain.ActivityIdle && !idleProven
		probeCtx := ctx
		var cancelProbe context.CancelFunc
		if unverifiedIdle {
			if unverifiedIdleSince.IsZero() {
				unverifiedIdleSince = now
			}
			probeCtx, cancelProbe = context.WithDeadline(ctx, unverifiedIdleSince.Add(m.interfaceTransition.staleIdleLimit))
		}
		// A screen can still show the idle composer briefly after Enter was
		// accepted. Give the last input a full settle window before treating
		// adapter markers as evidence, then require repeated samples below.
		inputQuiet := lastTerminalInputAt.IsZero() ||
			!now.Before(lastTerminalInputAt.Add(m.interfaceTransition.idleSettle))
		surfaceKnownBusy := false
		if surfaceProofAvailable && inputQuiet && styledOutput != nil {
			output, outputErr := styledOutput.GetStyledOutput(probeCtx, handle, interfaceTransitionOutputLines)
			now = time.Now()
			if errors.Is(outputErr, ports.ErrStyledTerminalOutputUnavailable) {
				// Detached ConPTY hosts survive daemon/app upgrades. A host from a
				// protocol version without current-screen support is a per-handle
				// capability miss, so retain the same durable/legacy fallback as a
				// runtime that never implemented styled output at all.
				surfaceProofAvailable = false
				idleProven = durableIdleProven
				unverifiedIdle = current.Activity.State == domain.ActivityIdle && !idleProven
			} else if outputErr == nil {
				observation := surfaceInspector.InspectTerminalSurface(output)
				switch {
				case observation.Work == ports.TerminalSurfaceWorkWaitingInput,
					observation.Work == ports.TerminalSurfaceWorkBlocked:
					// Provider-owned approval and input requests are not composer
					// drafts. The terminal input gate is closed while draining, so
					// waiting here would also make the request impossible to answer.
					// Abort the drain and return control to the source interface.
					if cancelProbe != nil {
						cancelProbe()
					}
					return errDrainDecisionPending
				case current.Activity.State == domain.ActivityIdle &&
					observation.Work == ports.TerminalSurfaceWorkIdle:
					idleProven = true
				case observation.Work == ports.TerminalSurfaceWorkActive:
					surfaceKnownBusy = true
				}
			}
		}
		if !surfaceProofAvailable && unverifiedIdle && detector != nil && inputQuiet {
			// Compatibility path for terminal activity adapters that have not yet
			// adopted the richer surface observation capability.
			if output, outputErr := m.terminalActivityOutput(probeCtx, detector, handle, interfaceTransitionOutputLines); outputErr == nil {
				now = time.Now()
				state, authoritative := detector.DetectTerminalActivity(output)
				idleProven = authoritative && state == domain.ActivityIdle
			}
		}
		if current.Activity.State != domain.ActivityIdle || surfaceKnownBusy {
			// Active work may wait without a deadline. A recognized current-screen
			// state resets prior ambiguity; decisions returned above instead because
			// the closed input gate would prevent the user from answering them.
			unverifiedIdleSince = time.Time{}
			if surfaceKnownBusy && cancelProbe != nil {
				cancelProbe()
				cancelProbe = nil
				probeCtx = ctx
			}
		}
		if idleProven {
			idleSamples++
			if idleSince.IsZero() {
				idleSince = now
			} else if now.Sub(idleSince) >= m.interfaceTransition.idleSettle &&
				(!surfaceProofAvailable && durableIdleProven || idleSamples >= interfaceTransitionSurfaceIdleSamples) {
				if cancelProbe != nil {
					cancelProbe()
				}
				return nil
			}
		} else {
			idleSince = time.Time{}
			idleSamples = 0
		}
		alive, probeErr := m.runtime.IsAlive(probeCtx, handle)
		if cancelProbe != nil {
			cancelProbe()
		}
		if probeErr == nil && !alive {
			return nil
		}
		now = time.Now()
		// Bound the whole contradictory idle regime, not just consecutive
		// unknown captures. Partial terminal redraws may alternate between safe
		// and ambiguous forever; neither outcome is enough to stop the source.
		if current.Activity.State == domain.ActivityIdle && !idleProven && !surfaceKnownBusy &&
			!unverifiedIdleSince.IsZero() && now.Sub(unverifiedIdleSince) >= m.interfaceTransition.staleIdleLimit {
			return errDrainQuiescenceUnverified
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

// terminalActivityOutput reads the screen a terminal activity detector expects.
// A detector that requires rendered activity tells a dim native placeholder
// from a typed draft by its styling, which plain output drops, so it reads the
// rendered screen whenever the runtime can provide it.
func (m *Manager) terminalActivityOutput(ctx context.Context, detector ports.TerminalActivityDetector, handle ports.RuntimeHandle, lines int) (string, error) {
	if rendered, ok := detector.(interface{ RequiresRenderedActivity() bool }); ok && rendered.RequiresRenderedActivity() {
		if styled, ok := m.runtime.(ports.StyledTerminalOutputReader); ok {
			output, err := styled.GetStyledOutput(ctx, handle, lines)
			if !errors.Is(err, ports.ErrStyledTerminalOutputUnavailable) {
				return output, err
			}
		}
	}
	return m.runtime.GetOutput(ctx, handle, lines)
}

// tuiIdleAfterInput proves that the idle fact was written after every terminal
// frame accepted before the drain gate closed. Merely observing an old idle row
// is unsafe: the PTY may still be processing input that arrived afterward.
func tuiIdleAfterInput(rec domain.SessionRecord, lastInputAt time.Time) bool {
	if rec.Activity.State != domain.ActivityIdle {
		return false
	}
	return lastInputAt.IsZero() || !rec.Activity.LastActivityAt.Before(lastInputAt)
}

// terminateInterruptedTerminal stops the native session an interrupt switch left running:
// cancelling the turn does not end a shell command it already started.
func (m *Manager) terminateInterruptedTerminal(ctx context.Context, rec domain.SessionRecord) error {
	ctx, cancel := context.WithTimeout(ctx, interfaceTransitionStopLimit)
	defer cancel()
	return m.terminateNativeSession(ctx, rec)
}

func (m *Manager) abortSourceHandoff(transition domain.SessionInterfaceTransition) {
	if transition.SourceMode != domain.SessionModeChat {
		return
	}
	if handoff, ok := m.chat.(chatHandoffLauncher); ok {
		handoff.AbortChatHandoff(transition.SessionID)
	}
}

func (m *Manager) stopSourceController(ctx context.Context, rec domain.SessionRecord) error {
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		if m.chat == nil {
			return nil
		}
		return m.chat.StopChat(ctx, rec.ID)
	}
	handle := runtimeHandle(rec.Metadata)
	if handle.ID == "" {
		return nil
	}
	return m.runtime.Destroy(ctx, handle)
}

// stopSourceControllerConclusive makes one retry because both shipped runtime
// teardown and Chat stop are idempotent. A TUI liveness probe can turn a failed
// stop into a conclusive success when the process did in fact exit. Chat
// Service retains a controller whose event stream has not stopped, so its retry
// waits for the same process rather than losing the only handle to it.
func (m *Manager) stopSourceControllerConclusive(rec domain.SessionRecord) error {
	var failures []error
	for attempt := 0; attempt < 2; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), interfaceTransitionStopLimit)
		err := m.stopSourceController(ctx, rec)
		cancel()
		if err == nil {
			return nil
		}
		failures = append(failures, err)
		if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
			probeCtx, probeCancel := context.WithTimeout(context.Background(), 5*time.Second)
			alive, probeErr := m.runtime.IsAlive(probeCtx, runtimeHandle(rec.Metadata))
			probeCancel()
			if probeErr == nil && !alive {
				return nil
			}
			if probeErr != nil {
				failures = append(failures, errors.Errorf("verify terminal controller stopped: %w", probeErr))
			}
		}
	}
	return errors.Errorf("could not prove the source controller stopped after retry: %w", errors.Join(failures...))
}

func (m *Manager) startTransitionTarget(
	ctx context.Context,
	id domain.SessionID,
	fresh, requireNativeHistory bool,
	historyPolicy domain.SessionInterfaceTransitionHistoryPolicy,
) error {
	ctx, cancel := context.WithTimeout(ctx, ports.ChatStartLimit)
	defer cancel()
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok {
		return ErrNotFound
	}
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		var cancelStep context.CancelFunc
		ctx, cancelStep = context.WithTimeout(ctx, interfaceTransitionStepLimit)
		defer cancelStep()
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return err
	}
	ws, err := m.workspaceFor(ctx, rec)
	if err != nil {
		return err
	}
	// A genuinely fresh target has nothing to replay. Every resumed TUI -> Chat
	// handoff must import native history before activation; rollback and ordinary
	// daemon restore deliberately use the normal context-resume policy.
	var promptOverride *string
	if fresh && domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeTUI && m.chatAcceptedWork(ctx, id) {
		// The Chat already ran the session's prompt, so replaying it into a fresh
		// terminal would start the task again. The prompt stays on the session.
		noPrompt := ""
		promptOverride = &noPrompt
	}
	_, err = m.relaunchSessionWithPolicyAndGeneration(
		ctx, "switch interface", rec, project, ws, nil,
		fresh, requireNativeHistory && !fresh, "", historyPolicy, promptOverride,
	)
	return err
}

// chatAcceptedWork reports whether the session's Chat conversation ever accepted
// a message or activity. The sequence is monotonic, so rolled-back or hidden
// turns still count. A failed read also counts: a terminal that opens without
// the prompt is recoverable, and repeating a finished task is not.
// (Guard reused from OrchestratorInc/agent-orchestrator#7725 by Meraj-08.)
func (m *Manager) chatAcceptedWork(ctx context.Context, id domain.SessionID) bool {
	store, ok := m.store.(interface {
		ConversationForSession(context.Context, domain.SessionID) (domain.ConversationRecord, error)
	})
	if !ok {
		return false
	}
	conversation, err := store.ConversationForSession(ctx, id)
	if errors.Is(err, domain.ErrNoConversation) {
		return false
	}
	return err != nil || conversation.LatestSequence != 0
}

func (m *Manager) rollbackInterfaceTransition(
	transition domain.SessionInterfaceTransition,
	sourceRuntimeHandle ports.RuntimeHandle,
	modeChanged, accountStarting bool,
	code string,
	cause error,
) {
	bgCtx := m.transitionBackgroundContext()
	ctx, cancel := context.WithTimeout(bgCtx, interfaceTransitionStepLimit)
	defer cancel()
	if accountStarting {
		// The target may be running under the new account. Stop it before the
		// source restarts under the old one, which the binding still names.
		if stopErr := m.stopTransitionTargetConclusive(ctx, transition); stopErr != nil {
			_ = m.retainUnconfirmedTransitionTarget(bgCtx, transition, errors.Join(cause, stopErr))
			return
		}
		m.clearAccountOverride(transition.SessionID)
	}
	if modeChanged {
		// A target may have partially started. Stop whatever its committed mode can
		// identify before restoring the old writer. A detached event stream is not
		// proof that a persistent provider host stopped.
		if stopErr := m.stopTransitionTargetConclusive(ctx, transition); stopErr != nil {
			_ = m.retainUnconfirmedTransitionTarget(bgCtx, transition, errors.Join(cause, stopErr))
			return
		}
		if m.lcm == nil {
			_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionRecovery,
				"RECOVERY_REQUIRED", cause.Error()+"; rollback mode: lifecycle manager is unavailable")
			return
		}
		changed, err := m.lcm.RestoreControllerEpoch(ctx, transition.SessionID,
			transition.TargetMode, transition.SourceMode, transition.NativeConversationID,
			transition.NativeConversationID == "")
		if err != nil || !changed {
			detail := cause.Error()
			if err != nil {
				detail += "; rollback mode: " + err.Error()
			}
			_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionRecovery,
				"RECOVERY_REQUIRED", detail)
			return
		}
	}
	// A conclusive liveness probe can prove the source process exited even when
	// its first teardown timed out. Clear any stale runtime registration using
	// the handle captured before the controller epoch erased it, or rollback can
	// fail to recreate the TUI with "session already exists" on ConPTY.
	if transition.SourceMode != domain.SessionModeChat && sourceRuntimeHandle.ID != "" {
		if err := m.runtime.Destroy(ctx, sourceRuntimeHandle); err != nil {
			_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionRecovery,
				"RECOVERY_REQUIRED", cause.Error()+"; source runtime cleanup: "+err.Error())
			return
		}
	}
	// A fresh relaunch drops the provider id only in memory. When the epoch never
	// committed, a Chat source still owns that id durably, so it must resume it:
	// a fresh start would present an owner the database does not hold. A Chat
	// whose controller never started holds no id, so it can only start fresh.
	fresh := transition.NativeConversationID == "" &&
		(modeChanged || transition.SourceMode != domain.SessionModeChat ||
			!m.chatHoldsProviderConversation(ctx, transition.SessionID))
	if err := m.startTransitionTarget(
		bgCtx,
		transition.SessionID,
		fresh,
		false,
		domain.SessionInterfaceTransitionHistoryStrict,
	); err != nil {
		if bgCtx.Err() != nil {
			return
		}
		captureBackgroundFault(context.Background(), err, "interface_transition", "relaunch")
		_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionRecovery,
			"RECOVERY_REQUIRED", cause.Error()+"; source restore: "+err.Error())
		return
	}
	_ = m.finishInterfaceTransition(transition.ID, domain.SessionInterfaceTransitionFailed, code, cause.Error())
	if !m.queueWaitsForResume(ctx, transition.SessionID, transition.CreatedAt) {
		m.deliverQueuedAfterAccountMove(transition)
	}
}

// chatHoldsProviderConversation reports whether the session durably holds a
// provider conversation id. A read failure counts as holding one, so rollback
// keeps resuming instead of starting fresh on uncertain evidence.
func (m *Manager) chatHoldsProviderConversation(ctx context.Context, id domain.SessionID) bool {
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil || !found {
		return true
	}
	return strings.TrimSpace(rec.Metadata.ProviderConversationID) != ""
}

func (m *Manager) stopTransitionTargetConclusive(ctx context.Context, transition domain.SessionInterfaceTransition) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	current, found, err := m.store.GetSession(ctx, transition.SessionID)
	if err != nil {
		return errors.Errorf("read failed target ownership: %w", err)
	}
	if !found || domain.NormalizeSessionMode(current.Mode) != transition.TargetMode {
		return errors.New("failed target ownership changed before shutdown")
	}
	if transition.TargetMode == domain.SessionModeChat && m.chat == nil {
		return errors.New("cannot confirm target shutdown without Chat service")
	}
	return m.stopSourceControllerConclusive(current)
}

func (m *Manager) transitionBackgroundContext() context.Context {
	if m.backgroundContext != nil {
		return m.backgroundContext
	}
	return context.Background()
}

func (m *Manager) newTransitionRunContext() (context.Context, context.CancelCauseFunc, func()) {
	bgCtx := m.transitionBackgroundContext()
	runCtx, cancel := context.WithCancelCause(context.Background())
	if bgCtx.Err() != nil {
		cancel(ports.ErrChatHandoffPreserveFence)
		return runCtx, cancel, func() {}
	}
	stop := context.AfterFunc(bgCtx, func() {
		cancel(ports.ErrChatHandoffPreserveFence)
	})
	return runCtx, cancel, func() { stop() }
}

func (m *Manager) cancelOnShutdown(ctx context.Context) (context.Context, context.CancelFunc) {
	if m.backgroundContext == nil {
		return ctx, func() {}
	}
	if err := m.backgroundContext.Err(); err != nil {
		c, cancel := context.WithCancelCause(ctx)
		cancel(err)
		return c, func() {}
	}
	c, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(m.backgroundContext, cancel)
	return c, func() {
		stop()
		cancel()
	}
}

func (m *Manager) retainUnconfirmedTransitionTarget(ctx context.Context, transition domain.SessionInterfaceTransition, cause error) error {
	// Keep the durable input fence and startup-recovery record. Terminalizing the
	// saga would let ordinary restore adopt a target that never passed admission.
	if err := m.moveInterfaceTransitionContext(ctx, transition.ID, domain.SessionInterfaceTransitionTargetStarting, "",
		"TARGET_STOP_UNCONFIRMED", "Orchestrator could not confirm the target controller stopped. Restart Orchestrator to retry shutdown before restoring the original interface. "+cause.Error()); err != nil {
		if ctx.Err() != nil {
			return err
		}
		m.logger.Error("interface transition: retain unconfirmed target shutdown", "transition", transition.ID, "error", err)
		captureBackgroundFault(context.Background(), err, "interface_transition", "state_record")
		return errors.Errorf("persist unconfirmed target for transition %s: %w", transition.ID, err)
	}
	return nil
}

func (m *Manager) moveInterfaceTransition(
	id string,
	next domain.SessionInterfaceTransitionPhase,
	errorCode, errorDetail string,
) error {
	return m.moveInterfaceTransitionWithNativeID(id, next, "", errorCode, errorDetail)
}

func (m *Manager) moveInterfaceTransitionWithNativeID(
	id string,
	next domain.SessionInterfaceTransitionPhase,
	nativeConversationID string,
	errorCode, errorDetail string,
) error {
	ctx := m.transitionBackgroundContext()
	if !next.Terminal() {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, interfaceTransitionMoveLimit)
		defer cancel()
	}
	return m.moveInterfaceTransitionContext(ctx, id, next, nativeConversationID, errorCode, errorDetail)
}

func (m *Manager) moveInterfaceTransitionContext(
	ctx context.Context,
	id string,
	next domain.SessionInterfaceTransitionPhase,
	nativeConversationID string,
	errorCode, errorDetail string,
) error {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return errors.WithStack(ports.ErrChatUnsupported)
	}
	for attempt := 0; attempt < 4; attempt++ {
		current, ok, err := store.GetSessionInterfaceTransition(ctx, id)
		if err != nil {
			return err
		}
		if !ok {
			return ErrNotFound
		}
		if current.Phase.Terminal() {
			return errors.Errorf("transition %s is already %s", id, current.Phase)
		}
		attemptNativeID := nativeConversationID
		if attemptNativeID == "" {
			attemptNativeID = current.NativeConversationID
		}
		var moved bool
		if next == domain.SessionInterfaceTransitionCompleted && current.DegradedKind != "" {
			// Completion and the boundary notice share one transaction. The outbox
			// dispatcher can therefore recover every completed degraded handoff.
			moved, err = store.CompleteSessionInterfaceTransition(ctx, id, current.Phase,
				degradedHandoffMarkerTextFor(current), m.clock())
		} else {
			moved, err = store.AdvanceSessionInterfaceTransition(ctx, id, current.Phase, next,
				attemptNativeID, errorCode, errorDetail, m.clock())
		}
		if err != nil {
			return err
		}
		if moved {
			return nil
		}
	}
	return errors.Errorf("transition %s changed concurrently", id)
}

func (m *Manager) finishInterfaceTransition(
	id string,
	phase domain.SessionInterfaceTransitionPhase,
	errorCode, errorDetail string,
) error {
	return m.moveInterfaceTransition(id, phase, errorCode, errorDetail)
}

func (m *Manager) deliverTransitionMessages(
	ctx context.Context,
	transition domain.SessionInterfaceTransition,
) (err error) {
	attempt, _ := m.transitionDeliveryAttempts.LoadOrStore(transition.SessionID, &sync.Mutex{})
	if one, ok := attempt.(*sync.Mutex); ok {
		one.Lock()
		defer one.Unlock()
	}
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return errors.WithStack(ports.ErrChatUnsupported)
	}
	ctx, cancel := context.WithTimeout(ctx, interfaceTransitionStepLimit)
	defer cancel()
	pending, err := store.ListPendingSessionInterfaceTransitionMessages(ctx, transition.ID)
	if err != nil {
		return errors.Errorf("read transition %s messages: %w", transition.ID, err)
	}
	// A degraded handoff's boundary notice is for the user's timeline, not the
	// agent: sending it would spend a model turn on AO's bookkeeping (and type it
	// into a terminal target). Record it and acknowledge it here; every other
	// message is input the user queued and is delivered below.
	//
	// The notice never holds up that input: a failure leaves it pending for the
	// next attempt, and is reported once the input has had its turn.
	boundaryID := domain.SessionInterfaceTransitionBoundaryMessageID(transition.ID)
	var boundaryErr error
	defer func() {
		if boundaryErr != nil {
			err = errors.Join(err, boundaryErr)
		}
	}()
	var messages []domain.SessionInterfaceTransitionMessage
	for _, message := range pending {
		switch {
		case message.ClientMessageID == boundaryID:
			boundaryErr = m.deliverTransitionBoundary(ctx, store, transition, message)
		case strings.HasPrefix(message.ClientMessageID, domain.OrchestratorGreetingMessagePrefix) && transition.Phase != domain.SessionInterfaceTransitionCompleted:
			// The move failed, so the terminal is back: the next move writes a note of its own.
			if err := store.MarkSessionInterfaceTransitionMessageDelivered(ctx, message.ID, m.clock()); err != nil {
				return errors.Errorf("drop transition %s note: %w", transition.ID, err)
			}
		default:
			messages = append(messages, message)
		}
	}
	if len(messages) == 0 {
		return nil
	}
	if first, err := resumesFirst(ctx, store, transition.SessionID); err != nil || first {
		return err
	}
	rec, err := m.waitForTransitionDeliveryReady(ctx, transition.SessionID, time.Time{})
	if err != nil {
		return errors.Errorf("wait to deliver transition %s messages: %w", transition.ID, err)
	}
	lastTerminalInputAt, releaseTerminalInput := m.beginTerminalInputDrain(rec)
	if releaseTerminalInput != nil {
		defer releaseTerminalInput()
		// Closing the raw-input gate and rechecking readiness makes queued AO
		// delivery the next instruction accepted by the TUI controller.
		if _, err := m.waitForTransitionDeliveryReady(ctx, transition.SessionID, lastTerminalInputAt); err != nil {
			return errors.Errorf("recheck transition %s delivery readiness: %w", transition.ID, err)
		}
	}
	// These sends pass the unsent-draft check like any other. The input gate
	// held above means no keystroke can land meanwhile, and a refusal returns an
	// error that leaves the message pending in this durable outbox for the next
	// delivery attempt, so nothing is lost or concatenated.
	for _, message := range messages {
		if first, err := resumesFirst(ctx, store, transition.SessionID); err != nil || first {
			return err
		}
		if err := m.send(ctx, transition.SessionID, message.Message, message.ClientMessageID, ports.MessageDeliveryOptions{AuthoredByUser: message.AuthoredByUser, SenderSessionID: message.SenderSessionID, SenderName: message.SenderName, SenderHost: message.SenderHost, InteractionAt: message.CreatedAt}); err != nil {
			return errors.Errorf("deliver transition %s message %d: %w", transition.ID, message.ID, err)
		}
		if err := store.MarkSessionInterfaceTransitionMessageDelivered(ctx, message.ID, m.clock()); err != nil {
			return errors.Errorf("acknowledge transition %s message %d: %w", transition.ID, message.ID, err)
		}
	}
	return nil
}

// transitionBoundaryLimit bounds recording a boundary notice, so one that hangs
// can't use up the time the user's queued input has.
const transitionBoundaryLimit = 5 * time.Second

// deliverTransitionBoundary records a degraded handoff's boundary notice and
// acknowledges it in the outbox.
func (m *Manager) deliverTransitionBoundary(
	ctx context.Context,
	store interfaceTransitionStore,
	transition domain.SessionInterfaceTransition,
	message domain.SessionInterfaceTransitionMessage,
) error {
	ctx, cancel := context.WithTimeout(ctx, transitionBoundaryLimit)
	defer cancel()
	if err := m.recordTransitionBoundary(ctx, transition, message.Message); err != nil {
		return errors.Errorf("record transition %s boundary: %w", transition.ID, err)
	}
	if err := store.MarkSessionInterfaceTransitionMessageDelivered(ctx, message.ID, m.clock()); err != nil {
		return errors.Errorf("acknowledge transition %s message %d: %w", transition.ID, message.ID, err)
	}
	return nil
}

// recordTransitionBoundary puts a degraded handoff's boundary notice in the
// session's Chat timeline. A Chat service that cannot record it leaves the
// notice undisplayed; it still must not reach the agent.
func (m *Manager) recordTransitionBoundary(ctx context.Context, transition domain.SessionInterfaceTransition, summary string) error {
	recorder, ok := m.chat.(interface {
		RecordInterfaceTransitionBoundary(context.Context, domain.SessionID, string, string) error
	})
	if !ok {
		return nil
	}
	return recorder.RecordInterfaceTransitionBoundary(ctx, transition.SessionID, transition.ID, summary)
}

func (m *Manager) waitForTransitionDeliveryReady(
	ctx context.Context,
	id domain.SessionID,
	lastTerminalInputAt time.Time,
) (domain.SessionRecord, error) {
	ticker := time.NewTicker(interfaceTransitionPoll)
	defer ticker.Stop()
	idleSince := time.Time{}
	for {
		rec, ok, err := m.store.GetSession(ctx, id)
		if err != nil {
			return domain.SessionRecord{}, err
		}
		if !ok {
			return domain.SessionRecord{}, ErrNotFound
		}
		if rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
			return domain.SessionRecord{}, ErrTerminated
		}
		ready := rec.Activity.State == domain.ActivityIdle
		if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeTUI {
			// MarkSpawned intentionally clears FirstSignalAt. Waiting for a signal
			// prevents replaying a queued prompt into the TUI before its native
			// initialization/resume sequence has reached an input-ready state.
			ready = ready && !rec.FirstSignalAt.IsZero() && tuiIdleAfterInput(rec, lastTerminalInputAt)
		}
		if ready {
			if idleSince.IsZero() {
				idleSince = time.Now()
			} else if time.Since(idleSince) >= interfaceTransitionIdleSettle {
				return rec, nil
			}
		} else {
			idleSince = time.Time{}
		}
		select {
		case <-ctx.Done():
			return domain.SessionRecord{}, ctx.Err()
		case <-ticker.C:
		}
	}
}

func (m *Manager) queueDuringInterfaceTransition(
	ctx context.Context,
	id domain.SessionID,
	message, clientMessageID string,
	options ports.MessageDeliveryOptions,
) (bool, error) {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return false, nil
	}
	transition, active, err := store.GetActiveSessionInterfaceTransition(ctx, id)
	if err != nil || !active {
		return false, err
	}
	// The transition outbox stores only text. Let the CLI retry with the
	// same handle and the complete native input once the handoff finishes.
	if options.ClientMessageID != "" || len(options.Content) > 0 {
		return false, ErrInterfaceTransitionInProgress
	}
	if strings.TrimSpace(clientMessageID) == "" {
		clientMessageID = "interface-transition:" + m.newLaunchID()
	}
	at := options.InteractionAt
	if at.IsZero() {
		at = m.clock()
	}
	if err := store.EnqueueSessionInterfaceTransitionMessage(
		ctx, transition.ID, clientMessageID, message, at, options,
	); err != nil {
		return true, err
	}
	// The move may have ended since it was read, after its last look at what is queued.
	m.wakeTransitionMessageDispatcher()
	return true, nil
}

// settleTransitionMessages runs after every transition outcome, not only the
// happy path. The immediate attempt makes rollback/cancellation responsive;
// the daemon-lifetime worker retains responsibility after any transient error.
func (m *Manager) settleTransitionMessages(transition domain.SessionInterfaceTransition) {
	bgCtx := m.transitionBackgroundContext()
	if bgCtx.Err() != nil {
		return
	}
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		m.logger.Error("interface transition: store does not support queued messages", "transitionID", transition.ID)
		return
	}
	ctx, cancel := context.WithTimeout(bgCtx, interfaceTransitionStepLimit)
	current, ok, err := store.GetSessionInterfaceTransition(ctx, transition.ID)
	cancel()
	if err != nil {
		if bgCtx.Err() != nil {
			return
		}
		m.logger.Error("interface transition: read terminal state for queued messages",
			"transitionID", transition.ID, "error", err)
		m.wakeTransitionMessageDispatcher()
		return
	}
	if ok && current.Phase.Terminal() && current.ResumeTurnID != "" && !m.finishAccountMoveResume(store, current) {
		return
	}
	defer m.wakeTransitionMessageDispatcher()
	if !ok || !current.Phase.Terminal() {
		return
	}
	if err := m.deliverTransitionMessages(bgCtx, current); err != nil {
		if bgCtx.Err() != nil {
			return
		}
		m.logger.Error("interface transition: queued-message delivery deferred",
			"transitionID", transition.ID, "error", err)
		captureBackgroundFault(context.Background(), err, "interface_transition", "queued_delivery")
	}
}

// resumesFirst holds messages sent during a move until its stopped request resumed.
func resumesFirst(ctx context.Context, store interfaceTransitionStore, id domain.SessionID) (bool, error) {
	awaiting, err := store.ListSessionInterfaceTransitionsAwaitingResume(ctx)
	return slices.ContainsFunc(awaiting, func(move domain.SessionInterfaceTransition) bool { return move.SessionID == id }), err
}

func (m *Manager) deliverAllTransitionMessages(ctx context.Context) error {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return nil
	}
	awaiting, err := store.ListSessionInterfaceTransitionsAwaitingResume(ctx)
	if err != nil {
		return err
	}
	for _, transition := range awaiting {
		if transition.Phase.Terminal() {
			go m.settleTransitionMessages(transition) //nolint:gosec // It outlives this pass, as after a live move.
		}
	}
	transitions, err := store.ListDeliverableSessionInterfaceTransitions(ctx)
	if err != nil {
		return err
	}
	bySession := make(map[domain.SessionID][]domain.SessionInterfaceTransition)
	for _, transition := range transitions {
		bySession[transition.SessionID] = append(bySession[transition.SessionID], transition)
	}
	results := make(chan error, len(bySession))
	for _, own := range bySession {
		go func() {
			var failures []error
			for _, transition := range own {
				failures = append(failures, m.deliverTransitionMessages(ctx, transition))
			}
			results <- errors.Join(failures...)
		}()
	}
	var failures []error
	for range bySession {
		failures = append(failures, <-results)
	}
	return errors.Join(failures...)
}

func (m *Manager) wakeTransitionMessageDispatcher() {
	select {
	case m.transitionDeliveryWake <- struct{}{}:
	default:
	}
}

// startTransitionMessageDispatcher starts one daemon-lifetime durable outbox
// worker. Reconcile supplies the daemon context, so shutdown bounds the worker;
// a periodic scan repairs crashes that happened after a transition became
// terminal but before its in-memory wake-up.
func (m *Manager) startTransitionMessageDispatcher(ctx context.Context) {
	if _, ok := m.store.(interfaceTransitionStore); !ok {
		return
	}
	m.transitionDeliveryMu.Lock()
	if m.transitionDeliveryRunning {
		m.transitionDeliveryMu.Unlock()
		return
	}
	m.transitionDeliveryRunning = true
	m.transitionDeliveryMu.Unlock()

	go func() {
		defer func() {
			m.transitionDeliveryMu.Lock()
			m.transitionDeliveryRunning = false
			m.transitionDeliveryMu.Unlock()
		}()
		delay := time.Duration(0)
		for {
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				return
			case <-m.transitionDeliveryWake:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
			case <-timer.C:
			}
			if err := m.deliverAllTransitionMessages(ctx); err != nil {
				m.logger.Error("interface transition: retry queued-message delivery", "error", err)
				captureBackgroundFault(ctx, err, "interface_transition", "queued_delivery")
				delay = interfaceDeliveryRetry
			} else {
				delay = interfaceDeliveryIdlePoll
			}
		}
	}()
}

func (m *Manager) hasActiveInterfaceTransition(ctx context.Context, id domain.SessionID) (bool, error) {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return false, nil
	}
	_, active, err := store.GetActiveSessionInterfaceTransition(ctx, id)
	return active, err
}

// recoverInterruptedInterfaceTransitions closes every durable handoff left
// active by a daemon exit. A TUI -> Chat transition whose mode commit landed is
// rolled back first: ordinary Chat restore is context-only and cannot satisfy
// the handoff's mandatory replay barrier. Explicit Resume can restore the source
// TUI, and a later retry performs native replay again idempotently. A failed
// target shutdown retains the same rollback obligation in either direction.
func (m *Manager) recoverInterruptedInterfaceTransitions(
	ctx context.Context,
) ([]domain.SessionInterfaceTransition, error) {
	return m.recoverInterfaceTransitions(ctx, "")
}

// A nonempty transitionID is an exact startup-captured recovery obligation.
// Deferred recovery must never sweep handoffs started after the API opened.
func (m *Manager) recoverInterfaceTransitions(ctx context.Context, transitionID string) ([]domain.SessionInterfaceTransition, error) {
	m.interfaceRecoveryMu.Lock()
	defer m.interfaceRecoveryMu.Unlock()
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return nil, nil
	}
	var active []domain.SessionInterfaceTransition
	var err error
	if transitionID == "" {
		active, err = store.ListActiveSessionInterfaceTransitions(ctx)
	} else {
		var transition domain.SessionInterfaceTransition
		var found bool
		transition, found, err = store.GetSessionInterfaceTransition(ctx, transitionID)
		if found && transition.Active() {
			active = append(active, transition)
		}
	}
	if err != nil {
		return nil, err
	}
	for i := range active {
		transition := &active[i]
		// Rebuild this session's input/reaper fence before serving or restoring
		// anything. An ambiguous target quarantines only its own session.
		m.agentOpMu.Lock()
		operation := m.agentOperations[transition.SessionID]
		if operation != "" && operation != agentOperationInterfaceRecovery {
			if m.deferredInterfaceRecovery == nil {
				m.deferredInterfaceRecovery = make(map[domain.SessionID]string)
			}
			m.deferredInterfaceRecovery[transition.SessionID] = transition.ID
			m.agentOpMu.Unlock()
			m.logger.Info("interface transition: recovery deferred behind exclusive operation", "sessionID", transition.SessionID, "operation", operation)
			continue
		}
		m.agentOperations[transition.SessionID] = agentOperationInterfaceRecovery
		delete(m.deferredInterfaceRecovery, transition.SessionID)
		drained := m.inputDrained[transition.SessionID]
		m.agentOpMu.Unlock()
		if drained != nil {
			select {
			case <-drained:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		detail := "The daemon restarted during the interface switch; Orchestrator recovered the session from its last committed mode."
		if transition.AccountMove() {
			detail = "The daemon restarted during the account switch; the session stays on its committed account."
			switch transition.Phase {
			case domain.SessionInterfaceTransitionSourceStopped,
				domain.SessionInterfaceTransitionTargetStarting,
				domain.SessionInterfaceTransitionActivating:
				// A target may have started under the new account before its
				// binding committed. Stop it so nothing runs on an account the
				// session does not name; resume restarts it on the bound one.
				// A binding that already names the target is the commit, so the
				// running target is the session's agent and stays.
				rec, found, readErr := m.store.GetSession(ctx, transition.SessionID)
				if readErr != nil {
					return nil, readErr
				}
				committed := false
				if found && m.agentAccounts != nil {
					bound, bindErr := m.agentAccounts.SessionAccountID(ctx, transition.SessionID, rec.Harness)
					if bindErr != nil {
						return nil, bindErr
					}
					committed = bound == transition.TargetAccountID
				}
				if committed {
					detail = "The daemon restarted just after the account switch finished; the agent stays on its new account."
				} else if found && !rec.IsTerminated {
					if stopErr := m.stopTransitionTargetConclusive(ctx, *transition); stopErr != nil {
						if err := m.retainUnconfirmedTransitionTarget(ctx, *transition, stopErr); err != nil {
							return nil, err
						}
						m.logger.Error("account transition: session quarantined after unconfirmed target shutdown", "sessionID", transition.SessionID, "transition", transition.ID, "error", stopErr)
						captureBackgroundFault(ctx, stopErr, "session_quarantine", "")
						continue
					}
					detail = "The daemon restarted during the account switch; Orchestrator stopped the agent and kept the session on its committed account. Resume it to continue."
				}
			}
		} else if (transition.SourceMode == domain.SessionModeTUI && transition.TargetMode == domain.SessionModeChat) ||
			transition.ErrorCode == "TARGET_STOP_UNCONFIRMED" {
			rec, found, readErr := m.store.GetSession(ctx, transition.SessionID)
			if readErr != nil {
				return nil, readErr
			}
			if found && !rec.IsTerminated && domain.NormalizeSessionMode(rec.Mode) == transition.TargetMode {
				if stopErr := m.stopTransitionTargetConclusive(ctx, *transition); stopErr != nil {
					if err := m.retainUnconfirmedTransitionTarget(ctx, *transition, stopErr); err != nil {
						return nil, err
					}
					m.logger.Error("interface transition: session quarantined after unconfirmed target shutdown", "sessionID", transition.SessionID, "transition", transition.ID, "error", stopErr)
					captureBackgroundFault(ctx, stopErr, "session_quarantine", "")
					continue
				}
				if m.lcm == nil {
					return nil, errors.Errorf("recover transition %s: lifecycle manager is unavailable", transition.ID)
				}
				changed, rollbackErr := m.lcm.RestoreControllerEpoch(
					ctx,
					transition.SessionID,
					transition.TargetMode,
					transition.SourceMode,
					transition.NativeConversationID,
					transition.NativeConversationID == "",
				)
				if rollbackErr != nil {
					return nil, errors.Errorf("recover transition %s source mode: %w", transition.ID, rollbackErr)
				}
				if !changed {
					return nil, errors.Errorf("recover transition %s source mode: session changed", transition.ID)
				}
				if transition.SourceMode == domain.SessionModeTUI {
					detail = "The daemon restarted during the interface switch; Orchestrator restored Terminal so native history can be replayed safely on retry."
				} else {
					detail = "The daemon restarted during the interface switch; Orchestrator confirmed the failed Terminal controller stopped and restored Chat ownership."
				}
			}
		}
		moved, err := store.AdvanceSessionInterfaceTransition(
			ctx,
			transition.ID,
			transition.Phase,
			domain.SessionInterfaceTransitionRecovery,
			transition.NativeConversationID,
			"DAEMON_RESTARTED",
			detail,
			m.clock(),
		)
		if err != nil {
			return nil, err
		}
		if !moved {
			// Deferred recovery runs after API admission. Cancellation may win
			// while the source is still intact; that durable result has no target
			// shutdown obligation and must not leave a permanent recovery fence.
			current, found, readErr := store.GetSessionInterfaceTransition(ctx, transition.ID)
			if readErr != nil {
				return nil, readErr
			}
			if found && current.Phase == domain.SessionInterfaceTransitionCancelled &&
				(transition.Phase == domain.SessionInterfaceTransitionRequested ||
					transition.Phase == domain.SessionInterfaceTransitionPreflighting ||
					transition.Phase == domain.SessionInterfaceTransitionDraining) {
				*transition = current
				m.endAgentOperation(transition.SessionID, agentOperationInterfaceRecovery)
				continue
			}
			return nil, errors.Errorf("transition %s changed while recovering", transition.ID)
		}
		transition.Phase = domain.SessionInterfaceTransitionRecovery
		transition.ErrorCode = "DAEMON_RESTARTED"
		transition.ErrorDetail = detail
		transition.UpdatedAt = m.clock()
		transition.CompletedAt = transition.UpdatedAt
		m.endAgentOperation(transition.SessionID, agentOperationInterfaceRecovery)
	}
	return active, nil
}

func oppositeSessionMode(mode domain.SessionMode) domain.SessionMode {
	if domain.NormalizeSessionMode(mode) == domain.SessionModeChat {
		return domain.SessionModeTUI
	}
	return domain.SessionModeChat
}

func interfaceTransitionErrorCode(err error) string {
	switch {
	case errors.Is(err, ports.ErrChatUnsupported), errors.Is(err, ErrInterfaceHandoffUnsupported):
		return "INTERFACE_HANDOFF_UNSUPPORTED"
	case errors.Is(err, ports.ErrChatDriverUnavailable), errors.Is(err, ports.ErrAgentBinaryNotFound):
		return "TARGET_UNAVAILABLE"
	case errors.Is(err, ports.ErrChatDriverIncompatible):
		return "TARGET_INCOMPATIBLE"
	case errors.Is(err, ports.ErrChatAuthRequired), errors.Is(err, ports.ErrAgentAuthRequired):
		return "TARGET_AUTH_REQUIRED"
	case errors.Is(err, ErrInterfaceProviderHistoryRecoveryUnavailable):
		return "PROVIDER_HISTORY_RECOVERY_UNAVAILABLE"
	case errors.Is(err, ErrNativeConversationMissing):
		return "NATIVE_SESSION_MISSING"
	case errors.Is(err, ErrNativeConversationUnverified):
		return "NATIVE_SESSION_UNVERIFIED"
	default:
		return "TARGET_PREFLIGHT_FAILED"
	}
}

// transitionDetail words a failure for the user. An account move keeps its
// mode, so the shared texts about interfaces, and the "Cancel request and
// switch" action the account switch does not offer, are replaced.
func transitionDetail(transition domain.SessionInterfaceTransition, code, detail string) string {
	if !transition.AccountMove() {
		return detail
	}
	switch code {
	case "DRAIN_QUIESCENCE_UNVERIFIED":
		return "Orchestrator could not confirm that the terminal was idle, so the agent stays on its current account. Try again when it is idle."
	case "DRAIN_DECISION_PENDING":
		return "The agent is waiting for an answer in the terminal, so it stays on its current account. Answer it, then try again."
	case "TRANSITION_CANCELLED":
		return "The account switch was cancelled. The agent stays on its current account."
	case "SESSION_CHANGED":
		return "The session changed before the account switch could start. Try again."
	}
	return detail
}

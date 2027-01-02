package domain

import "time"

// SessionInterfaceTransitionPolicy decides what AO does with work already in
// flight when moving a live session between its terminal and Chat controllers.
type SessionInterfaceTransitionPolicy string

const (
	// SessionInterfaceTransitionDrain stops accepting new source-controller work
	// and waits for the current turn (and already queued Chat turns) to finish.
	SessionInterfaceTransitionDrain SessionInterfaceTransitionPolicy = "drain"
	// SessionInterfaceTransitionInterrupt explicitly cancels the current turn and
	// queued Chat turns before the source controller is stopped.
	SessionInterfaceTransitionInterrupt SessionInterfaceTransitionPolicy = "interrupt"
)

// Valid reports whether the policy is one the transition coordinator knows.
func (p SessionInterfaceTransitionPolicy) Valid() bool {
	return p == SessionInterfaceTransitionDrain || p == SessionInterfaceTransitionInterrupt
}

// SessionInterfaceTransitionHistoryPolicy scopes an explicit recovery choice.
// Provider history may replace only legacy/untrusted hook text; it never waives
// a trusted current-turn checkpoint, AO's projected high-water mark, or native
// conversation identity.
type SessionInterfaceTransitionHistoryPolicy string

// Session interface-transition history policies.
const (
	SessionInterfaceTransitionHistoryStrict   SessionInterfaceTransitionHistoryPolicy = "strict"
	SessionInterfaceTransitionHistoryProvider SessionInterfaceTransitionHistoryPolicy = "provider_history"
)

// Valid reports whether the history policy is supported by the transition
// coordinator.
func (p SessionInterfaceTransitionHistoryPolicy) Valid() bool {
	return p == SessionInterfaceTransitionHistoryStrict || p == SessionInterfaceTransitionHistoryProvider
}

// SessionInterfaceTransitionPhase is the durable checkpoint of one controller
// handoff. External process work cannot share a SQLite transaction, so these
// phases make the operation recoverable and visible to every client.
type SessionInterfaceTransitionPhase string

const (
	// SessionInterfaceTransitionRequested is the durable row before work starts.
	SessionInterfaceTransitionRequested SessionInterfaceTransitionPhase = "requested"
	// SessionInterfaceTransitionPreflighting validates source and target controllers.
	SessionInterfaceTransitionPreflighting SessionInterfaceTransitionPhase = "preflighting"
	// SessionInterfaceTransitionDraining waits for source-side in-flight work.
	SessionInterfaceTransitionDraining SessionInterfaceTransitionPhase = "draining"
	// SessionInterfaceTransitionSourceStopping records that the source controller is stopping.
	SessionInterfaceTransitionSourceStopping SessionInterfaceTransitionPhase = "source_stopping"
	// SessionInterfaceTransitionSourceStopped records that the source controller stopped.
	SessionInterfaceTransitionSourceStopped SessionInterfaceTransitionPhase = "source_stopped"
	// SessionInterfaceTransitionTargetStarting records that the target controller is starting.
	SessionInterfaceTransitionTargetStarting SessionInterfaceTransitionPhase = "target_starting"
	// SessionInterfaceTransitionActivating commits the target controller as active.
	SessionInterfaceTransitionActivating SessionInterfaceTransitionPhase = "activating"
	// SessionInterfaceTransitionCompleted is a successful terminal transition state.
	SessionInterfaceTransitionCompleted SessionInterfaceTransitionPhase = "completed"
	// SessionInterfaceTransitionFailed is a failed terminal transition state.
	SessionInterfaceTransitionFailed SessionInterfaceTransitionPhase = "failed"
	// SessionInterfaceTransitionCancelled is a user-cancelled terminal transition state.
	SessionInterfaceTransitionCancelled SessionInterfaceTransitionPhase = "cancelled"
	// SessionInterfaceTransitionRecovery marks a transition that either needs
	// reconciliation or was closed during daemon-start reconciliation. ErrorCode
	// distinguishes those outcomes; the terminal row remains durable diagnostics.
	SessionInterfaceTransitionRecovery SessionInterfaceTransitionPhase = "recovery_required"
)

// Terminal reports whether no transition worker may continue this row.
func (p SessionInterfaceTransitionPhase) Terminal() bool {
	switch p {
	case SessionInterfaceTransitionCompleted,
		SessionInterfaceTransitionFailed,
		SessionInterfaceTransitionCancelled,
		SessionInterfaceTransitionRecovery:
		return true
	default:
		return false
	}
}

// SessionInterfaceTransitionDegradedIdentityReset marks a handoff that gave up
// its strict native-history transfer and started the target fresh because the
// installed harness adapter never declared a compatible TUI+Chat identity pair.
const SessionInterfaceTransitionDegradedIdentityReset = "identity-reset"

// SessionInterfaceTransitionBoundaryMessageID is the outbox client message id
// of a degraded handoff's boundary notice. The notice is a timeline row for the
// user, not input for the agent, so delivery recognizes it by this id and
// records it instead of sending it.
func SessionInterfaceTransitionBoundaryMessageID(transitionID string) string {
	return "interface-transition:" + transitionID + ":context-boundary"
}

// OrchestratorMoveNoteKind says why an orchestrator's agent gets a hidden note first in the chat it moved to.
type OrchestratorMoveNoteKind string

// The move stopped a task, or closed a question the user had not answered.
const (
	OrchestratorMoveContinues OrchestratorMoveNoteKind = "continue"
	OrchestratorMoveAsksAgain OrchestratorMoveNoteKind = "ask"
)

// OrchestratorGreetingMessagePrefix starts the client message id of the notes that have an orchestrator write first.
// The chat hides them, so its reply is what the user sees.
const OrchestratorGreetingMessagePrefix = "orchestrator-greeting:"

// OrchestratorMoveNoteMessageID is the client message id of a move's note. Clients read the kind from it.
func OrchestratorMoveNoteMessageID(kind OrchestratorMoveNoteKind, moveID string) string {
	return OrchestratorGreetingMessagePrefix + string(kind) + ":" + moveID
}

// SessionInterfaceTransition is the durable controller-handoff record, for a
// move between interfaces or between provider accounts. The session row (and
// its account binding) remains the authority for what is committed; this row
// explains an in-progress gap where the old controller has stopped and the new
// one is not ready yet.
type SessionInterfaceTransition struct {
	ID                   string                                  `json:"id"`
	SessionID            SessionID                               `json:"sessionId"`
	SourceMode           SessionMode                             `json:"sourceMode" enum:"chat,tui"`
	TargetMode           SessionMode                             `json:"targetMode" enum:"chat,tui"`
	Policy               SessionInterfaceTransitionPolicy        `json:"policy" enum:"drain,interrupt"`
	HistoryPolicy        SessionInterfaceTransitionHistoryPolicy `json:"historyPolicy" enum:"strict,provider_history"`
	Phase                SessionInterfaceTransitionPhase         `json:"phase" enum:"requested,preflighting,draining,source_stopping,source_stopped,target_starting,activating,completed,failed,cancelled,recovery_required"`
	NativeConversationID string                                  `json:"nativeConversationId,omitempty"`
	// SourceAccountID and TargetAccountID are set when the handoff moves the
	// agent to another provider account; the mode then stays the same.
	SourceAccountID string `json:"sourceAccountId,omitempty"`
	TargetAccountID string `json:"targetAccountId,omitempty"`
	// ResumeTurnID is the usage-limited turn an account move's caller resumes on
	// the new account. It is cleared once nothing is left to resume.
	ResumeTurnID string `json:"-"`
	// ResumeHarness is the agent that turn is resumed on: two agents can share an account.
	ResumeHarness AgentHarness `json:"-"`
	// DegradedKind records a handoff that completed by starting the target
	// fresh instead of transferring native history. "identity-reset" marks a
	// harness whose installed adapter never declared a compatible TUI+Chat
	// identity pair, so the target conversation intentionally starts empty and
	// the native history stays with the source interface.
	DegradedKind         string    `json:"degradedKind,omitempty"`
	ErrorCode            string    `json:"errorCode,omitempty"`
	ErrorDetail          string    `json:"errorDetail,omitempty"`
	CreatedAt            time.Time `json:"createdAt"`
	UpdatedAt            time.Time `json:"updatedAt"`
	CompletedAt          time.Time `json:"completedAt,omitempty"`
	NoticeAcknowledgedAt time.Time `json:"noticeAcknowledgedAt,omitempty"`
}

// Active reports whether this row still owns the session's handoff gate.
func (t SessionInterfaceTransition) Active() bool { return !t.Phase.Terminal() }

// AccountMove reports a handoff to another provider account in the same mode.
func (t SessionInterfaceTransition) AccountMove() bool { return t.TargetAccountID != "" }

// AccountMoveAwaitsTarget reports an account move whose old agent stopped and whose new one has not taken over.
func (t SessionInterfaceTransition) AccountMoveAwaitsTarget() bool {
	if !t.AccountMove() {
		return false
	}
	switch t.Phase {
	case SessionInterfaceTransitionSourceStopped,
		SessionInterfaceTransitionTargetStarting,
		SessionInterfaceTransitionActivating:
		return true
	default:
		return false
	}
}

// SessionInterfaceTransitionMessage is an automation/lifecycle message held
// while neither controller is allowed to accept work.
type SessionInterfaceTransitionMessage struct {
	SenderSessionID string     `json:"senderSessionId,omitempty"`
	SenderName      string     `json:"senderName,omitempty"`
	SenderHost      SenderHost `json:"senderHost,omitzero"`
	AuthoredByUser  bool       `json:"authoredByUser,omitempty"`
	ID              int64      `json:"id"`
	TransitionID    string     `json:"transitionId"`
	ClientMessageID string     `json:"clientMessageId"`
	Message         string     `json:"message"`
	CreatedAt       time.Time  `json:"createdAt"`
	DeliveredAt     time.Time  `json:"deliveredAt,omitempty"`
}

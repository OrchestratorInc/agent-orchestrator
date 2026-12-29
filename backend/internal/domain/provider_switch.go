package domain

import "github.com/aoagents/agent-orchestrator/backend/internal/errors"

// ProviderSwitchMaxBootstrapChars is the hard upper bound for the text sent to
// a target provider during a handoff.
const ProviderSwitchMaxBootstrapChars = 32_000

// ProviderSwitchRefusalKind is a stable reason a provider switch was not
// admitted. The HTTP layer maps it to a status and an error code.
type ProviderSwitchRefusalKind string

// The reasons a switch is refused.
const (
	ProviderSwitchRefusalBusy               ProviderSwitchRefusalKind = "busy"
	ProviderSwitchRefusalPendingInteraction ProviderSwitchRefusalKind = "pending_interaction"
	ProviderSwitchRefusalUnsupported        ProviderSwitchRefusalKind = "unsupported"
	ProviderSwitchRefusalUnavailable        ProviderSwitchRefusalKind = "unavailable"
	ProviderSwitchRefusalRecoveryRequired   ProviderSwitchRefusalKind = "recovery_required"
	ProviderSwitchRefusalAlreadyActive      ProviderSwitchRefusalKind = "already_active"
)

// ProviderSwitchResult is what a completed switch did on the way.
type ProviderSwitchResult struct {
	StoppedTurn     bool
	CancelledQueued int
	FailedApprovals bool
	SettingsUpdated bool
	Warnings        []string
}

// ProviderSwitchState describes the active chat when a switch-and-send succeeds.
// A duplicate delivery can report a different agent from the one in the request.
type ProviderSwitchState struct {
	Harness        AgentHarness `json:"harness"`
	ConversationID string       `json:"conversationId"`
	ActiveBranchID string       `json:"activeBranchId,omitempty"`
	LatestSequence int64        `json:"latestSequence"`
}

// ProviderSwitchRequest is what a switch to another provider asks for.
type ProviderSwitchRequest struct {
	TargetHarness  AgentHarness
	IdempotencyKey string
	ResetContext   bool
	// Model and Effort are what the target starts on. Empty keeps its default.
	Model  string
	Effort string
	// FastMode starts the target on its faster tier, where its model has one.
	FastMode bool
	// PermissionMode is the mode the user picked for the target. Empty keeps
	// the chat's. A mode the target cannot run in gives way to its strictest.
	PermissionMode PermissionMode
	// PickedByPerson says a person, not an agent, sent PermissionMode. Only then does it raise a session that started in ask mode.
	PickedByPerson bool
	// Ultracode and AutoCompactWindow are Claude Code launch choices for a
	// terminal target. See AgentLaunchOptions.
	Ultracode         bool
	AutoCompactWindow string
	Force             bool
	// KeepQueue preserves queued messages across a forced branch handoff when
	// switching agents mid-turn during switch-and-continue.
	KeepQueue bool
	// QueueWhenBusy lets a switch sent with a message wait for the agent that is
	// still working: the message queues, and the switch runs when its turn comes.
	QueueWhenBusy bool
	// ResumeTurnID names the usage-limited turn the user is resuming on the target.
	// That turn failed, so the handoff note would leave its request out; naming it
	// hands the request over, for the message sent with the switch to carry on with.
	// It must still be the chat's latest turn. Empty hands over nothing extra.
	ResumeTurnID string
	// HandoffNote is the note the target provider starts with. The switch
	// front door builds it; it is never accepted from a client.
	HandoffNote string
	// QueuedTurnID names the queued message this switch runs for. The switch is
	// refused unless that message is still next in the queue. It is never
	// accepted from a client.
	QueuedTurnID string
}

// ChatProviderSwitch is an internal launch reservation. The source controller
// is fenced before the target starts; Start uses this proof to reuse the same
// AO conversation while creating a fresh provider branch.
type ChatProviderSwitch struct {
	ConversationID string
	SourceBranchID string
	SourceSequence int64
	Bootstrap      string
	ResetContext   bool
	// AutoCompactWindow is the auto-compaction the target starts with: Claude Code's window, or OpenCode's "off".
	AutoCompactWindow string
	// KeepQueue says the chat's queued messages are waiting on a failed turn's queue
	// hold, not on the source agent's work, so the start carries them over to the
	// target instead of settling them as work a stopped controller left behind.
	KeepQueue bool
	// PersonPickedMode says a person picked the target's mode; the switch's commit records it as the session's limit.
	PersonPickedMode bool
}

// ErrProviderAlreadyActive is the cause of a switch to the agent already running.
var ErrProviderAlreadyActive = errors.New("target provider is already active")

// ProviderSwitchError crosses the Chat/TUI dispatch boundary without coupling
// the session manager to either transport controller.
type ProviderSwitchError struct {
	Kind   ProviderSwitchRefusalKind
	Detail string
	Cause  error
}

func (e *ProviderSwitchError) Error() string { return e.Detail }
func (e *ProviderSwitchError) Unwrap() error { return e.Cause }

package ports

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Steering: guidance delivered INTO a turn that is already running.
//
// This is not interrupt-then-resend. An interrupt throws away the turn — its
// reasoning, its half-finished tool calls, the command it has running — and the
// resend starts the work over from a cold start. A steer leaves all of it in place
// and adds the user's correction to the same turn, so the agent keeps its context
// and decides for itself what to abandon. For a user who realizes mid-turn that
// they asked for the wrong thing, that difference is the whole feature.
//
// Optional, like every other capability that not all providers have: a driver that
// cannot do it does not implement ChatSteerer or does not report
// ChatCapabilitySteer, and AO hides the affordance rather than offering a control
// that fails.

// ChatSteerer is implemented by drivers whose provider accepts guidance into a
// running turn.
//
// providerTurnID is a precondition, not a hint: the caller names the turn it
// believes is in flight, and a driver must fail rather than redirect the guidance
// if the provider disagrees. Silently steering a different turn would put the
// user's correction on work they were not looking at.
//
// The returned ref is the turn that absorbed the guidance. Against Codex
// 0.146.0 that is the same turn id, but it is returned rather than assumed: a
// provider that answered with a new turn would otherwise leave AO attributing the
// steer to the wrong one.
type ChatSteerer interface {
	Steer(ctx context.Context, providerTurnID string, msg ChatUserMessage) (ChatTurnRef, error)
}

// ChatSteerWithdrawer is implemented by drivers whose Steer can wait for the
// agent to collect guidance. A Steer holds the Chat controller's dispatch lock,
// so Stop calls WithdrawPendingSteers first, and a waiting Steer returns
// ErrChatTurnNotSteerable at once instead of holding Stop back. Guidance the
// agent has already taken is not affected.
//
// A driver may also refuse later steers for the running turn until Stop ends
// it. The returned restore then gives steering back to the turn this call
// withdrew it from, and Stop calls it when it did not stop the turn after all.
// Restoring is bound to that turn: a late restore never lifts a later turn's
// Stop. restore may be nil, and calling it more than once has no further
// effect.
type ChatSteerWithdrawer interface {
	WithdrawPendingSteers() (restore func())
}

// ChatTurnSteerWithdrawer withdraws steers only while providerTurnID is still
// the running turn, checked and withdrawn in one step. A Stop aimed at a named
// turn uses it: if that turn already ended and the next one started, the next
// turn's waiting steers are left alone, since settling them cannot be undone.
// restore is nil when nothing was withdrawn.
type ChatTurnSteerWithdrawer interface {
	WithdrawPendingSteersFor(providerTurnID string) (restore func())
}

// Errors a ChatSteerer returns. Both are ordinary outcomes rather than failures,
// and they are distinct because the advice a client should give differs: one means
// "send this as a new message instead", the other means "wait, then try again".
var (
	// ErrChatNoSteerableTurn means there is no turn in flight for the guidance to
	// join, or the named turn is no longer the active one.
	//
	// Deliberately not ErrChatNoActiveTurn: that sentinel is documented as an
	// interrupt finding nothing to cancel, and reads back to the user as a message
	// about stopping the agent. It is also reachable at a moment interrupt never
	// sees — Codex refuses a steer for a turn it has accepted but not yet
	// announced, so this fires in the window between turn/start returning and the
	// turn actually starting.
	ErrChatNoSteerableTurn = errors.New("no active turn to steer")
	// ErrChatTurnNotSteerable means a turn IS running but its kind cannot absorb
	// guidance. Codex refuses a compaction or a review turn this way: those are
	// machine-driven turns with no room for a user's correction.
	ErrChatTurnNotSteerable = errors.New("the running turn cannot be steered")
	// ErrChatSteerContentUnsupported means the driver cannot deliver every prompt
	// block supplied for this steer. Drivers must reject before sending rather than
	// silently dropping attachments.
	ErrChatSteerContentUnsupported = errors.New("steer content is unsupported")
)

// SteerContinuation follows steer text for agents that get it as a bare user
// message (Codex turn/steer, Antigravity's steer prompt): without it they answer
// the guidance and end the turn, leaving the interrupted task undone. Claude
// Code frames injected guidance itself, so Claude steers go without it. AO
// Cloud's worker sends the same text; keep the two equal.
const SteerContinuation = "\n\n(This message arrived while you were working. Handle it, then continue the task you were working on from where you left off, unless it tells you to stop or change course. Do not redo work you already finished.)"

// WithSteerContinuation is text as an agent that needs SteerContinuation gets it.
func WithSteerContinuation(text string) string { return text + SteerContinuation }

// WithoutSteerContinuation is the text a person steered, read back from an
// agent's history.
func WithoutSteerContinuation(text string) string {
	return strings.TrimSuffix(text, SteerContinuation)
}

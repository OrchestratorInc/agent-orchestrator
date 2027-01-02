package chat

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// SetNativeHistoryLoadAttemptLimit shortens the per-attempt provider load bound
// for tests and returns a restore function.
func SetNativeHistoryLoadAttemptLimit(limit time.Duration) (restore func()) {
	previous := nativeHistoryLoadAttemptLimit
	nativeHistoryLoadAttemptLimit = limit
	return func() { nativeHistoryLoadAttemptLimit = previous }
}

// SetRenderMeasureTimeout shortens how long publishing waits for heights, for
// tests, and returns a restore function.
func SetRenderMeasureTimeout(timeout time.Duration) (restore func()) {
	previous := renderMeasureTimeout
	renderMeasureTimeout = timeout
	return func() { renderMeasureTimeout = previous }
}

// SettleEvents waits until the projector finished every provider event it
// already took, including the work it does after a projection commits.
func (c *Controller) SettleEvents(ctx context.Context) { c.flushDeltas(ctx) }

// ControllerBusy reports whether the session's controller still holds a turn,
// which a stored turn state can read as finished before.
func (s *Service) ControllerBusy(id domain.SessionID) bool {
	c, err := s.Controller(id)
	return err == nil && c.busy()
}

// WaitRenderMeasures waits for the background measures PublishRender started.
func (s *Service) WaitRenderMeasures() { s.renderMeasures.Wait() }

// SetDeltaFlushInterval changes how long streamed deltas may wait to be batched
// for controllers started afterwards, and returns a restore function. Zero writes
// every delta on its own, the way the projector worked before batching.
func SetDeltaFlushInterval(interval time.Duration) (restore func()) {
	previous := deltaFlushInterval
	deltaFlushInterval = interval
	return func() { deltaFlushInterval = previous }
}

// DeltaRunMaxBytes is the most delta text one batched write carries.
const DeltaRunMaxBytes = deltaRunMaxBytes

// SetChatWakeLimit shortens one wake attempt for tests and returns a restore
// function.
func SetChatWakeLimit(limit time.Duration) (restore func()) {
	previous := chatWakeLimit
	chatWakeLimit = limit
	return func() { chatWakeLimit = previous }
}

func SetForcedHandoffInterruptLimit(limit time.Duration) (restore func()) {
	previous := forcedHandoffInterruptLimit
	forcedHandoffInterruptLimit = limit
	return func() { forcedHandoffInterruptLimit = previous }
}

func SetEndpointRefreshTimeout(timeout time.Duration) (restore func()) {
	previous := endpointRefreshTimeout
	endpointRefreshTimeout = timeout
	return func() { endpointRefreshTimeout = previous }
}

// ContinuedRequest and HasAttachments expose what a resumed request is read from.
var (
	ContinuedRequest = continuedRequest
	HasAttachments   = hasAttachments
)

// HeldQueueMayStay exposes the cold provider switch's read of whether the chat's
// queued messages wait on a failed turn and so go on with the chat.
func (s *Service) HeldQueueMayStay(ctx context.Context, conversationID string) (bool, error) {
	return s.heldQueueMayStay(ctx, conversationID)
}

// SetWriteSnapshotRefs overrides snapshot ref writing for tests and returns a restore function.
func SetWriteSnapshotRefs(fn func(context.Context, string, string, ...string) error) (restore func()) {
	previous := writeSnapshotRefs
	writeSnapshotRefs = fn
	return func() { writeSnapshotRefs = previous }
}

// SetPromptWakeRetryDelaysForTest shortens the waits between starts on a new prompt.
func SetPromptWakeRetryDelaysForTest(delays ...time.Duration) (restore func()) {
	previous := promptWakeRetryDelays
	promptWakeRetryDelays = delays
	return func() { promptWakeRetryDelays = previous }
}

// QueuedSwitchDeferred reports when the drain has reached the cleanup barrier.
func (c *Controller) QueuedSwitchDeferred() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.queuedSwitchDeferred
}

// HoldProviderSwitch keeps a session's agent switches waiting until it is released.
func (s *Service) HoldProviderSwitch(id domain.SessionID) (release func(), err error) {
	return s.lockProviderSwitch(context.Background(), id)
}

// SetUserHold shortens how long one tool call may keep the user's message from the agent.
func (c *Controller) SetUserHold(limit time.Duration) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	c.userHold = limit
}

// ExpireComposerDraft runs the expiry of composerID's current draft report now.
func (s *Service) ExpireComposerDraft(id domain.SessionID, composerID string) {
	s.draftMu.Lock()
	gen := s.drafts[id][composerID].gen
	s.draftMu.Unlock()
	s.expireComposerDraft(id, composerID, gen)
}

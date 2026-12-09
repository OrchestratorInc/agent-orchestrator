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

// TakeOverScheduledResume is the provider switch's takeover of a scheduled
// usage-limit resume.
func (s *Service) TakeOverScheduledResume(ctx context.Context, id domain.SessionID, turnID string) (func(restore bool), error) {
	return s.takeOverScheduledResume(ctx, id, turnID)
}

// SettleEvents waits until the projector finished every provider event it
// already took, including the work it does after a projection commits.
func (c *Controller) SettleEvents(ctx context.Context) { c.flushDeltas(ctx) }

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

func SetForcedHandoffInterruptLimit(limit time.Duration) (restore func()) {
	previous := forcedHandoffInterruptLimit
	forcedHandoffInterruptLimit = limit
	return func() { forcedHandoffInterruptLimit = previous }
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

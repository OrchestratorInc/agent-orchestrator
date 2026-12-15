package chat

import (
	"context"
	"time"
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

// ContinuedRequest and HasAttachments expose what a resumed request is read from.
var (
	ContinuedRequest = continuedRequest
	HasAttachments   = hasAttachments
)

// FileSnapshotCooldown is how long turn snapshots pause after one runs out of time.
const FileSnapshotCooldown = fileSnapshotCooldown

// SetFileSnapshotBudget shortens the per-turn snapshot budget for tests and
// returns a restore function.
func SetFileSnapshotBudget(budget time.Duration) (restore func()) {
	previous := fileSnapshotBudget
	fileSnapshotBudget = budget
	return func() { fileSnapshotBudget = previous }
}

// SetFileSnapshotCapture replaces the git snapshot capture for tests and returns
// a restore function.
func SetFileSnapshotCapture(capture func(ctx context.Context, dir string, refs ...string) error) (restore func()) {
	previous := captureFileSnapshot
	captureFileSnapshot = capture
	return func() { captureFileSnapshot = previous }
}

// SlowDispatchAttrs exposes what a slow dispatch logs, nil under the threshold.
var SlowDispatchAttrs = slowDispatchAttrs

// HeldQueueMayStay exposes the cold provider switch's read of whether the chat's
// queued messages wait on a failed turn and so go on with the chat.
func (s *Service) HeldQueueMayStay(ctx context.Context, conversationID string) (bool, error) {
	return s.heldQueueMayStay(ctx, conversationID)
}

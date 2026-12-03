package chat

import "time"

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

// SetIdleCompactionAfterFunc replaces the idle compaction timer for tests and
// returns a restore function.
func SetIdleCompactionAfterFunc(afterFunc func(time.Duration, func()) func() bool) (restore func()) {
	previous := idleCompactionAfterFunc
	idleCompactionAfterFunc = afterFunc
	return func() { idleCompactionAfterFunc = previous }
}

// IdleCompactionArmed reports an armed idle compaction whose deadline has not lapsed.
func (c *Controller) IdleCompactionArmed(now time.Time) bool { return c.idleCompactionArmed(now) }

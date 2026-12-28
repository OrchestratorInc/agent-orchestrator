package chatqueue

import "time"

// ReleaseQueueAfterTurn holds waiting work after the first failure or explicit stop.
func ReleaseQueueAfterTurn(state string, stoppedInternally, promptStalled bool) bool {
	return state == "completed" || state == "interrupted" && stoppedInternally || promptStalled
}

// UsageResumeDue requires consent, a known reset and verification of the current account.
func UsageResumeDue(enabled bool, reset *time.Time, requiresVerification bool, now time.Time) bool {
	return enabled && reset != nil && !requiresVerification && !reset.After(now)
}

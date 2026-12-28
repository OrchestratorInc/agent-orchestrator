package chatflow

import (
	"crypto/sha256"
	"fmt"
	"time"
)

// PayloadHash identifies the request before delivery adds provider context.
func PayloadHash(payload []byte) string { return fmt.Sprintf("%x", sha256.Sum256(payload)) }

// DuplicateMatches preserves legacy receipts without weakening hashed identities.
func DuplicateMatches(stored, requested string, legacyMatches bool) bool {
	if stored == "" {
		return legacyMatches
	}
	return stored == requested
}

// BatchEntry contains the boundaries that decide which waiting messages run together.
type BatchEntry struct{ Boundary, UserSent, Resumed bool }

// QueuePriority puts the user's messages before resumed requests and background input.
func QueuePriority(userSent, resumed bool) int {
	if userSent {
		return 0
	}
	if resumed {
		return 1
	}
	return 2
}

// ClaimQueuedAllowed keeps waiting work behind a hold or an occupied controller.
func ClaimQueuedAllowed(held, busy, paused bool) bool { return !held && !busy && !paused }

// BatchSize keeps the first message and stops before a different delivery group.
func BatchSize(queue []BatchEntry, userFirst bool) int {
	if len(queue) == 0 {
		return 0
	}
	if userFirst && queue[0].Resumed {
		return 1
	}
	n := 1
	for n < len(queue) && !queue[n].Boundary && (!userFirst || !queue[0].UserSent || queue[n].UserSent) {
		n++
	}
	return n
}

// ReleaseQueueAfterTurn holds waiting work after the first failure or explicit stop.
func ReleaseQueueAfterTurn(state string, stoppedInternally, promptStalled bool) bool {
	return state == "completed" || state == "interrupted" && stoppedInternally || promptStalled
}

// RetrySourceEligible excludes successful, stopped and rolled-back turns.
func RetrySourceEligible(state string, rolledBack bool) bool { return state == "failed" && !rolledBack }

// RetryDecision identifies the first refusal of a durable retry prompt.
type RetryDecision uint8

// RetryAllowed and the refusals preserve retry validation precedence.
const (
	RetryAllowed RetryDecision = iota
	RetryStaleBranch
	RetryNotAuthored
	RetryUncertain
)

// RetryPromptDecision refuses abandoned history and unacknowledged dispatches.
func RetryPromptDecision(active bool, origin string, delivered bool) RetryDecision {
	switch {
	case !active:
		return RetryStaleBranch
	case origin != "human" && origin != "automation":
		return RetryNotAuthored
	case !delivered:
		return RetryUncertain
	default:
		return RetryAllowed
	}
}

// UsageResumeDue requires consent, a known reset and verification of the current account.
func UsageResumeDue(enabled bool, reset *time.Time, requiresVerification bool, now time.Time) bool {
	return enabled && reset != nil && !requiresVerification && !reset.After(now)
}

// SteerDisposition decides whether a reserved queued message was delivered, released or held.
type SteerDisposition uint8

// SteerDelivered, SteerReleased and SteerHeld preserve delivery uncertainty.
const (
	SteerDelivered SteerDisposition = iota
	SteerReleased
	SteerHeld
)

// SteerResult never releases a message whose delivery may have succeeded.
func SteerResult(accepted, definitelyRefused bool) SteerDisposition {
	if accepted {
		return SteerDelivered
	}
	if definitelyRefused {
		return SteerReleased
	}
	return SteerHeld
}

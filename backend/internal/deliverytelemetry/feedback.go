package deliverytelemetry

import (
	"context"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// Kinds of SCM feedback AO relays to a worker, reported as feedback_kind.
const (
	FeedbackCIFailed         = "ci_failed"
	FeedbackReviewComment    = "review_comment"
	FeedbackChangesRequested = "changes_requested"
	FeedbackMergeConflict    = "merge_conflict"
)

// Feedback is one SCM feedback message AO sent to a worker, with the times
// that bound its latency. A zero time is unknown and its spans are omitted.
type Feedback struct {
	// Kind is one of the Feedback* kinds.
	Kind string
	// Trigger is what made the observer read the PR (ports.SCMTrigger*).
	Trigger string
	// EventAt is when the event happened on the provider: the check finished,
	// the comment was written, the review was submitted. Zero for a merge
	// conflict, which providers do not timestamp.
	EventAt time.Time
	// ObservedAt is when AO first read the event from the provider.
	ObservedAt time.Time
	// HeldSince is when the message was first due but held back, because the
	// agent was busy or the session was waiting on the user.
	HeldSince time.Time
	// HoldReason says why it was held; set with HeldSince.
	HoldReason string
	// SentAt is when the message was written to the agent (or queued in Chat).
	SentAt time.Time
}

// FeedbackDelivered reports ao.pr_feedback.delivered: how long after an event
// happened on the provider AO delivered it to the worker, and where that time
// went (polling, holds, AO itself). Times only: never a URL, repo or text.
func (r *Recorder) FeedbackDelivered(ctx context.Context, rec domain.SessionRecord, f Feedback) {
	if !r.enabled() || rec.ID == "" || f.Kind == "" {
		return
	}
	payload := map[string]any{
		"feedback_kind": f.Kind,
		"harness":       string(rec.Harness),
		"mode":          string(domain.NormalizeSessionMode(rec.Mode)),
		"trigger":       f.Trigger,
	}
	if f.Trigger == "" {
		payload["trigger"] = "other"
	}
	skew := false
	span := func(key string, from, to time.Time) {
		if from.IsZero() || to.IsZero() {
			return
		}
		ms := to.Sub(from).Milliseconds()
		if ms < 0 {
			// Provider and local clocks disagree; report 0 and flag it rather
			// than a negative latency.
			skew, ms = true, 0
		}
		payload[key] = ms
	}
	span("event_to_delivered_ms", f.EventAt, f.SentAt)
	span("event_to_observed_ms", f.EventAt, f.ObservedAt)
	span("observed_to_sent_ms", f.ObservedAt, f.SentAt)
	if !f.HeldSince.IsZero() {
		span("held_ms", f.HeldSince, f.SentAt)
		payload["hold_reason"] = f.HoldReason
	}
	if skew {
		payload["clock_skew_suspect"] = true
	}
	r.emitGrouped(ctx, "ao.pr_feedback.delivered", rec, payload)
}

// FeedbackPickedUp reports ao.pr_feedback.picked_up: how long a feedback
// message AO handed to a Chat session waited before the agent started a turn
// with it. Chat only: a terminal pane write has no acceptance signal.
func (r *Recorder) FeedbackPickedUp(ctx context.Context, rec domain.SessionRecord, kind string, handedOffAt, pickedUpAt time.Time) {
	if !r.enabled() || rec.ID == "" || kind == "" {
		return
	}
	r.emitGrouped(ctx, "ao.pr_feedback.picked_up", rec, map[string]any{
		"feedback_kind": kind,
		"harness":       string(rec.Harness),
		"pickup_ms":     nonNegative(pickedUpAt.Sub(handedOffAt).Milliseconds()),
	})
}

// emitGrouped stamps the usage grouping IDs under a bounded read context and
// emits, like SessionEnded.
func (r *Recorder) emitGrouped(ctx context.Context, name string, rec domain.SessionRecord, payload map[string]any) {
	readCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	r.stampUsageGrouping(readCtx, rec, payload)
	r.emit(ctx, name, rec, payload)
}

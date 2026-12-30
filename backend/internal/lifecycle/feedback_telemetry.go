package lifecycle

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionguard"
)

// feedbackFacts are the latency facts of one SCM feedback nudge, carried from
// the observation that built it to the send. A zero kind means the nudge is not
// SCM feedback (a tracker bot relay) and reports nothing.
type feedbackFacts struct {
	kind       string
	eventAt    time.Time
	observedAt time.Time
	trigger    string
}

// with returns the observation facts f for one nudge kind and event time.
func (f feedbackFacts) with(kind string, eventAt time.Time) feedbackFacts {
	f.kind, f.eventAt = kind, eventAt
	return f
}

// feedbackHold is the first time a nudge's current signature was due but held.
type feedbackHold struct {
	sig        string
	since      time.Time
	observedAt time.Time
	reason     string
}

// feedbackPickup is a feedback message handed to a Chat session, waiting for
// the turn that carries it to start.
type feedbackPickup struct {
	rec         domain.SessionRecord
	kind        string
	handedOffAt time.Time
}

// feedbackTrackMax bounds each map below.
// ponytail: memory only and capped; a restart or a full map under-reports holds
// and pickups (never invents them). Persist them if those gaps matter.
const feedbackTrackMax = 1024

// feedbackPickupTTL drops a handed-off message whose turn never started (a
// duplicate send the Chat ignored, or a session that ended).
const feedbackPickupTTL = 24 * time.Hour

// feedbackTelemetry tracks the in-memory timing behind ao.pr_feedback.delivered
// and ao.pr_feedback.picked_up. The zero value is ready to use.
type feedbackTelemetry struct {
	mu      sync.Mutex
	held    map[string]feedbackHold   // nudge key
	pickups map[string]feedbackPickup // Chat client message id
}

// hold records that key's sig was due but not sent. The first hold of a
// signature wins, so held_ms spans the whole wait.
func (t *feedbackTelemetry) hold(key, sig, reason string, now, observedAt time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if prev, ok := t.held[key]; ok && prev.sig == sig {
		return
	}
	if t.held == nil {
		t.held = map[string]feedbackHold{}
	}
	if _, ok := t.held[key]; !ok && len(t.held) >= feedbackTrackMax {
		return
	}
	t.held[key] = feedbackHold{sig: sig, since: now, observedAt: observedAt, reason: reason}
}

// pruneHolds forgets prURL's holds whose nudge (key and signature) is not in
// current, the nudges the latest observation of the PR produced. keep names a
// key whose hold survives anyway because its condition has not definitively
// ended (a conflict under inconclusive mergeability); "" keeps none.
func (t *feedbackTelemetry) pruneHolds(prURL string, current []pendingNudge, keep string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.held) == 0 {
		return
	}
	live := make(map[string]string, len(current))
	for _, n := range current {
		live[n.key] = n.sig
	}
	for key, h := range t.held {
		if key == keep {
			continue
		}
		if sig, ok := live[key]; reactionKeyTargetsPR(key, prURL) && (!ok || sig != h.sig) {
			delete(t.held, key)
		}
	}
}

// takeHold returns and forgets key's hold when it is for sig.
func (t *feedbackTelemetry) takeHold(key, sig string) (feedbackHold, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	h, ok := t.held[key]
	if !ok {
		return feedbackHold{}, false
	}
	delete(t.held, key)
	return h, h.sig == sig
}

func (t *feedbackTelemetry) handOff(clientID string, p feedbackPickup) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.pickups == nil {
		t.pickups = map[string]feedbackPickup{}
	}
	if len(t.pickups) >= feedbackTrackMax {
		for id, old := range t.pickups {
			if p.handedOffAt.Sub(old.handedOffAt) > feedbackPickupTTL {
				delete(t.pickups, id)
			}
		}
		if len(t.pickups) >= feedbackTrackMax {
			return
		}
	}
	t.pickups[clientID] = p
}

func (t *feedbackTelemetry) takePickup(clientID string) (feedbackPickup, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	p, ok := t.pickups[clientID]
	delete(t.pickups, clientID)
	return p, ok
}

// scmFeedbackClientID is the Chat client message id of one SCM feedback send,
// so a Chat session can report when the turn carrying it started. It is unique
// per send, never stable: Chat drops a message whose id it already holds, and
// these nudges rely on sendOnce, not Chat, for dedup, so a retry after a failed
// write or a re-armed merge conflict must not look like a duplicate. Terminal
// sessions ignore it.
func scmFeedbackClientID() string {
	return domain.SCMFeedbackClientIDPrefix + uuid.NewString()
}

// holdReason maps a suppressed send to hold_reason.
func holdReason(outcome sessionguard.Outcome) string {
	return strings.TrimPrefix(outcome.String(), "suppressed_")
}

// recordHold notes a due feedback nudge that was not sent.
func (m *Manager) recordHold(key, sig, reason string, f feedbackFacts) {
	if m.delivery == nil || f.kind == "" {
		return
	}
	m.fb.hold(key, sig, reason, m.clock(), f.observedAt)
}

// recordInputHolds records the due nudges a session waiting on the user holds
// back, so their eventual delivery reports how long the wait was. The session
// guard decides what is actually held: a merge conflict carries the rest.
func (m *Manager) recordInputHolds(ctx context.Context, prURL string, nudges []pendingNudge, reason string) {
	for _, n := range nudges {
		if n.urgent || m.delivery == nil || n.fb.kind == "" {
			continue
		}
		if due, _, err := m.nudgeDue(ctx, prURL, n.key, n.sig, n.maxAttempts); err == nil && due {
			m.recordHold(n.key, n.sig, reason, n.fb)
		}
	}
}

// handOffFeedback registers a feedback message about to be written to a Chat
// session, before the write: an idle Chat dispatches it inside the send.
func (m *Manager) handOffFeedback(rec domain.SessionRecord, clientID string, f feedbackFacts) bool {
	if m.delivery == nil || f.kind == "" || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return false
	}
	m.fb.handOff(clientID, feedbackPickup{rec: rec, kind: f.kind, handedOffAt: m.clock()})
	return true
}

// feedbackSession reads the session a feedback nudge is about to reach, for its
// report, and registers a Chat handoff under clientID. ok=false reports nothing.
func (m *Manager) feedbackSession(ctx context.Context, id domain.SessionID, clientID string, f feedbackFacts) (domain.SessionRecord, bool) {
	if m.delivery == nil || f.kind == "" {
		return domain.SessionRecord{}, false
	}
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil || !found {
		return domain.SessionRecord{}, false
	}
	m.handOffFeedback(rec, clientID, f)
	return rec, true
}

// feedbackNotSent forgets the Chat handoff of a nudge the guard suppressed and
// records it as held.
func (m *Manager) feedbackNotSent(key, sig, clientID string, outcome sessionguard.Outcome, f feedbackFacts) {
	if clientID != "" {
		m.fb.takePickup(clientID)
	}
	m.recordHold(key, sig, holdReason(outcome), f)
}

// feedbackDelivered reports a feedback nudge that was just written to the agent.
func (m *Manager) feedbackDelivered(ctx context.Context, rec domain.SessionRecord, key, sig string, f feedbackFacts) {
	if m.delivery == nil || f.kind == "" {
		return
	}
	out := deliverytelemetry.Feedback{Kind: f.kind, Trigger: f.trigger, EventAt: f.eventAt, ObservedAt: f.observedAt, SentAt: m.clock()}
	if h, ok := m.fb.takeHold(key, sig); ok {
		out.HeldSince, out.HoldReason = h.since, h.reason
		if !h.observedAt.IsZero() && (out.ObservedAt.IsZero() || h.observedAt.Before(out.ObservedAt)) {
			out.ObservedAt = h.observedAt
		}
	}
	m.delivery.FeedbackDelivered(ctx, rec, out)
}

// ChatTurnsDispatched is told the client message ids of the messages a Chat
// session just handed to its agent, and reports the SCM feedback among them.
// It must not block the Chat controller, so the report runs in the background.
func (m *Manager) ChatTurnsDispatched(sessionID domain.SessionID, clientMessageIDs []string) {
	for _, clientID := range clientMessageIDs {
		m.ackSubscription(context.Background(), sessionID, clientID)
	}
	if m.delivery == nil {
		return
	}
	now := m.clock()
	for _, id := range clientMessageIDs {
		if id == "" {
			continue
		}
		p, ok := m.fb.takePickup(id)
		if !ok {
			continue
		}
		go func() {
			defer sentryobs.RecoverBackground()
			m.delivery.FeedbackPickedUp(context.Background(), p.rec, p.kind, p.handedOffAt, now)
		}()
	}
}

// latestCheckCompletion is when the newest of the failed checks finished.
func latestCheckCompletion(checks []ports.PRCheckObservation) time.Time {
	var latest time.Time
	for _, ch := range checks {
		if ch.CompletedAt.After(latest) {
			latest = ch.CompletedAt
		}
	}
	return latest
}

package codexappserver

import (
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var errCodexUsageLimitExceeded = errors.New("codex usage limit exceeded")

// Account notifications have no turn or thread identifier. Keep only
// observations received during this root turn, never a previous turn's account
// cache. Codex sends sparse rolling updates, so the turn's latest snapshot is
// merged from them. A second bucket makes the failed limit ambiguous for this
// turn.
type usageLimitTracker struct {
	threadID  string
	turnID    string
	limits    capacityWireBucket
	resetAt   time.Time
	ambiguous bool
	// Codex can report a terminal error separately, then complete without an
	// attached error. Preserve that quota refusal on the durable failed turn.
	failureTurnID string
	failure       error
	failureReset  usageLimitFailureReset
	// quotaRefused is set while the root thread's latest error is a usage-limit
	// refusal, systemErrorSent while a systemError status went out before that
	// refusal was known, and systemErrorHidden while AO reports idle for a thread
	// Codex still holds in systemError. All last until the next turn starts,
	// because that is when Codex clears the thread's error.
	quotaRefused      bool
	systemErrorSent   bool
	systemErrorHidden bool
}

type usageLimitFailureReset struct {
	at        time.Time
	primary   bool
	secondary bool
}

func (u *usageLimitTracker) observe(n notification, rootThread string, now time.Time) {
	u.threadID = rootThread
	switch n.Method {
	case codexproto.MethodTurnStarted:
		var p codexproto.TurnStartedNotification
		if json.Unmarshal(n.Params, &p) == nil && p.ThreadID == rootThread {
			turnID := p.Turn.ID
			if turnID == "" {
				turnID = turnIDFallback(n.Params)
			}
			*u = usageLimitTracker{threadID: rootThread, turnID: turnID}
		}
	case codexproto.MethodAccountRateLimitsUpdated:
		if u.turnID == "" {
			return
		}
		var p struct {
			RateLimits json.RawMessage `json:"rateLimits"`
		}
		var wire capacityWireBucket
		if json.Unmarshal(n.Params, &p) != nil || json.Unmarshal(p.RateLimits, &wire) != nil {
			u.limits, u.resetAt = capacityWireBucket{}, time.Time{}
			u.invalidateFailureReset()
			return
		}
		if wire.LimitID != nil && *wire.LimitID != "codex" {
			u.ambiguous = true
			u.invalidateFailureReset()
			return
		}
		if u.ambiguous {
			return
		}
		merged := mergeCapacityBucket(u.limits, wire)
		reset, valid := codexUsageLimitReset(merged, now)
		if !valid || (u.failureReset.primary && capacityWindowMissingReset(merged.Primary)) ||
			(u.failureReset.secondary && capacityWindowMissingReset(merged.Secondary)) {
			u.invalidateFailureReset()
		}
		u.limits, u.resetAt = merged, reset
	}
}

func (u *usageLimitTracker) invalidateFailureReset() {
	if u.failureTurnID == u.turnID {
		u.failureReset = usageLimitFailureReset{}
	}
}

func capacityWindowMissingReset(window *capacityWireWindow) bool {
	return window == nil || window.ResetsAt == nil || *window.ResetsAt <= 0
}

func capacityWindowSuppliedReset(window *capacityWireWindow, reset time.Time) bool {
	return !capacityWindowMissingReset(window) && window.UsedPercent != nil && *window.UsedPercent == 100 &&
		*window.ResetsAt == reset.Unix()
}

// mergeCapacityBucket folds a sparse rolling rate-limit update into this turn's
// last snapshot. Codex documents that an unavailable value does not clear a
// previously observed one.
func mergeCapacityBucket(kept, update capacityWireBucket) capacityWireBucket {
	merged := kept
	if update.LimitID != nil {
		merged.LimitID = update.LimitID
	}
	if update.LimitName != nil {
		merged.LimitName = update.LimitName
	}
	if update.PlanType != nil {
		merged.PlanType = update.PlanType
	}
	merged.Primary = mergeCapacityWindow(kept.Primary, update.Primary)
	merged.Secondary = mergeCapacityWindow(kept.Secondary, update.Secondary)
	merged.primaryReported = kept.primaryReported || update.primaryReported
	merged.secondaryReported = kept.secondaryReported || update.secondaryReported
	if update.RateLimitReachedType != nil {
		merged.RateLimitReachedType = update.RateLimitReachedType
	}
	if update.SpendControlReached != nil {
		merged.SpendControlReached = update.SpendControlReached
	}
	return merged
}

func mergeCapacityWindow(kept, update *capacityWireWindow) *capacityWireWindow {
	if update == nil {
		return kept
	}
	merged := capacityWireWindow{}
	if kept != nil {
		merged = *kept
	}
	if update.UsedPercent != nil {
		merged.UsedPercent = update.UsedPercent
	}
	if update.WindowDurationMins != nil {
		if merged.WindowDurationMins != nil && *merged.WindowDurationMins != *update.WindowDurationMins && update.ResetsAt == nil {
			merged.ResetsAt = nil // a different window; its reset is unknown
		}
		merged.WindowDurationMins = update.WindowDurationMins
	}
	if update.ResetsAt != nil {
		merged.ResetsAt = update.ResetsAt
	}
	return &merged
}

// codexUsageLimitResetAt is shared by turn notifications and account reads.
// Display-normalized capacity alone cannot distinguish rolling and spend caps.
func codexUsageLimitResetAt(wire capacityWireBucket, now time.Time) time.Time {
	reset, _ := codexUsageLimitReset(wire, now)
	return reset
}

func codexUsageLimitReset(wire capacityWireBucket, now time.Time) (reset time.Time, valid bool) {
	if wire.LimitID == nil || *wire.LimitID != "codex" || !wire.primaryReported || !wire.secondaryReported ||
		(wire.SpendControlReached != nil && *wire.SpendControlReached) ||
		(wire.RateLimitReachedType != nil && *wire.RateLimitReachedType != "rate_limit_reached" && *wire.RateLimitReachedType != "") {
		return time.Time{}, false
	}
	var latest time.Time
	var elapsed bool
	for _, window := range []*capacityWireWindow{wire.Primary, wire.Secondary} {
		if window == nil {
			continue
		}
		normalized := normalizeCapacityWindow(window)
		if normalized == nil {
			return time.Time{}, false
		}
		if normalized.UsedPercent < 100 {
			continue
		}
		if normalized.ResetsAt == nil {
			return time.Time{}, false
		}
		elapsed = elapsed || !normalized.ResetsAt.After(now)
		if normalized.ResetsAt.After(latest) {
			latest = *normalized.ResetsAt
		}
	}
	if elapsed {
		return time.Time{}, true
	}
	return latest, true
}

func (u *usageLimitTracker) decorate(ev ports.ChatEvent, now time.Time) ports.ChatEvent {
	if ev.ProviderConversationID != u.threadID || ev.ProviderTurnID == "" {
		return ev
	}
	if ev.ProviderTurnID == u.turnID && errors.Is(ev.Err, errCodexUsageLimitExceeded) && !u.ambiguous && u.resetAt.After(now) {
		ev.UsageLimitResetsAt = u.resetAt
	}
	if ev.Kind == ports.ChatEventError {
		u.failureTurnID, u.failure, u.failureReset = "", nil, usageLimitFailureReset{}
		if errors.Is(ev.Err, errCodexUsageLimitExceeded) {
			u.failureTurnID, u.failure = ev.ProviderTurnID, ev.Err
			if !ev.UsageLimitResetsAt.IsZero() {
				u.failureReset = usageLimitFailureReset{
					at:        ev.UsageLimitResetsAt,
					primary:   capacityWindowSuppliedReset(u.limits.Primary, ev.UsageLimitResetsAt),
					secondary: capacityWindowSuppliedReset(u.limits.Secondary, ev.UsageLimitResetsAt),
				}
			}
		}
	}
	if ev.Kind == ports.ChatEventTurnCompleted {
		if ev.Err == nil && ev.TurnState == domain.TurnStateFailed && ev.ProviderTurnID == u.failureTurnID {
			ev.Err, ev.UsageLimitResetsAt = u.failure, u.failureReset.at
		}
		switch ev.ProviderTurnID {
		case u.turnID:
			*u = usageLimitTracker{threadID: u.threadID, quotaRefused: u.quotaRefused,
				systemErrorSent: u.systemErrorSent, systemErrorHidden: u.systemErrorHidden}
		case u.failureTurnID:
			u.failureTurnID, u.failure, u.failureReset = "", nil, usageLimitFailureReset{}
		}
	}
	return ev
}

// threadStatus keeps a usage-limit refusal from reading as a broken thread.
//
// Codex marks a thread systemError on every error, a quota refusal included,
// until its next turn starts. The thread is fine and the refusal already has its
// own failure card, so that status is reported as idle. Codex sends the status
// and the error independently, so when the systemError went out first, the
// refusal is followed by an idle that corrects it. Codex reports a status only
// when it changes, so a later error that is not a refusal restores the hidden
// systemError itself.
func (u *usageLimitTracker) threadStatus(ev ports.ChatEvent, thread string) (ports.ChatEvent, *ports.ChatEvent) {
	if thread != u.threadID {
		return ev, nil
	}
	switch ev.Kind {
	case ports.ChatEventThreadState:
		if ev.ThreadState == nil || ev.ThreadState.Status == "" {
			return ev, nil
		}
		u.systemErrorSent, u.systemErrorHidden = false, false
		if ev.ThreadState.Status != domain.ThreadStatusSystemError {
			return ev, nil
		}
		if !u.quotaRefused {
			u.systemErrorSent = true
			return ev, nil
		}
		state := *ev.ThreadState
		state.Status, state.WaitingOn = domain.ThreadStatusIdle, nil
		ev.ThreadState = &state
		u.systemErrorHidden = true
	case ports.ChatEventError, ports.ChatEventTurnCompleted:
		if ev.Err == nil {
			return ev, nil
		}
		u.quotaRefused = errors.Is(ev.Err, errCodexUsageLimitExceeded)
		switch {
		case u.quotaRefused && u.systemErrorSent:
			u.systemErrorSent, u.systemErrorHidden = false, true
			return ev, &ports.ChatEvent{
				Kind:        ports.ChatEventThreadState,
				ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusIdle},
			}
		case !u.quotaRefused && u.systemErrorHidden:
			u.systemErrorSent, u.systemErrorHidden = true, false
			return ev, &ports.ChatEvent{
				Kind:        ports.ChatEventThreadState,
				ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusSystemError},
			}
		}
	}
	return ev, nil
}

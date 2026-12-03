package chat

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Claude Code compacts a quiet conversation shortly before its prompt cache
// expires, so the next prompt writes a short summary instead of the whole
// context again. It does so only for sessions it counts as attended, which
// Chat is not, so the controller runs the installed Claude Code's rule, read
// with the user's settings for it on every plan. Nothing is compacted when the
// rule cannot be read.
const idleCompactionReadLimit = 10 * time.Second

// idleCompactionAfterFunc is time.AfterFunc, replaced in tests.
var idleCompactionAfterFunc = func(d time.Duration, f func()) func() bool {
	return time.AfterFunc(d, f).Stop
}

type idleCompaction struct {
	// epoch moves on every plan and disarm, so a stale read or timer does nothing.
	epoch     uint64
	stopTimer func() bool
	requestID string
	// deadline is set while a timer is armed, and lapse is how long after it
	// the provider would still compact.
	deadline time.Time
	lapse    time.Duration
	// compactedFor is the request a compaction was started for. A failed
	// compaction, or one that left the context large, is not retried.
	compactedFor string
}

// idleCompactionSkip is why a cache position does not call for compacting at
// now, or "" when it does.
func idleCompactionSkip(cache ports.PromptCache, now time.Time) string {
	rule := cache.IdleCompaction
	switch {
	case rule == nil:
		return "the installed Claude Code has no idle compaction AO can read"
	case rule.Off != "":
		return "disabled by " + rule.Off
	case cache.RequestAt.IsZero():
		return "no request recorded"
	case cache.CompactedAfter:
		return "compacted after the latest request"
	case cache.TTL != rule.CacheTTL:
		return fmt.Sprintf("cache TTL is %s, not %s", cache.TTL, rule.CacheTTL)
	case now.After(rule.Deadline(cache.RequestAt).Add(rule.Lapse)):
		return "cache lapsed"
	case cache.ContextTokens < rule.MinTokens:
		return fmt.Sprintf("context %d tokens is below the %d minimum", cache.ContextTokens, rule.MinTokens)
	}
	return ""
}

// rateLimitSkip is Claude Code's near-limit check: anything but allowed,
// except a warning under the utilization its rule names.
func rateLimitSkip(limit ports.ChatRateLimit, rule *ports.IdleCompactionRule) string {
	if limit.Status == "" || limit.Status == "allowed" {
		return ""
	}
	if limit.Status == "allowed_warning" && limit.SurpassedThreshold == nil && limit.Utilization != nil &&
		*limit.Utilization < rule.WarningUtilizationBelow {
		return ""
	}
	return "rate limit status is " + limit.Status
}

// planIdleCompaction re-reads the cache position and arms the timer. It runs
// whenever the conversation goes quiet, and when the controller starts.
func (c *Controller) planIdleCompaction() {
	if c.readPromptCache == nil {
		return
	}
	// An adapter that compacts on its own is left to it.
	if native, ok := c.conv.(ports.ChatNativeIdleCompactor); ok && native.NativeIdleCompaction() {
		c.disarmIdleCompaction()
		return
	}
	c.idleMu.Lock()
	c.idle.disarmLocked()
	epoch := c.idle.epoch
	c.idleMu.Unlock()
	go c.armIdleCompaction(epoch)
}

// disarmIdleCompaction drops the timer when work starts.
func (c *Controller) disarmIdleCompaction() {
	c.idleMu.Lock()
	c.idle.disarmLocked()
	c.idleMu.Unlock()
}

func (s *idleCompaction) disarmLocked() {
	s.epoch++
	if s.stopTimer != nil {
		s.stopTimer()
	}
	s.stopTimer, s.requestID, s.deadline, s.lapse = nil, "", time.Time{}, 0
}

// idleCompactionArmed reports a timer whose deadline has not lapsed. Hibernation
// waits for it, so the provider is alive to compact.
func (c *Controller) idleCompactionArmed(now time.Time) bool {
	c.idleMu.Lock()
	defer c.idleMu.Unlock()
	return !c.idle.deadline.IsZero() && !now.After(c.idle.deadline.Add(c.idle.lapse))
}

func (c *Controller) readIdleCache() (ports.PromptCache, error) {
	ctx, cancel := context.WithTimeout(context.Background(), idleCompactionReadLimit)
	defer cancel()
	return c.readPromptCache(ctx, c.conv.ProviderConversationID())
}

func (c *Controller) armIdleCompaction(epoch uint64) {
	if c.isStopped() {
		return
	}
	cache, err := c.readIdleCache()
	if err != nil {
		c.log.Debug("chat idle compaction: read prompt cache failed", "session", c.sessionID, "error", err)
		return
	}
	now := c.now()
	skip := idleCompactionSkip(cache, now)
	c.idleMu.Lock()
	defer c.idleMu.Unlock()
	if skip == "" && cache.RequestID != "" && cache.RequestID == c.idle.compactedFor {
		skip = "already compacted for this request"
	}
	if c.idle.epoch != epoch || c.isStopped() {
		return
	}
	if skip != "" {
		c.log.Debug("chat idle compaction: not armed", "session", c.sessionID, "reason", skip)
		return
	}
	deadline := cache.IdleCompaction.Deadline(cache.RequestAt)
	c.idle.requestID, c.idle.deadline, c.idle.lapse = cache.RequestID, deadline, cache.IdleCompaction.Lapse
	c.idle.stopTimer = idleCompactionAfterFunc(max(deadline.Sub(now), 0), func() { c.fireIdleCompaction(epoch) })
	c.log.Debug("chat idle compaction: armed", "session", c.sessionID, "deadline", deadline)
}

func (c *Controller) fireIdleCompaction(epoch uint64) {
	c.idleMu.Lock()
	if c.idle.epoch != epoch {
		c.idleMu.Unlock()
		return
	}
	armed := c.idle.requestID
	c.idle.stopTimer, c.idle.requestID, c.idle.deadline, c.idle.lapse = nil, "", time.Time{}, 0
	c.idleMu.Unlock()

	skip := c.idleCompactionFireSkip(armed)
	if skip == "" {
		c.idleMu.Lock()
		if c.idle.epoch != epoch {
			skip = "work started"
		} else {
			c.idle.compactedFor = armed
		}
		c.idleMu.Unlock()
	}
	if skip != "" {
		c.log.Debug("chat idle compaction: skipped at deadline", "session", c.sessionID, "reason", skip)
		return
	}
	c.log.Info("chat idle compaction: compacting before the prompt cache expires", "session", c.sessionID)
	ctx, cancel := context.WithTimeout(context.Background(), idleCompactionReadLimit)
	defer cancel()
	if _, err := c.Compact(ctx); err != nil {
		c.log.Debug("chat idle compaction: compact refused", "session", c.sessionID, "error", err)
	}
}

// idleCompactionFireSkip re-checks everything at the deadline: the cache, the
// account, and that nothing is running, queued or waiting on the user.
func (c *Controller) idleCompactionFireSkip(armed string) string {
	if c.isStopped() {
		return "controller stopped"
	}
	cache, err := c.readIdleCache()
	if err != nil {
		return "read prompt cache: " + err.Error()
	}
	if skip := idleCompactionSkip(cache, c.now()); skip != "" {
		return skip
	}
	if cache.RequestID != armed {
		// A request AO saw no turn for, such as a background task's. Plan
		// again for that one.
		c.planIdleCompaction()
		return "newer request"
	}
	if reader, ok := c.conv.(ports.ChatRateLimitReader); ok {
		if skip := rateLimitSkip(reader.RateLimit(), cache.IdleCompaction); skip != "" {
			return skip
		}
	}
	c.mu.Lock()
	busy := c.state != ports.ChatControllerReady || c.handoff != controllerHandoffNone ||
		c.pendingTurnID != "" || c.dispatchingTurnID != "" || c.compactionPending ||
		c.threadState.Status == domain.ThreadStatusActive
	c.mu.Unlock()
	if busy {
		return "session is busy"
	}
	ctx, cancel := context.WithTimeout(context.Background(), idleCompactionReadLimit)
	defer cancel()
	if _, err := c.store.NextQueuedTurn(ctx, c.conversation.ID); err == nil {
		return "messages are queued"
	} else if !errors.Is(err, domain.ErrNoQueuedTurn) {
		return "read queue: " + err.Error()
	}
	if pending, err := c.store.HasPendingConversationInteractions(ctx, c.conversation.ID); err != nil || pending {
		return "waiting on the user"
	}
	return ""
}

func (c *Controller) isStopped() bool {
	select {
	case <-c.stopped:
		return true
	default:
		return false
	}
}

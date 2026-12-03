package chat

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestPromptCacheStatusOffersCompactOnlyForAColdLargeContext(t *testing.T) {
	now := time.Date(2026, 8, 2, 12, 0, 0, 0, time.UTC)
	cold := ports.PromptCache{
		RequestID: "msg-1", RequestAt: now.Add(-61 * time.Minute), TTL: time.Hour,
		ContextTokens: 250_000,
	}
	rule := func() *ports.IdleCompactionRule { return &ports.IdleCompactionRule{MinTokens: 200_000} }
	for name, tc := range map[string]struct {
		edit       func(*ports.PromptCache)
		canCompact bool
		expired    bool
		offer      bool
	}{
		"cold and large":           {canCompact: true, expired: true, offer: true},
		"five minute cache lapsed": {edit: func(c *ports.PromptCache) { c.TTL, c.RequestAt = 5*time.Minute, now.Add(-6*time.Minute) }, canCompact: true, expired: true, offer: true},
		"still warm":               {edit: func(c *ports.PromptCache) { c.RequestAt = now.Add(-59 * time.Minute) }, canCompact: true},
		"small context":            {edit: func(c *ports.PromptCache) { c.ContextTokens = 199_999 }, canCompact: true, expired: true},
		"already compacted":        {edit: func(c *ports.PromptCache) { c.CompactedAfter = true }, canCompact: true, expired: true},
		"compaction turned off": {edit: func(c *ports.PromptCache) {
			c.IdleCompaction.Off, c.IdleCompaction.ManualCompactionOff = "DISABLE_COMPACT", true
		}, canCompact: true, expired: true},
		"idle compaction off only": {edit: func(c *ports.PromptCache) { c.IdleCompaction.Off = "idleCompaction setting" }, canCompact: true, expired: true, offer: true},
		"no readable rule":         {edit: func(c *ports.PromptCache) { c.IdleCompaction = nil }, canCompact: true, expired: true},
		"cannot compact":           {expired: true},
	} {
		t.Run(name, func(t *testing.T) {
			cache := cold
			cache.IdleCompaction = rule()
			if tc.edit != nil {
				tc.edit(&cache)
			}
			status := promptCacheStatus(cache, now, tc.canCompact)
			if status.Expired != tc.expired || status.OfferCompact != tc.offer || status.RequestID != "msg-1" ||
				!status.ExpiresAt.Equal(cache.RequestAt.Add(cache.TTL)) {
				t.Fatalf("status = %+v, want expired=%v offer=%v", status, tc.expired, tc.offer)
			}
		})
	}
	unknown := promptCacheStatus(ports.PromptCache{ContextTokens: 300_000, IdleCompaction: rule(), RequestAt: now.Add(-2 * time.Hour)}, now, true)
	if unknown.Expired || unknown.OfferCompact || !unknown.ExpiresAt.IsZero() {
		t.Fatalf("unknown TTL status = %+v, want nothing claimed", unknown)
	}
}

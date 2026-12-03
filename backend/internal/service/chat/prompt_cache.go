package chat

import (
	"context"
	"errors"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// PromptCacheStatus is the provider's prompt cache as Chat shows it.
type PromptCacheStatus struct {
	// RequestID is the request the cache was written for, empty when unknown.
	RequestID        string
	ExpiresAt        time.Time
	Expired          bool
	ContextTokens    int64
	CompactThreshold int64
	// OfferCompact means the cache expired over a context at or above the
	// provider's idle compaction threshold, so compacting first saves sending
	// it all again.
	OfferCompact bool
}

// PromptCache reads a live chat's prompt cache. A session without a running
// provider, or a provider AO cannot read, reports nothing.
func (s *Service) PromptCache(ctx context.Context, id domain.SessionID) (PromptCacheStatus, error) {
	controller, _, release, err := s.readingController(ctx, id)
	if errors.Is(err, ErrNoController) {
		return PromptCacheStatus{}, nil
	}
	if err != nil {
		return PromptCacheStatus{}, err
	}
	defer release()
	if controller.readPromptCache == nil {
		return PromptCacheStatus{}, nil
	}
	cache, err := controller.readPromptCache(ctx, controller.conv.ProviderConversationID())
	if err != nil {
		controller.log.Debug("chat prompt cache read failed", "session", id, "error", err)
		return PromptCacheStatus{}, nil
	}
	return promptCacheStatus(cache, s.now(), controller.Capabilities().Has(ports.ChatCapabilityCompaction)), nil
}

func promptCacheStatus(cache ports.PromptCache, now time.Time, canCompact bool) PromptCacheStatus {
	status := PromptCacheStatus{ContextTokens: cache.ContextTokens}
	rule := cache.IdleCompaction
	if rule != nil {
		status.CompactThreshold = rule.MinTokens
	}
	if cache.RequestAt.IsZero() || cache.TTL == 0 {
		return status
	}
	status.RequestID = cache.RequestID
	status.ExpiresAt = cache.RequestAt.Add(cache.TTL)
	status.Expired = !now.Before(status.ExpiresAt)
	// The threshold is the installed Claude Code's own; without one there is
	// nothing to offer. DISABLE_COMPACT turns /compact off too, while the idle
	// switches leave it on.
	status.OfferCompact = status.Expired && canCompact && !cache.CompactedAfter && rule != nil &&
		!rule.ManualCompactionOff && cache.ContextTokens >= rule.MinTokens
	return status
}

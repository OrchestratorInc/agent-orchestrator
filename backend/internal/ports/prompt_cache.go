package ports

import (
	"context"
	"time"
)

// PromptCacheReader reads a provider's prompt-cache position from its native
// transcript, and the idle-compaction rule of the installed provider with the
// user's settings for it, so both survive daemon restarts and reconnects.
type PromptCacheReader interface {
	ReadPromptCache(context.Context, PromptCacheRequest) (PromptCache, error)
}

// PromptCacheRequest uses the same provider identity and config as resume.
type PromptCacheRequest struct {
	ProviderConversationID string
	WorkspacePath          string
	Env                    map[string]string
}

// PromptCache is the cache position after the newest main-thread model request.
// A zero RequestAt means the transcript has no such request yet.
type PromptCache struct {
	RequestID string
	// RequestAt is when the response was first recorded. The provider writes
	// the cache when the request starts, so this is at or after the write.
	RequestAt time.Time
	// TTL is the lifetime the provider wrote the cache with, zero when unknown.
	TTL           time.Duration
	ContextTokens int64
	// CompactedAfter means a compaction finished after the request.
	CompactedAfter bool
	// IdleCompaction is the installed provider's idle-compaction rule, nil when
	// it has none or AO could not read it.
	IdleCompaction *IdleCompactionRule
}

// IdleCompactionRule is how the installed provider compacts a quiet
// conversation before its prompt cache expires, as read from the provider and
// the user's settings. AO never fills in a value the provider did not give.
type IdleCompactionRule struct {
	// Off names the setting or variable that turns idle compaction off; empty
	// when it is on. ManualCompactionOff is set when that switch also turns
	// off a compaction the user asks for.
	Off                 string
	ManualCompactionOff bool
	// MinTokens is the context size below which the provider does not compact.
	MinTokens int64
	// CacheTTL is the only cache lifetime the provider compacts for.
	CacheTTL time.Duration
	// FireAt is the fraction of CacheTTL after the request when it compacts.
	FireAt float64
	// Lapse is how late past that point it still compacts.
	Lapse time.Duration
	// WarningUtilizationBelow is the rate-limit utilization under which an
	// allowed_warning status still compacts; zero means any warning skips.
	WarningUtilizationBelow float64
}

// Deadline is when the provider would compact after a request at requestAt.
func (r IdleCompactionRule) Deadline(requestAt time.Time) time.Time {
	return requestAt.Add(time.Duration(r.FireAt * float64(r.CacheTTL)))
}

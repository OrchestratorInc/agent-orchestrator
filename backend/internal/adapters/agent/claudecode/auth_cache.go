package claudecode

import (
	"context"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

const (
	defaultAuthCacheTTL  = 5 * time.Minute
	negativeAuthCacheTTL = 30 * time.Second
)

type authCacheEntry struct {
	result   agentcreds.Result
	storedAt time.Time
}

type authCache struct {
	mu    sync.RWMutex
	entry *authCacheEntry
	ttl   time.Duration
	now   func() time.Time
}

func newAuthCache(ttl time.Duration) *authCache {
	if ttl <= 0 {
		ttl = defaultAuthCacheTTL
	}
	return &authCache{ttl: ttl, now: time.Now}
}

func (c *authCache) get(fingerprint string, provider agentcreds.Provider) (agentcreds.Result, bool) {
	if c == nil || fingerprint == "" {
		return agentcreds.Result{}, false
	}
	c.mu.RLock()
	entry := c.entry
	c.mu.RUnlock()
	if entry == nil || entry.result.Fingerprint != fingerprint || entry.result.Provider != provider {
		return agentcreds.Result{}, false
	}
	ttl := c.ttl
	if entry.result.State != agentcreds.StateValid {
		ttl = negativeAuthCacheTTL
	}
	if c.now().Sub(entry.storedAt) > ttl {
		return agentcreds.Result{}, false
	}
	return entry.result, true
}

func (c *authCache) put(result agentcreds.Result) {
	if c == nil || result.Fingerprint == "" {
		return
	}
	// A probe its caller abandoned says nothing about the credential or the
	// network. Cached, it would answer every other caller (model discovery
	// among them) with "context canceled" until the negative TTL ran out.
	if errors.Is(result.Err, context.Canceled) {
		return
	}
	c.mu.Lock()
	c.entry = &authCacheEntry{result: result, storedAt: c.now()}
	c.mu.Unlock()
}

func (c *authCache) invalidate() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.entry = nil
	c.mu.Unlock()
	claudeAuthReports.invalidate()
	claudeModelReports.invalidate()
}

var claudeAuthReports cliCache[claudeAuthReport]
var claudeModelReports cliCache[[]ports.AgentModelInfo]

type cliCache[T any] struct {
	mu      sync.Mutex
	entries map[string]*cliEntry[T]
}

type cliEntry[T any] struct {
	ready     chan struct{}
	abandoned bool
	expires   time.Time
	value     T
	err       error
}

func (c *cliCache[T]) load(ctx context.Context, key string, retain func(T) bool, run func() (T, error)) (T, bool, error) {
	c.mu.Lock()
	now := time.Now()
	for k, entry := range c.entries {
		if !entry.expires.IsZero() && !now.Before(entry.expires) {
			delete(c.entries, k)
		}
	}
	for c.entries[key] != nil {
		entry := c.entries[key]
		c.mu.Unlock()
		select {
		case <-entry.ready:
			if !entry.abandoned {
				return entry.value, true, entry.err
			}
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			var zero T
			return zero, false, ctx.Err()
		}
		c.mu.Lock()
	}
	if c.entries == nil {
		c.entries = make(map[string]*cliEntry[T])
	}
	entry := &cliEntry[T]{ready: make(chan struct{})}
	c.entries[key] = entry
	c.mu.Unlock()

	entry.value, entry.err = run()
	c.mu.Lock()
	ttl := defaultAuthCacheTTL
	if entry.err != nil {
		ttl = negativeAuthCacheTTL
	}
	entry.expires = time.Now().Add(ttl)
	entry.abandoned = ctx.Err() != nil && entry.err != nil
	if c.entries[key] == entry && (entry.abandoned || !retain(entry.value)) {
		delete(c.entries, key)
	}
	close(entry.ready)
	c.mu.Unlock()
	return entry.value, false, entry.err
}

func (c *cliCache[T]) invalidate() {
	c.mu.Lock()
	c.entries = nil
	c.mu.Unlock()
}

func (c *cliCache[T]) cached(key string) T {
	c.mu.Lock()
	defer c.mu.Unlock()
	if entry := c.entries[key]; entry != nil && time.Now().Before(entry.expires) {
		return entry.value
	}
	var zero T
	return zero
}

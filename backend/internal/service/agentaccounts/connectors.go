package agentaccounts

import (
	"context"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// connectorsTTL is how long a connector list is reused. Reading one runs the
// provider CLI's health check of every server, which takes seconds, and the
// list only changes when the user adds or signs in to a connector on the
// provider's site; "Check again" reads it at once.
const connectorsTTL = 10 * time.Minute

// connectorLister is a provider whose accounts carry connectors of their own
// provider account (Claude: claude.ai connectors).
type connectorLister interface {
	Connectors(ctx context.Context, home string) (domain.AgentConnectorSet, error)
}

// connectorCache holds the last connector reading per account. One lock per
// account serializes reads, so repeated "Check again" clicks or two open
// settings windows never start the CLI twice at once. The lock is a channel so
// a request that is cancelled while it waits stops waiting.
type connectorCache struct {
	mu       sync.Mutex
	readings map[string]cachedConnectors
	inflight map[string]chan struct{}
}

// cachedConnectors is a reading and when the CLI read behind it started.
type cachedConnectors struct {
	reading domain.AgentConnectorsReading
	started time.Time
}

// lock takes the account's read lock, or returns ctx's error once ctx ends
// first. The returned func releases it.
func (c *connectorCache) lock(ctx context.Context, id string) (func(), error) {
	c.mu.Lock()
	if c.inflight == nil {
		c.inflight = map[string]chan struct{}{}
	}
	held := c.inflight[id]
	if held == nil {
		held = make(chan struct{}, 1)
		c.inflight[id] = held
	}
	c.mu.Unlock()
	select {
	case held <- struct{}{}:
		return func() { <-held }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *connectorCache) get(id string) (cachedConnectors, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	cached, ok := c.readings[id]
	return cached, ok
}

func (c *connectorCache) put(reading domain.AgentConnectorsReading, started time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.readings == nil {
		c.readings = map[string]cachedConnectors{}
	}
	c.readings[reading.AccountID] = cachedConnectors{reading: reading, started: started}
}

// Connectors lists the connectors the account's sessions load, reusing a
// reading younger than connectorsTTL unless refresh is set. An account that
// cannot load connectors at all (a setup token, an API key, a provider with
// none) says why instead, without running anything.
func (s *Service) Connectors(ctx context.Context, accountID string, refresh bool) (domain.AgentConnectorsReading, error) {
	account, err := s.find(ctx, accountID)
	if err != nil {
		return domain.AgentConnectorsReading{}, err
	}
	reading := domain.AgentConnectorsReading{AccountID: account.ID}
	lister, ok := s.providers[account.Provider].(connectorLister)
	switch {
	case !ok:
		reading.Unavailable = domain.AgentConnectorsUnsupported
		return reading, nil
	case account.APIKey():
		reading.Unavailable = domain.AgentConnectorsAPIKey
		// An API key has no ChatGPT account behind it, but Codex still loads
		// the MCP servers its configuration adds, so those are read.
		if account.Provider != domain.AgentAccountProviderCodex {
			return reading, nil
		}
	case account.SetupToken():
		reading.Unavailable = domain.AgentConnectorsSetupToken
		return reading, nil
	}

	requested := s.now()
	unlock, err := s.connectors.lock(ctx, account.ID)
	if err != nil {
		return domain.AgentConnectorsReading{}, err
	}
	defer unlock()
	if err := ctx.Err(); err != nil {
		return domain.AgentConnectorsReading{}, err
	}
	if cached, ok := s.connectors.get(account.ID); ok {
		// A refresh reuses only a read that started after it was asked for,
		// one it waited on behind the lock: that read is the "check again"
		// it wanted. A read that started earlier, even one that finished
		// later, may predate the change the refresh is looking for.
		if (!refresh && s.now().Sub(cached.reading.CheckedAt) < connectorsTTL) || (refresh && cached.started.After(requested)) {
			return cached.reading, nil
		}
	}
	home := account.Home
	if account.Device() {
		home = ""
	}
	started := s.now()
	set, err := lister.Connectors(ctx, home)
	reading.CheckedAt = s.now()
	if err != nil {
		if ctx.Err() != nil {
			return domain.AgentConnectorsReading{}, ctx.Err()
		}
		reading.Error = err.Error()
	}
	reading.MCPServers = set.MCPServers
	if reading.Unavailable == "" {
		reading.Connectors, reading.Suggested = set.Connectors, set.Suggested
	} else if len(set.MCPServers) > 0 {
		// The account cannot have provider connectors, so a failure to read
		// them is expected, not news.
		reading.Error = ""
	}
	s.connectors.put(reading, started)
	return reading, nil
}

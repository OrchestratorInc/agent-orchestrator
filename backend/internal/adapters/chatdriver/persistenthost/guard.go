package persistenthost

import (
	"context"
	"encoding/json"
	"os"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

var (
	guardInterval   = 5 * time.Second
	detachedIdleTTL = 15 * time.Minute
)

// statDescriptor stats through a handle because os.Stat on Windows resolves
// file identity lazily by path, so a saved FileInfo would match a replacement.
func statDescriptor(path string) (os.FileInfo, error) {
	f, err := openHostFile(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return f.Stat()
}

// watchOwnership stops the host once its descriptor is gone or replaced, since
// nothing can reach it again, or once it has been detached and idle for idleTTL.
func (h *host) watchOwnership(ctx context.Context, path string, published os.FileInfo, interval, idleTTL time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	idleSince := time.Now()
	var generation uint64
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		current, err := statDescriptor(path)
		if errors.Is(err, os.ErrNotExist) || err == nil && published != nil && !os.SameFile(published, current) {
			h.requestShutdown()
			return
		}
		if published == nil {
			published = current
		}
		h.mu.Lock()
		if h.client != nil || h.clientGeneration != generation || h.turnActiveLocked() {
			generation = h.clientGeneration
			idleSince = time.Now()
		}
		expired := time.Since(idleSince) >= idleTTL
		if expired {
			h.requestShutdown()
		}
		h.mu.Unlock()
		if expired {
			return
		}
	}
}

func (h *host) requestShutdown() {
	h.shutdownOnce.Do(func() { close(h.shutdown) })
}

func (h *host) turnActiveLocked() bool {
	if h.acp != nil {
		return h.acp.state.ActivePrompt
	}
	return len(h.activeTurns) > 0
}

// trackTurnLocked records Codex and Unreal turns, which have no ACP relay.
func (h *host) trackTurnLocked(frame []byte) {
	var value struct {
		Method string `json:"method"`
		Params struct {
			Turn struct {
				ID string `json:"id"`
			} `json:"turn"`
		} `json:"params"`
		Event struct {
			Kind           string `json:"kind"`
			ProviderTurnID string `json:"providerTurnId"`
		} `json:"event"`
	}
	if json.Unmarshal(frame, &value) != nil {
		return
	}
	switch {
	case value.Method == "turn/started":
		h.activeTurns[value.Params.Turn.ID] = struct{}{}
	case value.Method == "turn/completed":
		delete(h.activeTurns, value.Params.Turn.ID)
	case value.Event.Kind == "turn.started":
		h.activeTurns[value.Event.ProviderTurnID] = struct{}{}
	case value.Event.Kind == "turn.completed":
		delete(h.activeTurns, value.Event.ProviderTurnID)
	}
}

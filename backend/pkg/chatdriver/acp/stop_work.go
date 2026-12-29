package acp

import (
	"context"
	"encoding/json"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.ChatTurnWorkStopper = (*conversation)(nil)

// stopWorkWait bounds how long a stopped turn stays busy while its session reopens.
const stopWorkWait = 15 * time.Second

// StopTurn interrupts the turn and, for an agent whose session/cancel leaves
// subagents working, ends them before the turn settles. See Config.ReopenOnStop.
func (c *conversation) StopTurn(ctx context.Context, providerTurnID string) error {
	c.mu.Lock()
	caps := c.handshake.AgentCapabilities.SessionCapabilities
	stopWork := c.reopenOnStop && caps.Close != nil && caps.Resume != nil
	c.mu.Unlock()
	return c.interruptTurn(ctx, providerTurnID, stopWork)
}

// stopsWork reports whether attempt was a delivered Stop of turnID that must
// also end the turn's subagents.
func (c *conversation) stopsWork(attempt *interruptAttempt, turnID string) bool {
	if attempt == nil || attempt.turnID != turnID {
		return false
	}
	<-attempt.done
	c.mu.Lock()
	defer c.mu.Unlock()
	return attempt.stopWork && attempt.err == nil
}

// endTurnWork reopens the session, which ends the subagents it owns and keeps
// its history. It reports false when the session could not be put back as it
// was; the caller must then stop the provider, which ends them too, and the
// conversation resumes in a new process.
func (c *conversation) endTurnWork(turnID string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), stopWorkWait)
	defer cancel()
	release, err := c.holdOptions(ctx)
	if err == nil {
		defer release()
		err = c.reopenAsItWas(ctx)
	}
	c.mu.Lock()
	sessionID := c.sessionID
	if err == nil {
		c.stopping = false
	} else {
		c.sessionLost = true
	}
	c.mu.Unlock()
	if err != nil {
		c.log.Warn("chat: ACP session could not be reopened after Stop; stopping the provider so it can be resumed",
			"providerSession", sessionID, "turn", turnID, "error", err)
		return false
	}
	c.keepStop(ctx)
	return true
}

func (c *conversation) reopenAsItWas(ctx context.Context) error {
	c.mu.Lock()
	sessionID := c.sessionID
	before := cloneConfigOptions(c.configOptions)
	stale := c.optionsStale
	c.mu.Unlock()
	if stale {
		// Reopening on stale options could bring back another model or a looser
		// permission mode without anyone seeing it.
		return errors.New("the session's current options are unknown since the daemon restarted")
	}
	resp, err := c.reopenSession(ctx, sessionID)
	if err != nil {
		return err
	}
	return c.restoreConfigOptions(ctx, sessionID, before, resp.ConfigOptions)
}

// holdOptions keeps option changes and the reopening of a stopped session
// apart, so neither overwrites the other.
func (c *conversation) holdOptions(ctx context.Context) (func(), error) {
	if c.optionGate == nil {
		return func() {}, nil
	}
	select {
	case c.optionGate <- struct{}{}:
		return func() { <-c.optionGate }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// keepStop has the persistent host keep whether a Stop is unfinished.
func (c *conversation) keepStop(ctx context.Context) {
	if !c.keepsStop {
		return
	}
	c.keepStopMu.Lock()
	defer c.keepStopMu.Unlock()
	c.mu.Lock()
	params := map[string]any{"sessionId": c.sessionID, "state": c.rememberedAnnouncedLocked()}
	c.mu.Unlock()
	if err := c.conn.NotifyExtension(ctx, persistenthost.ACPClientStateMethod, params); err != nil {
		c.log.Warn("chat: ACP host did not keep the Stop; a restart now would lose it", "error", err)
	}
}

// resumeStop takes over a Stop an earlier daemon did not finish. It runs before
// the reader gate opens, so the turn's result cannot settle ahead of it.
func (c *conversation) resumeStop(ctx context.Context, turnID string) {
	var kept rememberedClientState
	if !c.reopenOnStop || json.Unmarshal(c.liveState.ClientState, &kept) != nil || !kept.Stopping {
		return
	}
	done := make(chan struct{})
	close(done)
	c.mu.Lock()
	c.stopping = true
	c.interrupt = &interruptAttempt{turnID: turnID, done: done, stopWork: true}
	sessionID := c.sessionID
	c.mu.Unlock()
	if !c.liveState.ActivePrompt {
		return
	}
	// The earlier daemon may have died before its cancel; the host drops a repeat.
	if err := c.conn.Cancel(ctx, acpsdk.CancelNotification{SessionId: acpsdk.SessionId(sessionID)}); err != nil {
		c.log.Warn("chat: could not repeat an unfinished Stop", "turn", turnID, "error", err)
	}
}

// restoreConfigOptions puts back the choices the session had before it was
// reopened: fx resumes on its launch flags, not on a model picked since.
func (c *conversation) restoreConfigOptions(
	ctx context.Context,
	sessionID string,
	before []ports.ChatConfigOption,
	resumed []acpsdk.SessionConfigOption,
) error {
	if len(resumed) > 0 {
		c.replaceConfigOptions(resumed)
	} else if len(before) > 0 {
		return errors.New("the resumed session did not state its options")
	}
	for _, option := range before {
		current := c.configOptionCurrent(option.ID)
		if current == "" && (option.ID == "model" || option.ID == "mode") {
			return errors.Errorf("the resumed session does not state its %s", option.ID)
		}
		if current == "" || option.Current.Select == "" || current == option.Current.Select {
			continue
		}
		if err := c.setSessionOption(ctx, sessionID, SessionOption{ID: option.ID, Value: option.Current.Select}); err != nil {
			return errors.Errorf("restore session options: %w", err)
		}
	}
	return nil
}

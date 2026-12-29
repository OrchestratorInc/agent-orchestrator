package acp

import (
	"context"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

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
	c.mu.Lock()
	sessionID := c.sessionID
	before := cloneConfigOptions(c.configOptions)
	stale := c.optionsStale
	c.mu.Unlock()
	// Reopening on stale options could bring back another model or a looser
	// permission mode without anyone seeing it.
	err := errors.New("the session's current options are unknown since the daemon restarted")
	if !stale {
		var resp acpsdk.ResumeSessionResponse
		if resp, err = c.reopenSession(ctx, sessionID); err == nil {
			err = c.restoreConfigOptions(ctx, sessionID, before, resp.ConfigOptions)
		}
	}
	if err == nil {
		return true
	}
	c.log.Warn("chat: ACP session could not be reopened after Stop; stopping the provider so it can be resumed",
		"providerSession", sessionID, "turn", turnID, "error", err)
	c.mu.Lock()
	c.sessionLost = true
	c.mu.Unlock()
	return false
}

// restoreConfigOptions puts back the choices the session had before it was
// reopened: fx resumes on its launch flags, not on a model picked since.
func (c *conversation) restoreConfigOptions(
	ctx context.Context,
	sessionID string,
	before []ports.ChatConfigOption,
	resumed []acpsdk.SessionConfigOption,
) error {
	if len(resumed) == 0 {
		return nil
	}
	c.replaceConfigOptions(resumed)
	for _, option := range before {
		current := c.configOptionCurrent(option.ID)
		if current == "" || option.Current.Select == "" || current == option.Current.Select {
			continue
		}
		if err := c.setSessionOption(ctx, sessionID, SessionOption{ID: option.ID, Value: option.Current.Select}); err != nil {
			return errors.Errorf("restore session options: %w", err)
		}
	}
	return nil
}

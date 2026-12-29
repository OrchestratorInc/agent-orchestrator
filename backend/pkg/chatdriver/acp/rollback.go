package acp

import (
	"context"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var (
	_ ports.ChatMessageRollbacker = (*conversation)(nil)
	_ ports.ChatRollbackRecorder  = (*conversation)(nil)
	_ ports.ChatSendGate          = (*conversation)(nil)
)

// Rollback lets a binding discard history for an agent whose ACP server has no
// method for it. ACP itself has none, so the binding reaches the agent some
// other way, and only it knows whether the running server can be reached that
// way.
type Rollback struct {
	// Supported reports whether the server that answered initialize can roll
	// back. Without it the rollback capability is not advertised. The server
	// must also offer session/close and session/resume: see reopenSession.
	Supported func(acpsdk.InitializeResponse) bool
	// Run discards the turn the target names and everything after it. A nil
	// error means the agent no longer holds those turns. An error wrapping
	// ports.ErrChatRollbackUnconfirmed means they may be gone: Run must then
	// settle it when the same target is rolled back again.
	Run func(context.Context, RollbackRequest) (RollbackResult, error)
	// Unsettled, when set, returns an error while a rollback Run reported
	// unconfirmed is still unsettled for the launch, so no prompt is sent into
	// a history of unknown length. It must hold across processes.
	Unsettled func(launch LaunchConfig, sessionID string) error
	// Recorded, when set, is told that AO recorded a rollback Run made, so the
	// binding can drop what it kept to finish that rollback on a retry.
	Recorded func(launch LaunchConfig, sessionID string, target ports.ChatRollbackTarget)
}

// RollbackResult is what a rollback left behind.
type RollbackResult struct {
	// Emptied reports that no history is left: the first turn went too, and
	// with it the standing instructions that rode on its prompt.
	Emptied bool
}

// RollbackRequest is one rollback, with what the binding needs to find the
// agent's own copy of the conversation.
type RollbackRequest struct {
	Launch LaunchConfig
	// SessionID is the ACP session id of the live conversation.
	SessionID string
	Target    ports.ChatRollbackTarget
}

func (r *Rollback) supported(init acpsdk.InitializeResponse) bool {
	caps := init.AgentCapabilities.SessionCapabilities
	return r != nil && r.Run != nil && r.Supported != nil && r.Supported(init) &&
		caps.Close != nil && caps.Resume != nil
}

// sessionParams is how the live session was opened, for reopenSession.
type sessionParams struct {
	cwd        string
	additional []string
	mcpServers []acpsdk.McpServer
	meta       map[string]any
}

// rememberSession records how the live session was opened.
func (c *conversation) rememberSession(params sessionParams) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.openedWith = &params
}

// unsettledRollback refuses a prompt while a rollback is unconfirmed.
func (c *conversation) unsettledRollback() error {
	if c.rollback == nil || c.rollback.Unsettled == nil {
		return nil
	}
	c.mu.Lock()
	sessionID := c.sessionID
	c.mu.Unlock()
	if err := c.rollback.Unsettled(c.rollbackLaunch, sessionID); err != nil {
		if !errors.Is(err, ports.ErrChatRollbackDiverged) && !errors.Is(err, ports.ErrChatRollbackUnconfirmed) {
			err = errors.Errorf("%w: %w", ports.ErrChatRollbackUnconfirmed, err)
		}
		return &providerRefusal{err: err}
	}
	return nil
}

// SendBlocked refuses a send while a rollback is unsettled, before AO records
// it; SendTurn refuses the same as a backstop.
func (c *conversation) SendBlocked() error { return c.unsettledRollback() }

// RollbackRecorded passes AO's record of a rollback on to the binding.
func (c *conversation) RollbackRecorded(_ context.Context, target ports.ChatRollbackTarget) {
	if c.rollback == nil || c.rollback.Recorded == nil {
		return
	}
	c.mu.Lock()
	sessionID := c.sessionID
	c.mu.Unlock()
	c.rollback.Recorded(c.rollbackLaunch, sessionID, target)
}

// RollbackToMessage hands the rollback to the binding, then reopens the
// session. AO's controller holds its dispatch lock and has refused a busy
// conversation before calling this.
func (c *conversation) RollbackToMessage(ctx context.Context, target ports.ChatRollbackTarget) error {
	c.mu.Lock()
	sessionID := c.sessionID
	supported := c.capabilities.Has(ports.ChatCapabilityRollback)
	busy := c.prepared != nil || c.activeTurn != ""
	closed := c.closed
	c.mu.Unlock()
	if !supported || c.rollback == nil || c.rollback.Run == nil {
		return errors.Errorf("%w: this agent cannot discard conversation history", ports.ErrChatCapabilityUnavailable)
	}
	if closed {
		return errConversationClosed
	}
	if busy {
		return &providerRefusal{err: errors.New("the agent is in the middle of a turn")}
	}
	if sessionID == "" {
		return errors.New("ACP rollback needs a live session")
	}
	result, err := c.rollback.Run(ctx, RollbackRequest{Launch: c.rollbackLaunch, SessionID: sessionID, Target: target})
	if err != nil {
		return err
	}
	if result.Emptied {
		// The standing instructions went with the first prompt, so the next
		// prompt carries them again, as after a reset.
		c.mu.Lock()
		if len(c.standingPreamble) > 0 {
			c.preamble = c.standingPreamble
			c.preambleSpent = false
		}
		c.mu.Unlock()
	}
	// The agent has forgotten the turns, so the rollback stands whatever
	// happens next: AO must hide them too, or the timeline would show turns the
	// agent no longer has.
	if err := c.reopenSession(ctx, sessionID); err != nil {
		c.log.Warn("chat: ACP session could not be reopened after rollback; stopping the provider so the next turn reloads it",
			"providerSession", sessionID, "error", err)
		c.mu.Lock()
		c.sessionLost = true
		c.mu.Unlock()
		if stopErr := c.stopLostProvider(); stopErr != nil {
			c.log.Error("chat: stopping the ACP provider after rollback failed", "providerSession", sessionID, "error", stopErr)
		}
	}
	return nil
}

// reopenSession closes and resumes the session on the same connection.
//
// A server whose history was rewound underneath its ACP session can keep
// bookkeeping for the old history: `agy acp` then never answers the next
// session/prompt ("IDLE while 1 of the turn's 1 user inputs are still to
// arrive"). Closing and resuming makes it read the history again. session/load
// would too, but it replays the transcript as updates, which this live
// conversation would take for new activity; session/resume replays nothing.
func (c *conversation) reopenSession(ctx context.Context, sessionID string) error {
	c.mu.Lock()
	params := c.openedWith
	c.mu.Unlock()
	if params == nil {
		return errors.New("the session's open parameters are unknown")
	}
	caps := c.handshake.AgentCapabilities.SessionCapabilities
	if caps.Close == nil || caps.Resume == nil {
		return errors.New("agent does not support session/close and session/resume")
	}
	reopenCtx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	if _, err := c.conn.CloseSession(reopenCtx, acpsdk.CloseSessionRequest{SessionId: acpsdk.SessionId(sessionID)}); err != nil {
		var reply *acpsdk.RequestError
		alreadyClosed := c.harness == domain.HarnessFX && c.proc.reconnected &&
			errors.As(err, &reply) && reply.Code == -32602 && reply.Message == "Session is not active"
		if !alreadyClosed {
			return errors.Errorf("session/close: %w", err)
		}
	}
	if _, err := c.conn.ResumeSession(reopenCtx, acpsdk.ResumeSessionRequest{
		Meta:                  params.meta,
		SessionId:             acpsdk.SessionId(sessionID),
		Cwd:                   params.cwd,
		AdditionalDirectories: params.additional,
		McpServers:            params.mcpServers,
	}); err != nil {
		return errors.Errorf("session/resume: %w", err)
	}
	return nil
}

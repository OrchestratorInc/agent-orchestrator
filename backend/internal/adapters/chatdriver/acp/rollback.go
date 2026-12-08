package acp

import (
	"context"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.ChatMessageRollbacker = (*conversation)(nil)

// Rollback lets a binding discard history for an agent whose ACP server has no
// method for it. ACP itself has none, so the binding reaches the agent some
// other way, and only it knows whether the running server can be reached that
// way.
type Rollback struct {
	// Supported reports whether the server that answered initialize can roll
	// back. Without it the rollback capability is not advertised.
	Supported func(acpsdk.InitializeResponse) bool
	// Run discards the turn the target names and everything after it.
	Run func(context.Context, RollbackRequest) error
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
	return r != nil && r.Run != nil && r.Supported != nil && r.Supported(init)
}

// RollbackToMessage hands the rollback to the binding. AO's controller holds
// its dispatch lock and has refused a busy conversation before calling this.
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
	return c.rollback.Run(ctx, RollbackRequest{Launch: c.rollbackLaunch, SessionID: sessionID, Target: target})
}

package acp

import (
	"context"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var (
	_ ports.ChatMCPSigner  = (*conversation)(nil)
	_ ports.ChatMCPToggler = (*conversation)(nil)
)

// SignInMCPServer starts the provider's sign-in for one of its own tool servers.
func (c *conversation) SignInMCPServer(ctx context.Context, name string) (string, error) {
	c.mu.Lock()
	id, closed := c.sessionID, c.closed
	c.mu.Unlock()
	if closed {
		return "", errConversationClosed
	}
	if c.mcpSignIn == nil {
		return "", ports.ErrMCPSignInUnsupported
	}
	return c.mcpSignIn(ctx, c.conn, acpsdk.SessionId(id), name)
}

// SetMCPServerEnabled turns one of the provider's own tool servers on or off.
func (c *conversation) SetMCPServerEnabled(ctx context.Context, name string, enabled bool) error {
	c.mu.Lock()
	id, closed := c.sessionID, c.closed
	c.mu.Unlock()
	if closed {
		return errConversationClosed
	}
	if c.mcpToggle == nil {
		return ports.ErrMCPToggleUnsupported
	}
	return c.mcpToggle(ctx, c.conn, acpsdk.SessionId(id), name, enabled)
}

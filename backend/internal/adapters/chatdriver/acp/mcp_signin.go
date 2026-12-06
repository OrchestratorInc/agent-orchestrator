package acp

import (
	"context"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var _ ports.ChatMCPSigner = (*conversation)(nil)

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

// Package codexreader turns Codex app-server messages into chat events: rows,
// subagent steps and question forms. It reads only; the caller owns the process.
package codexreader

import (
	"encoding/json"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Notification is a server->client message with no id.
type Notification struct {
	DecodeObjectErrors bool
	Method             string
	Params             json.RawMessage
}

// MCPNeedsSignIn is the status of a tool server that waits for a sign-in.
const MCPNeedsSignIn = "needs-auth"

var errCodexUsageLimitExceeded = errors.New("codex usage limit exceeded")

// IsUsageLimit reports a turn Codex refused because the account's quota ran out.
func IsUsageLimit(err error) bool { return errors.Is(err, errCodexUsageLimitExceeded) }

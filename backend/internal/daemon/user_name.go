package daemon

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// gitUserName is the user's git user.name, read once: a worker's question
// that addresses the user by name asks them rather than the orchestrator.
// Empty when git has none.
var gitUserName = sync.OnceValue(func() string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := process.CommandContext(ctx, "git", "config", "--global", "--get", "user.name").Output()
	if err != nil {
		return ""
	}
	return strings.Join(strings.Fields(string(out)), " ")
})

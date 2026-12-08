package daemon

import (
	"context"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// gitUserFirstName is the first word of the user's git user.name, read once:
// a worker's question that names the user asks them rather than the
// orchestrator. Empty when git has none.
var gitUserFirstName = sync.OnceValue(func() string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "git", "config", "--global", "--get", "user.name").Output()
	if err != nil {
		return ""
	}
	if fields := strings.Fields(string(out)); len(fields) > 0 {
		return fields[0]
	}
	return ""
})

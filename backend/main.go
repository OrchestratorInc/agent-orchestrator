// Command backend is a compatibility wrapper for the Agent Orchestrator daemon.
// The user-facing CLI lives at cmd/ao; keep this wrapper so existing `go run .`
// development workflows continue to start the daemon while scripts migrate.
package main

import (
	"fmt"
	"os"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/daemon"
)

func main() {
	if len(os.Args) > 1 {
		fmt.Fprintln(os.Stderr, "ao backend daemon takes no arguments. For CLI help, run go run ./cmd/ao --help from backend/.")
		os.Exit(2)
	}
	if err := daemon.Run("", nil); err != nil {
		fmt.Fprintln(os.Stderr, "ao backend daemon: "+err.Error())
		os.Exit(1)
	}
}

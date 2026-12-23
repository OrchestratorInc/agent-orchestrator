// Package aocli runs the ao command line, so other modules can build the same
// ao binary.
package aocli

import (
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/cli"
)

// Main runs ao with the process arguments and exits with its exit code.
func Main() {
	if err := cli.Execute(); err != nil {
		cli.PrintError(os.Stderr, err)
		os.Exit(cli.ExitCode(err))
	}
}

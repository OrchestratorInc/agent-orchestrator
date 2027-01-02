package main

import (
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/cli"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
)

func main() {
	if code, handled := harnessendpoint.KeyringHelper(); handled {
		os.Exit(code)
	}
	if err := cli.Execute(); err != nil {
		cli.PrintError(os.Stderr, err)
		os.Exit(cli.ExitCode(err))
	}
}

package main

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/localonly"

	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/cli"
)

func main() {
	localonly.Install()
	if err := cli.Execute(); err != nil {
		cli.PrintError(os.Stderr, err)
		os.Exit(cli.ExitCode(err))
	}
}

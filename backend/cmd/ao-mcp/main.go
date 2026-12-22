// ao-mcp serves Orchestrator's chat tools over stdio MCP without loading the
// ao CLI's commands, database, and services.
package main

import (
	"context"
	"fmt"
	"github.com/aoagents/agent-orchestrator/backend/internal/localonly"
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
)

func main() {
	localonly.Install()
	if err := mcpserver.Run(context.Background(), os.Stdin, os.Stdout, mcpserver.Version); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

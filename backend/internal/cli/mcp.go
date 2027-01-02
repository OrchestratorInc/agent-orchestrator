package cli

import (
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
)

// `ao mcp` serves mcpserver's tools to an agent started outside the app, and
// to a chat session on an install without the ao-mcp executable.
func newMCPCommand(_ *commandContext) *cobra.Command {
	var browserRunOnly bool
	cmd := &cobra.Command{
		Use:   "mcp",
		Short: "Serve Orchestrator's tools to an agent over stdio MCP",
		Long: `Serve Orchestrator's tools to an agent over stdio MCP.

An agent started outside the app gets Orchestrator's tools when its MCP client
starts this command. Add it with the agent's own command:

  claude mcp add orchestrator -- ao mcp
  codex mcp add orchestrator -- ao mcp

With no token the agent can look, but not start or change sessions. Make a
token with "ao token create" and pass it as AO_TOKEN:

  claude mcp add orchestrator -e AO_TOKEN=aoa_... -- ao mcp
  codex mcp add orchestrator --env AO_TOKEN=aoa_... -- ao mcp

An agent started inside an Orchestrator session acts as that session, and
AO_TOKEN is not used.

The tools reach the Orchestrator on this machine, which must be running.
"ao skills install" gives the same agent the guide to the ao commands.`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if browserRunOnly {
				return mcpserver.ServeBrowserRun(cmd.Context(), cmd.InOrStdin(), cmd.OutOrStdout(), Version)
			}
			return mcpserver.Run(cmd.Context(), cmd.InOrStdin(), cmd.OutOrStdout(), Version)
		},
	}
	cmd.Flags().BoolVar(&browserRunOnly, "browser-run-only", false, "Serve only browser_run for the current session")
	return cmd
}

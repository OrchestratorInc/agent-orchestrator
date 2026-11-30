package cli

import (
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
)

// `ao mcp` serves mcpserver's tools for an install without the ao-mcp
// executable. Its subcommands manage outside apps' MCP access.
func newMCPCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:    "mcp",
		Short:  "Serve Orchestrator's chat tools over stdio MCP (internal)",
		Hidden: true,
		Args:   noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return mcpserver.Serve(cmd.Context(), cmd.InOrStdin(), cmd.OutOrStdout(), mcpserver.NewDaemonClient(), Version)
		},
	}
	// Managing outside apps' access to the daemon's MCP endpoint (mcp_apps.go).
	addMCPAppCommands(ctx, cmd)
	return cmd
}

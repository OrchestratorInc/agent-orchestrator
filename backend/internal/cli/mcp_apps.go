package cli

import (
	"fmt"
	"net/url"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

// The `ao mcp` subcommands manage the apps approved to use the daemon's local
// MCP endpoint (ADR 0007), as Settings → Connected apps does. The DTOs mirror
// controllers.MCPApp and controllers.MCPPairingCodeResponse.

type mcpAppDTO struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Access      string    `json:"access"`
	ConnectedAt time.Time `json:"connectedAt"`
	LastUsedAt  time.Time `json:"lastUsedAt"`
}

type mcpAppsDTO struct {
	Apps []mcpAppDTO `json:"apps"`
}

type mcpPairingCodeDTO struct {
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// mcpServerName is the name `ao mcp url` suggests for `claude mcp add`.
const mcpServerName = "orchestrator"

func addMCPAppCommands(ctx *commandContext, mcp *cobra.Command) {
	mcp.AddCommand(newMCPPairCommand(ctx), newMCPAppsCommand(ctx), newMCPURLCommand(ctx))
}

func newMCPPairCommand(ctx *commandContext) *cobra.Command {
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:   "pair",
		Short: "Print a one-time code that approves an app on the MCP approval page",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var res mcpPairingCodeDTO
			if err := ctx.postJSON(cmd.Context(), "mcp/pairing-code", struct{}{}, &res); err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "Approval code: %s\nType it on the approval page in your browser. It works once and expires at %s.\n",
				res.Code, res.ExpiresAt.Local().Format("15:04"))
			return err
		},
	}
	cmd.Flags().BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newMCPAppsCommand(ctx *commandContext) *cobra.Command {
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:   "apps",
		Short: "List the apps approved to use Orchestrator's MCP tools",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var res mcpAppsDTO
			if err := ctx.getJSON(cmd.Context(), "mcp/apps", &res); err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			if len(res.Apps) == 0 {
				_, err := fmt.Fprintln(cmd.OutOrStdout(), "No apps are connected. Run `ao mcp url` to see how to connect one.")
				return err
			}
			w := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			_, _ = fmt.Fprintln(w, "ID\tAPP\tACCESS\tCONNECTED\tLAST USED")
			for _, app := range res.Apps {
				_, _ = fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", app.ID, app.Name, accessLabel(app.Access),
					app.ConnectedAt.Local().Format("2006-01-02 15:04"), app.LastUsedAt.Local().Format("2006-01-02 15:04"))
			}
			return w.Flush()
		},
	}
	cmd.Flags().BoolVar(&jsonOutput, "json", false, "Print JSON")
	cmd.AddCommand(newMCPAppsRevokeCommand(ctx))
	return cmd
}

func accessLabel(access string) string {
	if access == "full" {
		return "Full"
	}
	return "Read only"
}

func newMCPAppsRevokeCommand(ctx *commandContext) *cobra.Command {
	var yes bool
	cmd := &cobra.Command{
		Use:   "revoke <id>",
		Short: "Revoke an app's access to Orchestrator's MCP tools",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id := args[0]
			var res mcpAppsDTO
			if err := ctx.getJSON(cmd.Context(), "mcp/apps", &res); err != nil {
				return err
			}
			var app *mcpAppDTO
			for i := range res.Apps {
				if res.Apps[i].ID == id {
					app = &res.Apps[i]
				}
			}
			if app == nil {
				return usageError{fmt.Errorf("no connected app has id %q; run `ao mcp apps` to list them", id)}
			}
			if !yes {
				ok, err := confirm(cmd.InOrStdin(), cmd.OutOrStdout(), fmt.Sprintf("Revoke %s? It loses access immediately.", app.Name), false)
				if err != nil {
					return err
				}
				if !ok {
					_, err := fmt.Fprintln(cmd.OutOrStdout(), "aborted; pass --yes to revoke without a prompt")
					return err
				}
			}
			if err := ctx.deleteJSON(cmd.Context(), "mcp/apps/"+url.PathEscape(id), nil); err != nil {
				return err
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "Revoked %s.\n", app.Name)
			return err
		},
	}
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "Skip confirmation prompt")
	return cmd
}

func newMCPURLCommand(_ *commandContext) *cobra.Command {
	return &cobra.Command{
		Use:   "url",
		Short: "Print the MCP address and the command that connects Claude Code",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			cfg, err := config.Load()
			if err != nil {
				return err
			}
			info, err := runfile.Read(cfg.RunFilePath)
			if err != nil {
				return err
			}
			if info == nil {
				return daemonUnavailableError{message: "Orchestrator daemon is not running — start it with `ao start`", cause: errDaemonNotRunning}
			}
			// OAuth clients accept plain http only for localhost.
			address := fmt.Sprintf("http://localhost:%d/api/v1/mcp", info.Port)
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "%s\n\nConnect Claude Code:\n  claude mcp add --transport http --scope user %s %s\nThen run /mcp in Claude Code, choose %s and Authenticate.\n",
				address, mcpServerName, address, mcpServerName)
			return err
		},
	}
}

package cli

import (
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"strings"

	"github.com/spf13/cobra"
)

func newComputerCommand(c *commandContext) *cobra.Command {
	var input string
	cmd := &cobra.Command{
		Use:   "computer <tools|tool-name>",
		Short: "List or call the session's computer-use tools",
		Example: `  ao computer tools
  ao computer list_windows
  ao computer get_window_state --input '{"pid":123,"window_id":456}'`,
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			session := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
			if session == "" {
				return usageError{errors.New("ao computer requires an Orchestrator session")}
			}
			ctx := cmd.Context()
			var out json.RawMessage
			if args[0] == "tools" {
				if cmd.Flags().Changed("input") {
					return usageError{errors.New("computer tools takes no input")}
				}
				if err := c.getJSON(ctx, "computer-use/agent-tools", &out); err != nil {
					return err
				}
			} else {
				fields, err := commandInput(cmd, input)
				if err != nil {
					return err
				}
				var binding struct {
					Target string `json:"target"`
				}
				if err := c.getJSON(ctx, "computer-use/sessions/"+url.PathEscape(session)+"/target", &binding); err != nil {
					return err
				}
				request := map[string]any{"tool": args[0], "arguments": fields, "sessionId": session, "target": binding.Target}
				if err := c.postJSON(ctx, "computer-use/call", request, &out); err != nil {
					return err
				}
			}
			return writeJSON(cmd.OutOrStdout(), out)
		},
	}
	cmd.Flags().StringVar(&input, "input", "", "Tool arguments as one JSON object, or - to read stdin")
	return markJSON(cmd)
}

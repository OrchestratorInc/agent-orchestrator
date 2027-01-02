package cli

import (
	"encoding/json"
	"errors"

	"github.com/spf13/cobra"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mcpserver"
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
			if callerSession() == "" {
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
				request := mcpserver.ComputerCall(args[0], fields)
				if request.Target == "" {
					return errors.New("this chat has no computer selected. Enable computer use and start a new chat")
				}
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

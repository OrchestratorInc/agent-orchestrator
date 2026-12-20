package cli

import (
	"fmt"

	"github.com/spf13/cobra"
)

type agentOrderResponse struct {
	AgentOrder []string `json:"agentOrder"`
}

type updateAgentOrderRequest struct {
	AgentOrder []string `json:"agentOrder"`
}

func newAgentOrderCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "order",
		Short: "Show the user's agent order; the first agent is the default fallback",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			var resp agentOrderResponse
			if err := ctx.getJSON(cmd.Context(), "settings", &resp); err != nil {
				return err
			}
			return writeAgentOrder(cmd, resp.AgentOrder, asJSON)
		},
	}
	cmd.AddCommand(newAgentOrderSetCommand(ctx), newAgentOrderClearCommand(ctx))
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newAgentOrderSetCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "set <agent> [agent...]",
		Short: "Save the agent order, first agent first",
		Args: func(cmd *cobra.Command, args []string) error {
			if len(args) == 0 {
				return usageError{fmt.Errorf("pass at least one agent id, first agent first")}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			var resp agentOrderResponse
			if err := ctx.patchJSON(cmd.Context(), "settings/agent-order", updateAgentOrderRequest{AgentOrder: args}, &resp); err != nil {
				return err
			}
			return writeAgentOrder(cmd, resp.AgentOrder, asJSON)
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newAgentOrderClearCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "clear",
		Short: "Clear the saved agent order, restoring the automatic order",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			var resp agentOrderResponse
			if err := ctx.patchJSON(cmd.Context(), "settings/agent-order", updateAgentOrderRequest{AgentOrder: []string{}}, &resp); err != nil {
				return err
			}
			return writeAgentOrder(cmd, resp.AgentOrder, asJSON)
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func writeAgentOrder(cmd *cobra.Command, order []string, asJSON bool) error {
	if asJSON {
		if order == nil {
			order = []string{}
		}
		return writeJSON(cmd.OutOrStdout(), agentOrderResponse{AgentOrder: order})
	}
	out := cmd.OutOrStdout()
	if len(order) == 0 {
		_, err := fmt.Fprintln(out, "Automatic order (no saved order).")
		return err
	}
	for _, id := range order {
		if _, err := fmt.Fprintln(out, id); err != nil {
			return err
		}
	}
	return nil
}

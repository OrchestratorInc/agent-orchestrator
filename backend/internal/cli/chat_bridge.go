package cli

import (
	"errors"

	"github.com/spf13/cobra"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/bridgeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// newChatBridgeCommand serves the headless Chat bridge over stdio.
func newChatBridgeCommand() *cobra.Command {
	var harness, provider, stateDir, model, mode string
	cmd := &cobra.Command{
		Use:    bridgeacp.Command,
		Short:  "Serve a headless agent CLI as an ACP Chat agent (internal)",
		Hidden: true,
		Args:   cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			recipe, err := bridgeacp.RecipeFor(domain.AgentHarness(harness))
			if err != nil {
				return usageError{err}
			}
			if provider == "" || stateDir == "" {
				return usageError{errors.New("chat-bridge requires --provider and --state-dir")}
			}
			return bridgeacp.Serve(cmd.Context(), bridgeacp.ServeConfig{
				Recipe:   recipe,
				Provider: provider,
				StateDir: stateDir,
				Model:    model,
				Mode:     ports.PermissionMode(mode),
			}, cmd.InOrStdin(), cmd.OutOrStdout())
		},
	}
	cmd.Flags().StringVar(&harness, "harness", "", "agent harness")
	cmd.Flags().StringVar(&provider, "provider", "", "provider executable")
	cmd.Flags().StringVar(&stateDir, "state-dir", "", "bridge state directory")
	cmd.Flags().StringVar(&model, "model", "", "model")
	cmd.Flags().StringVar(&mode, "mode", "", "permission mode")
	return cmd
}

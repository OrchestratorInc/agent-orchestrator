package cli

import (
	"fmt"
	"os"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
)

func newOpenCodeV2AuthCommand(c *commandContext) *cobra.Command {
	var binary string
	cmd := &cobra.Command{
		Use:    "opencode-v2-auth <login|logout>",
		Short:  "Run OpenCode 2 account setup (internal)",
		Hidden: true,
		Args:   cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			home, err := opencode.V2DataHome()
			if (args[0] != "login" && args[0] != "logout") || binary == "" ||
				err != nil || os.Getenv("OPENCODE_DB") != opencode.V2DatabasePath(home) {
				return usageError{fmt.Errorf("invalid OpenCode 2 account setup")}
			}
			return c.deps.WithOpenCodeV2Auth(cmd.Context(), binary, home, args[0], func() error {
				return c.deps.RunInteractiveCommand(cmd.Context(), binary, "", []string{"auth", args[0], "--standalone"},
					cmd.InOrStdin(), cmd.OutOrStdout(), cmd.ErrOrStderr())
			})
		},
	}
	cmd.Flags().StringVar(&binary, "executable", "", "resolved OpenCode 2 executable (internal)")
	_ = cmd.Flags().MarkHidden("executable")
	return cmd
}

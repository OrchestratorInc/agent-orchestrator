package cli

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"
)

const (
	installScriptURL = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/install.sh"
	updateScript     = `script="$(curl --proto =https --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 --max-time 120 "$1")" || exit
shift
printf '%s\n' "$script" | sh -s -- "$@"`
)

func newUpdateCommand(ctx *commandContext) *cobra.Command {
	return &cobra.Command{
		Use:   "update",
		Short: "Update ao to the newest release",
		Long: "Run the CLI installer again: it downloads the newest release (the newest nightly\n" +
			"when this ao is a nightly), checks it, and switches ao to it. An ao that comes\n" +
			"with the Orchestrator app updates with the app instead.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if !ctx.installedByScript() {
				return errors.New("the CLI installer did not install this ao. If it came with the Orchestrator app, update the app")
			}
			args := []string{"-c", updateScript, "ao-update", installScriptURL}
			if strings.Contains(Version, "-nightly.") {
				args = append(args, "--nightly")
			}
			return ctx.deps.RunInteractiveCommand(cmd.Context(), "sh", "", args, ctx.deps.In, cmd.OutOrStdout(), cmd.ErrOrStderr())
		},
	}
}

func (c *commandContext) installedByScript() bool {
	home, err := os.UserHomeDir()
	if err != nil {
		return false
	}
	releases, err := filepath.EvalSymlinks(filepath.Join(home, ".ao", "host", "releases"))
	if err != nil {
		return false
	}
	exe, err := c.deps.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	return err == nil && strings.HasPrefix(exe, releases+string(filepath.Separator))
}

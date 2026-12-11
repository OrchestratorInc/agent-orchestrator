package cli

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/spf13/cobra"
)

const (
	installScriptURL    = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/install.sh"
	selfHostedScriptURL = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/setup-self-hosted.sh"
	updateScript        = `script="$(curl --proto =https --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 --max-time 120 "$1")" || exit
shell="$2"
shift 2
printf '%s\n' "$script" | "$shell" -s -- "$@"`
)

func newUpdateCommand(ctx *commandContext) *cobra.Command {
	return &cobra.Command{
		Use:   "update",
		Short: "Update ao to the newest release",
		Long: "Run the CLI installer again: it downloads the newest release (the newest nightly\n" +
			"when this ao is a nightly), checks it, and switches ao to it. On a self-hosted\n" +
			"host it runs the host's upgrade, which also restarts the service. An ao that\n" +
			"comes with the Orchestrator app updates with the app instead.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if !ctx.installedByScript() {
				return errors.New("the CLI installer did not install this ao. If it came with the Orchestrator app, update the app")
			}
			args := []string{"-c", updateScript, "ao-update", installScriptURL, "sh"}
			if selfHostedServiceInstalled() {
				args = []string{"-c", updateScript, "ao-update", selfHostedScriptURL, "bash", "--upgrade"}
			}
			if strings.Contains(Version, "-nightly.") {
				args = append(args, "--nightly")
			}
			return ctx.deps.RunInteractiveCommand(cmd.Context(), "sh", "", args, ctx.deps.In, cmd.OutOrStdout(), cmd.ErrOrStderr())
		},
	}
}

func selfHostedServiceInstalled() bool {
	home, err := os.UserHomeDir()
	if err != nil {
		return false
	}
	file := filepath.Join(home, ".config", "systemd", "user", selfHostedServiceNames[serviceManagerSystemd])
	if runtime.GOOS == "darwin" {
		file = filepath.Join(home, "Library", "LaunchAgents", selfHostedServiceNames[serviceManagerLaunchd])
	}
	_, err = os.Stat(file)
	return err == nil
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

package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/spf13/cobra"
)

const (
	installScriptURL       = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/install.sh"
	installPowerShellURL   = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/install.ps1"
	selfHostedScriptURL    = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/setup-self-hosted.sh"
	updatePowerShellScript = `$ErrorActionPreference = "Stop"
$script = Invoke-RestMethod -Uri $installerUrl -UseBasicParsing
& ([scriptblock]::Create($script)) @installerArgs`
	updateScript = `script="$(curl --proto =https --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 --max-time 120 "$1")" || exit
# With --retry, curl on macOS 27 exits 0 after a failed download.
[ -n "$script" ] || exit 1
shell="$2"
shift 2
printf '%s\n' "$script" | "$shell" -s -- "$@"`
)

// updateGOOS is the platform the update command targets; tests override it.
var updateGOOS = runtime.GOOS

func newUpdateCommand(ctx *commandContext) *cobra.Command {
	return &cobra.Command{
		Use:   "update",
		Short: "Update ao to the newest release",
		Long: "Run the CLI installer again: it downloads the newest release (the newest nightly\n" +
			"when the installed ao is one), checks it, and switches ao to it. On a self-hosted\n" +
			"host it runs the host's upgrade, which also restarts the service. An ao that\n" +
			"comes with the Orchestrator app updates with the app instead.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			current, ok := ctx.installedByScript()
			if !ok {
				return errors.New("the CLI installer did not install this ao. If it came with the Orchestrator app, update the app")
			}
			version, err := ctx.deps.CommandOutput(cmd.Context(), current, "version")
			if err != nil {
				return fmt.Errorf("read the version of %s: %w", current, err)
			}
			if updateGOOS == "windows" {
				// install.sh is a POSIX script; Windows has no sh to run it with.
				installerArgs := []string{}
				if strings.Contains(string(version), "-nightly.") {
					installerArgs = append(installerArgs, "-Nightly")
				}
				args := []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", powerShellCommand(updatePowerShellScript, installPowerShellURL, installerArgs)}
				return ctx.deps.RunInteractiveCommand(cmd.Context(), "powershell.exe", "", args, ctx.deps.In, cmd.OutOrStdout(), cmd.ErrOrStderr())
			}
			args := []string{"-c", updateScript, "ao-update", installScriptURL, "sh"}
			if selfHostedServiceInstalled() {
				args = []string{"-c", updateScript, "ao-update", selfHostedScriptURL, "bash", "--upgrade"}
			}
			if strings.Contains(string(version), "-nightly.") {
				args = append(args, "--nightly")
			}
			return ctx.deps.RunInteractiveCommand(cmd.Context(), "sh", "", args, ctx.deps.In, cmd.OutOrStdout(), cmd.ErrOrStderr())
		},
	}
}

func powerShellCommand(body, installerURL string, installerArgs []string) string {
	quotedArgs := make([]string, 0, len(installerArgs))
	for _, arg := range installerArgs {
		quotedArgs = append(quotedArgs, "'"+strings.ReplaceAll(arg, "'", "''")+"'")
	}
	return "& { param([string]$installerUrl, [string[]]$installerArgs)\n" + body + "\n} '" + strings.ReplaceAll(installerURL, "'", "''") + "' @(" + strings.Join(quotedArgs, ",") + ")"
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

func (c *commandContext) installedByScript() (current string, ok bool) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", false
	}
	root := filepath.Join(home, ".ao", "host")
	releases, err := filepath.EvalSymlinks(filepath.Join(root, "releases"))
	if err != nil {
		return "", false
	}
	exe, err := c.deps.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	return filepath.Join(root, "current", "resources", "daemon", "ao"), err == nil && strings.HasPrefix(exe, releases+string(filepath.Separator))
}

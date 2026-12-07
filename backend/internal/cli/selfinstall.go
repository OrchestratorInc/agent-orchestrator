package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/hostinstall"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func newSelfInstallCommand(ctx *commandContext) *cobra.Command {
	var sha string
	cmd := &cobra.Command{
		Use:   "self-install <ao-host-os-arch.tar.gz>",
		Short: "Install a headless Orchestrator package under ~/.ao/host",
		Long: "Install a downloaded ao-host package: check it, unpack it as a new release under\n" +
			"~/.ao/host/releases, switch ~/.ao/host/current to it, write ~/.local/bin/ao (or\n" +
			"$AO_INSTALL_BIN_DIR/ao) unless another program owns that file, and remove old\n" +
			"releases that neither the running daemon nor a service uses.",
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
				return errors.New("ao self-install supports macOS and Linux")
			}
			return ctx.selfInstall(cmd, args[0], sha)
		},
	}
	cmd.Flags().StringVar(&sha, "sha256", "", "Refuse the package unless its SHA-256 matches")
	return cmd
}

func (c *commandContext) selfInstall(cmd *cobra.Command, bundle, sha string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	binDir := filepath.Join(home, ".local", "bin")
	if dir := strings.TrimSpace(os.Getenv("AO_INSTALL_BIN_DIR")); dir != "" {
		if binDir, err = filepath.Abs(dir); err != nil {
			return err
		}
	}
	st, err := c.inspectDaemon(cmd.Context())
	if err != nil {
		return err
	}
	var daemon hostinstall.Daemon
	switch st.State {
	case stateStopped, stateStale:
	case stateReady:
		daemon.Exe = st.ExecutablePath
		daemon.Unknown = st.ExecutablePath == ""
		if st.StartedAt != nil {
			daemon.StartedAt = *st.StartedAt
		}
	default:
		daemon.Unknown = true
	}
	res, err := hostinstall.Install(cmd.Context(), hostinstall.Options{
		Home:   home,
		BinDir: binDir,
		Bundle: bundle,
		SHA256: sha,
		Daemon: daemon,
		Now:    time.Now,
		Pid:    os.Getpid(),
		Run:    runPreflight,
	})
	if err != nil {
		return err
	}
	out := cmd.OutOrStdout()
	fmt.Fprintf(out, "Installed ao %s in %s\n", res.Version, res.Release)
	if res.Launcher != "" {
		fmt.Fprintf(out, "The ao command is %s\n", res.Launcher)
	}
	if res.LauncherSkipped != "" {
		fmt.Fprintf(out, "%s was not written by an Orchestrator installer and was left unchanged. Run %s directly.\n",
			res.LauncherSkipped, filepath.Join(hostinstall.Root(home), "current", "resources", "daemon", "ao"))
	}
	if res.DaemonRelease != "" {
		fmt.Fprintf(out, "The running daemon still uses %s. Restart it to use %s.\n", res.DaemonRelease, res.Version)
	}
	if res.PruneSkipped {
		fmt.Fprintln(out, "Kept older releases: could not tell which one the running daemon uses.")
	}
	return nil
}

func runPreflight(ctx context.Context, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	out, err := process.CommandContext(ctx, name, args...).Output()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if line, _, _ := strings.Cut(string(bytes.TrimSpace(exitErr.Stderr)), "\n"); line != "" {
			return "", fmt.Errorf("%w: %s", err, line)
		}
	}
	return string(out), err
}

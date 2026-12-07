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
	var allowDowngrade bool
	cmd := &cobra.Command{
		Use:   "self-install <ao-host-os-arch.tar.gz>",
		Short: "Install a headless Orchestrator package under ~/.ao/host",
		Long: "Install a downloaded ao-host package: check it, unpack it as a new release under\n" +
			"~/.ao/host/releases, switch ~/.ao/host/current to it, write ~/.local/bin/ao (or\n" +
			"$AO_INSTALL_BIN_DIR/ao) unless another program owns that file, and remove old\n" +
			"releases that no running program or service uses. When the Orchestrator app is\n" +
			"installed it owns ao: nothing is installed and the launcher runs the app's ao.",
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
				return errors.New("ao self-install supports macOS and Linux")
			}
			return ctx.selfInstall(cmd, args[0], sha, allowDowngrade)
		},
	}
	cmd.Flags().StringVar(&sha, "sha256", "", "Refuse the package unless its SHA-256 matches")
	cmd.Flags().BoolVar(&allowDowngrade, "allow-downgrade", false, "Install a package older than the installed one")
	return cmd
}

func (c *commandContext) selfInstall(cmd *cobra.Command, bundle, sha string, allowDowngrade bool) error {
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
	appAO := ""
	if runtime.GOOS == "darwin" {
		if app := c.resolveApp(); filepath.IsAbs(app) {
			if bundle, err := filepath.EvalSymlinks(app); err == nil && !hostinstall.Temporary(bundle) {
				appAO = filepath.Join(bundle, "Contents", "Resources", "daemon", "ao")
			}
		}
	}
	res, err := hostinstall.Install(cmd.Context(), hostinstall.Options{
		Home:           home,
		BinDir:         binDir,
		Bundle:         bundle,
		SHA256:         sha,
		AllowDowngrade: allowDowngrade,
		DaemonExe:      st.ExecutablePath,
		AppAO:          appAO,
		Now:            time.Now,
		Pid:            os.Getpid(),
		Run:            runPreflight,
		Mapped:         hostinstall.Mapped,
	})
	if err != nil {
		return err
	}
	out := cmd.OutOrStdout()
	if res.AppAO != "" {
		_, _ = fmt.Fprintf(out, "The Orchestrator app owns ao (%s, version %s) and keeps it up to date; nothing was installed.\n", res.AppAO, res.Version)
		if res.NewerThanApp != "" {
			_, _ = fmt.Fprintf(out, "This package is ao %s, newer than the app's. ao follows the app: use Check for updates in the Orchestrator app to get %s.\n", res.NewerThanApp, res.NewerThanApp)
		}
	} else {
		_, _ = fmt.Fprintf(out, "Installed ao %s in %s\n", res.Version, res.Release)
	}
	if res.Launcher != "" {
		_, _ = fmt.Fprintf(out, "The ao command is %s\n", res.Launcher)
	}
	if res.LauncherSkipped != "" {
		ao := res.AppAO
		if ao == "" {
			ao = filepath.Join(hostinstall.Root(home), "current", "resources", "daemon", "ao")
		}
		_, _ = fmt.Fprintf(out, "%s was not written by an Orchestrator installer and was left unchanged. Run %s directly.\n", res.LauncherSkipped, ao)
	}
	if res.RestartDaemon {
		_, _ = fmt.Fprintf(out, "The running daemon still uses the previous release. Restart it to use %s.\n", res.Version)
	}
	if res.PruneSkipped {
		_, _ = fmt.Fprintln(out, "Kept older releases: could not list the running programs that may use them.")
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

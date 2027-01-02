package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/spf13/cobra"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// exitNotTested is the exit code of an `ao verify` that could not test at all:
// the one that test tools use for a skipped test. It is no pass and no failure.
const exitNotTested = 77

// notTestedError is why a test could not run at all, and hint what a person can do about it.
type notTestedError struct{ reason, hint string }

func (e notTestedError) Error() string { return e.reason }

// notTested ends an `ao verify` that tested nothing.
func (c *commandContext) notTested(cmd *cobra.Command, log io.Writer, problem notTestedError) error {
	if c.json {
		if err := writeJSON(cmd.OutOrStdout(), map[string]any{"notTested": problem.reason}); err != nil {
			return err
		}
	}
	if problem.hint != "" {
		_, _ = fmt.Fprintln(log, problem.hint)
	}
	return exitError{code: exitNotTested, err: errors.New("not tested: " + problem.reason)}
}

// installNeeds makes this machine have what the recipe's commands use. A remote
// host gets it installed. A person's own computer does only when agreed, with
// --install.
func (c *commandContext) installNeeds(ctx context.Context, log io.Writer, recipe verify.Recipe, result *verify.Result, agreed bool) error {
	lacking := func() (needs []string, why string) {
		for _, need := range recipe.AllNeeds() {
			if problem := verify.Lacks(ctx, need); problem != "" {
				needs, why = append(needs, need), cmp.Or(why, problem)
			}
		}
		return needs, why
	}
	needs, why := lacking()
	if len(needs) == 0 {
		return ctx.Err()
	}
	if !onRemoteHost() && !agreed {
		hint := "An agent can set it up with the test-suite-setup skill, after you agree. Or choose a remote host, which installs what it lacks: Settings > Remote hosts > New agents start on, or `ao verify --on <machine>`."
		if os.Getenv(envSessionArtifactsDir) != "" {
			hint = "" // the machine of a Cloud session is not the person's to change
		}
		return notTestedError{why, hint}
	}
	var programs []string
	for _, need := range needs {
		if need != verify.Docker {
			programs = append(programs, need)
		}
	}
	if !result.Step(log, "Install "+strings.Join(needs, ", "), func() (string, error) {
		if len(programs) < len(needs) {
			if err := installHere(ctx, "docker", "stay"); err != nil {
				return "", fmt.Errorf("%s, and it cannot be installed: %w", why, err)
			}
		}
		if len(programs) > 0 {
			if err := installHere(ctx, "programs", programs...); err != nil {
				return "", fmt.Errorf("%s, and it cannot be installed: %w", why, err)
			}
		}
		if _, why = lacking(); why != "" {
			return "", errors.New(why + ", also after installing it")
		}
		return "", nil
	}) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return notTestedError{reason: result.Steps[len(result.Steps)-1].Detail}
	}
	return nil
}

// installRecorder makes a remote host able to record the test. A test without a
// video is still a test, so a problem is only said.
func (c *commandContext) installRecorder(ctx context.Context, log io.Writer, agreed bool) {
	if !onRemoteHost() && !agreed {
		return
	}
	for _, program := range []string{"agent-browser", "google-chrome-stable", "ffmpeg"} {
		if _, err := c.deps.LookPath(program); err == nil {
			continue
		}
		_, _ = fmt.Fprintln(log, "Installing the browser that records tests...")
		if err := installHere(ctx, "browser"); err != nil {
			_, _ = fmt.Fprintln(log, "It cannot be installed, so there is no video:", err)
		}
		return
	}
}

// onRemoteHost is whether this machine was set up as a remote host, where
// `ao remote setup` installs programs too.
func onRemoteHost() bool {
	home, err := os.UserHomeDir()
	if err != nil || runtime.GOOS != "linux" {
		return false
	}
	_, err = os.Stat(filepath.Join(home, ".config", "systemd", "user", selfHostedServiceNames[serviceManagerSystemd]))
	return err == nil
}

// installHere runs one step of the script of `ao remote setup` on this machine.
// The step goes on when ctx ends: half an installation is worse than a late one.
func installHere(ctx context.Context, step string, args ...string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(home, filepath.FromSlash(remoteSetupDir)), 0o700); err != nil {
		return err // the script's logs go there
	}
	if aoprocess.CommandContext(ctx, "sudo", "-n", "true").Run() != nil {
		return errors.New("that needs sudo without a password; on your own computer, run `sudo true && ao verify --install` in a terminal")
	}
	var output strings.Builder
	cmd := aoprocess.CommandContext(context.WithoutCancel(ctx), "bash", append([]string{"-c", string(remoteSetupScript), "setup", "do", step}, args...)...)
	cmd.Stdout, cmd.Stderr = &output, &output
	aoprocess.ConfigureTreeTermination(cmd, 0) // a group of its own, which Ctrl-C does not reach
	if err := cmd.Start(); err != nil {
		return err
	}
	ended := make(chan error, 1)
	go func() { ended <- cmd.Wait() }()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case err = <-ended:
	}
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(output.String()))
	}
	return nil
}

package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/charmbracelet/x/term"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
)

var createdGitHubPRURL = regexp.MustCompile(`^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]*$`)

// ExecuteGH is the gh executable alias entrypoint. It deliberately bypasses
// Cobra: gh owns argument parsing, help, streams, and exit codes.
func ExecuteGH() int {
	c := commandContext{deps: DefaultDeps()}
	c.deps.RunInteractiveCommand = runGHCommand
	realGH, err := agentlaunch.RealGH(os.Getenv("PATH"))
	if err != nil {
		_, _ = fmt.Fprintln(c.deps.Err, err)
		return 127
	}
	if self, err := os.Executable(); err == nil && sameBinary(self, realGH) {
		_, _ = fmt.Fprintln(c.deps.Err, "ao gh: refusing to invoke the wrapper recursively")
		return 127
	}
	return c.runGH(context.Background(), realGH, os.Args[1:])
}

func (c *commandContext) runGH(ctx context.Context, executable string, args []string) int {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	capture := sessionIDPattern.MatchString(sessionID) && os.Getenv("AO_REVIEW_SESSION_ID") == "" && ghCreatesPR(args)
	// Observing stdout through a pipe would change gh's terminal detection and
	// interactive prompts. Keep terminal invocations fully transparent.
	if file, ok := c.deps.Out.(*os.File); ok && term.IsTerminal(file.Fd()) {
		capture = false
	}
	var output ghOutput
	stdout := c.deps.Out
	if capture {
		stdout = io.MultiWriter(stdout, &output)
	}
	err := c.deps.RunInteractiveCommand(ctx, executable, "", args, c.deps.In, stdout, c.deps.Err)
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			if code := exit.ExitCode(); code >= 0 {
				return code
			}
			if status, ok := exit.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				return 128 + int(status.Signal())
			}
			return 1
		}
		_, _ = fmt.Fprintln(c.deps.Err, err)
		return 1
	}
	if capture {
		ref := strings.TrimSpace(output.String())
		if !output.overflow && createdGitHubPRURL.MatchString(ref) {
			c.registerGHPR(ctx, sessionID, ref)
		}
	}
	return 0
}

// gh accepts repository flags before and between subcommands. Consume their
// values separately so they cannot be mistaken for a command.
func ghCreatesPR(args []string) bool {
	seenPR := false
	for len(args) > 0 {
		switch {
		case args[0] == "-R" || args[0] == "--repo":
			if len(args) < 2 {
				return false
			}
			args = args[2:]
		case strings.HasPrefix(args[0], "--repo=") || strings.HasPrefix(args[0], "-R") && len(args[0]) > 2:
			args = args[1:]
		case !seenPR:
			if args[0] != "pr" {
				return false
			}
			seenPR = true
			args = args[1:]
		default:
			if args[0] != "create" && args[0] != "new" {
				return false
			}
			for i := 1; i < len(args); i++ {
				switch args[i] {
				case "--help", "-h", "--web", "-w", "--dry-run", "--web=true", "--dry-run=true", "--help=true":
					return false
				case "-a", "--assignee", "-B", "--base", "-b", "--body", "-F", "--body-file",
					"-H", "--head", "-l", "--label", "-m", "--milestone", "-p", "--project",
					"-r", "--reviewer", "-T", "--template", "-t", "--title", "-R", "--repo", "--recover":
					i++ // A separate value can itself look like a flag.
				}
			}
			return true
		}
	}
	return false
}

// Bound observation memory without truncating the real command's output.
type ghOutput struct {
	buffer   bytes.Buffer
	overflow bool
}

func (b *ghOutput) String() string { return b.buffer.String() }
func (b *ghOutput) Len() int       { return b.buffer.Len() }

func (b *ghOutput) Write(p []byte) (int, error) {
	const limit = 4096
	n := len(p)
	if n > limit-b.Len() {
		b.overflow = true
		p = p[:limit-b.Len()]
	}
	_, _ = b.buffer.Write(p)
	return n, nil
}

func (c *commandContext) registerGHPR(ctx context.Context, sessionID, ref string) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	// Hand off once. The daemon owns provider verification and retry policy.
	req := setActivityAPIRequest{PRMayHaveChanged: true, CreatedPRs: []string{ref}}
	if err := c.postJSON(ctx, "sessions/"+url.PathEscape(sessionID)+"/activity", req, nil); err != nil {
		warning := fmt.Errorf("PR created, but could not report it: %w; attach with ao session claim-pr %s %s", err, sessionID, ref)
		if errors.Is(err, errDaemonNotRunning) {
			// Ordinary hooks suppress this warning; a created PR needs recovery.
			_, _ = fmt.Fprintln(c.deps.Err, warning)
		}
		c.reportHookFailure("gh", "pr-create", sessionID, warning)
	}
}

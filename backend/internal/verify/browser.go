package verify

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// BrowserProgramVariable tells the test's `ao browser` commands that the run
// has a browser of its own, and which program drives it. The program finds the
// browser by the AGENT_BROWSER_* variables next to it.
const BrowserProgramVariable = "AO_VERIFY_BROWSER"

// pixelDensity makes the video sharp. The browser has to start with it: at a
// density that only the page has, the recorder takes screenshots instead of
// Chrome's own frames, and on a busy page clicks are late and miss.
const pixelDensity = "1.5"

// browserArgs adds pixelDensity to the person's own start options for Chrome.
func browserArgs(own string) string {
	const density = "--force-device-scale-factor=" + pixelDensity
	switch {
	case strings.TrimSpace(own) == "":
		return density
	case strings.Contains(own, "\n"):
		return strings.TrimRight(own, "\n") + "\n" + density
	default:
		return own + "," + density
	}
}

// takeBrowser holds the browser that records this run.
func (o *Options) takeBrowser(ctx context.Context) (release func(), err error) {
	if o.Browser != nil {
		return o.turn(ctx, "browser", "is using the browser")
	}
	if o.BrowserProgram == "" {
		return func() {}, nil
	}
	session := composeProject("ao-verify-", o.Checkout)
	next, err := o.turn(ctx, session+"-browser", "is testing this checkout")
	if err != nil {
		return nil, err
	}
	// The person's own agent-browser settings could name the browser they work in.
	dir := filepath.Join(o.LockDir, "browser")
	config := filepath.Join(dir, "config.json")
	if err := errors.Join(os.MkdirAll(dir, 0o700), os.WriteFile(config, []byte("{}\n"), 0o600)); err != nil {
		next()
		return nil, err
	}
	// Outlasts a test that leaves the browser alone; closes what a killed one left.
	idle := o.Recipe.testTimeout() + stopTimeout
	o.browserEnv = []string{
		BrowserProgramVariable + "=" + o.BrowserProgram,
		"AGENT_BROWSER_CONFIG=" + config,
		"AGENT_BROWSER_SOCKET_DIR=" + dir,
		"AGENT_BROWSER_SESSION=" + session,
		"AGENT_BROWSER_ARGS=" + browserArgs(os.Getenv("AGENT_BROWSER_ARGS")),
		"AGENT_BROWSER_IDLE_TIMEOUT_MS=" + strconv.FormatInt(idle.Milliseconds(), 10),
		"BREAKPAD_DUMP_LOCATION=" + filepath.Join(dir, "crashes"), // Chrome's own, else in its profile folder.
	}
	o.Browser = func(ctx context.Context, args ...string) error {
		return RunBrowserProgram(ctx, append(os.Environ(), o.browserEnv...), o.BrowserProgram, nil, io.Discard, args)
	}
	closeBrowser := func() {
		closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), stopTimeout)
		defer cancel()
		if err := o.Browser(closeCtx, "close"); err != nil {
			_, _ = fmt.Fprintln(o.Log, "The browser did not close:", err)
		}
	}
	closeBrowser() // One that a killed run left open.
	return func() {
		closeBrowser()
		next()
	}, nil
}

// drawSheet puts nine frames of the video in one picture, from its first to
// about its last. agent-browser can draw one while it records, but on a busy
// machine that falls behind and costs the video.
func drawSheet(ctx context.Context, video, sheet string, length time.Duration) {
	const frames = 9
	every := length.Seconds() * 0.97 / (frames - 1)
	filter := fmt.Sprintf(`select=isnan(prev_selected_t)+gte(t-prev_selected_t\,%.3f),scale=640:-2,tile=3x3:padding=8`, every)
	_ = aoprocess.CommandContext(ctx, "ffmpeg", "-v", "error", "-y", "-i", video, "-vf", filter, "-frames:v", "1", sheet).Run()
}

// RunBrowserProgram runs one agent-browser command. The error says what the
// program printed.
func RunBrowserProgram(ctx context.Context, env []string, program string, in io.Reader, out io.Writer, args []string) error {
	var problem bytes.Buffer
	cmd := aoprocess.CommandContext(ctx, program, args...)
	cmd.Env, cmd.Stdin, cmd.Stdout, cmd.Stderr = env, in, out, &problem
	err := cmd.Run()
	if reason := strings.TrimSpace(problem.String()); err != nil && reason != "" {
		return fmt.Errorf("%s (%w)", strings.TrimPrefix(reason, "✗ "), err)
	}
	return err
}

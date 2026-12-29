// Package verify runs a project's app, tests it and keeps the proof: a video
// of the browser, the logs and a one-page report. `ao verify` is its command.
package verify

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// RecipePath is the file, committed with the project, that says how to start
// and test its app.
const RecipePath = ".ao/verify.json"

const (
	defaultReadyTimeout = 5 * time.Minute
	defaultTestTimeout  = 10 * time.Minute
	stopTimeout         = time.Minute
	stopGrace           = 10 * time.Second
	probeEvery          = 500 * time.Millisecond
)

// Recipe is how to start, test and stop a project's app. Each command runs in
// a shell from the repository's root.
type Recipe struct {
	Version int `json:"version"`
	// Start runs the app. It may keep running, or start it in the background.
	// Every recipe has one; Run takes none for an app that runs already.
	Start string `json:"start"`
	// URL is where the app answers on this machine once it is ready.
	URL string `json:"url"`
	// Test checks the app: exit status 0 is a pass. Optional.
	Test string `json:"test,omitempty"`
	// Stop cleans up what Start leaves behind. Optional.
	Stop                string `json:"stop,omitempty"`
	ReadyTimeoutSeconds int    `json:"readyTimeoutSeconds,omitempty"`
	TestTimeoutSeconds  int    `json:"testTimeoutSeconds,omitempty"`
}

// LoadRecipe reads the recipe of the checkout at root.
func LoadRecipe(root string) (Recipe, error) {
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(RecipePath)))
	if errors.Is(err, os.ErrNotExist) {
		return Recipe{}, fmt.Errorf("no %s in this repository. It says how to start and test the app, for example:\n%s", RecipePath, example)
	}
	if err != nil {
		return Recipe{}, err
	}
	var recipe Recipe
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&recipe); err != nil {
		return Recipe{}, fmt.Errorf("%s: %w", RecipePath, err)
	}
	if recipe.Version != 1 {
		return Recipe{}, fmt.Errorf("%s: version must be 1", RecipePath)
	}
	if strings.TrimSpace(recipe.Start) == "" {
		return Recipe{}, fmt.Errorf("%s: start is missing: the command that runs the app", RecipePath)
	}
	target, err := url.Parse(recipe.URL)
	if err != nil || target.Scheme != "http" && target.Scheme != "https" || !loopback(target.Hostname()) {
		return Recipe{}, fmt.Errorf("%s: url must be an http address on this machine, such as http://127.0.0.1:3000/", RecipePath)
	}
	if recipe.ReadyTimeoutSeconds < 0 || recipe.TestTimeoutSeconds < 0 {
		return Recipe{}, fmt.Errorf("%s: a time limit cannot be negative", RecipePath)
	}
	return recipe, nil
}

const example = `{
  "version": 1,
  "start": "docker compose up --build",
  "url": "http://127.0.0.1:3000/",
  "test": "npm run test:e2e",
  "stop": "docker compose down -v"
}`

func loopback(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

// Browser drives and records the session's browser. Each call is one
// `ao browser` command.
type Browser func(ctx context.Context, args ...string) error

// Options are one run.
type Options struct {
	// Root is the checkout the app runs from.
	Root string
	// OutDir receives the report, the video and the logs.
	OutDir string
	Recipe Recipe
	// Browser records the run; nil records nothing.
	Browser Browser
	// Log receives progress and the test's own output.
	Log io.Writer
}

// Step is one part of a run.
type Step struct {
	Name    string        `json:"name"`
	OK      bool          `json:"ok"`
	Detail  string        `json:"detail,omitempty"`
	Elapsed time.Duration `json:"-"`
	Seconds float64       `json:"seconds"`
}

// Result is what a run found. OK is false when any step but the recording
// failed.
type Result struct {
	OK       bool     `json:"ok"`
	Commit   string   `json:"commit"`
	Branch   string   `json:"branch,omitempty"`
	With     []string `json:"with,omitempty"`
	Dirty    bool     `json:"dirty,omitempty"`
	Steps    []Step   `json:"steps"`
	Video    string   `json:"video,omitempty"`
	Sheet    string   `json:"contactSheet,omitempty"`
	NoVideo  string   `json:"noVideo,omitempty"`
	Report   string   `json:"report,omitempty"`
	TestLog  string   `json:"testLog,omitempty"`
	AppLog   string   `json:"appLog,omitempty"`
	Finished string   `json:"finished"`
}

func (r *Result) step(log io.Writer, name string, run func() (string, error)) bool {
	_, _ = fmt.Fprintf(log, "%s...\n", name)
	began := time.Now()
	detail, err := run()
	elapsed := time.Since(began)
	if err != nil {
		detail = err.Error()
	}
	r.Steps = append(r.Steps, Step{Name: name, OK: err == nil, Detail: detail, Elapsed: elapsed, Seconds: elapsed.Seconds()})
	state := "ok"
	if err != nil {
		state = "failed: " + detail
	}
	_, _ = fmt.Fprintf(log, "%s: %s (%.1fs)\n", name, state, elapsed.Seconds())
	return err == nil
}

// Run starts the app, waits until it answers, records the browser while the
// test runs, and stops the app again, also when ctx ends early. A recipe
// without Start tests the app that already runs at its URL and leaves it
// running. result keeps what the caller already knows about the checkout.
func Run(ctx context.Context, opts Options, result *Result) error {
	if err := os.MkdirAll(opts.OutDir, 0o755); err != nil { //nolint:gosec // the session's deliverables
		return err
	}
	if opts.Recipe.Start == "" {
		if !result.step(opts.Log, "Reach the app", func() (string, error) {
			return opts.Recipe.URL, waitReady(ctx, opts.Recipe, nil)
		}) {
			return nil
		}
		return opts.check(ctx, result)
	}
	appLog, err := os.Create(filepath.Join(opts.OutDir, "app.log"))
	if err != nil {
		return err
	}
	defer func() { _ = appLog.Close() }()
	result.AppLog = "app.log"

	appCtx, stopApp := context.WithCancel(ctx)
	defer stopApp()
	app := shell(appCtx, opts.Root, opts.Recipe.Start)
	app.Stdout, app.Stderr = appLog, appLog
	exited := make(chan error, 1)
	started := false
	defer func() {
		if started {
			opts.stop(ctx, app, stopApp, exited, appLog, result)
		}
	}()
	ready := result.step(opts.Log, "Start the app", func() (string, error) {
		// Else an app left running earlier would be the one that is tested.
		if answers(ctx, &http.Client{Timeout: 5 * time.Second}, opts.Recipe.URL) {
			return "", fmt.Errorf("something already answers at %s; stop it first", opts.Recipe.URL)
		}
		if err := app.Start(); err != nil {
			return "", err
		}
		started = true
		go func() { exited <- app.Wait() }()
		return opts.Recipe.URL, waitReady(ctx, opts.Recipe, exited)
	})
	if !ready {
		return nil
	}
	return opts.check(ctx, result)
}

// check records the browser while the test runs.
func (o Options) check(ctx context.Context, result *Result) error {
	stopRecording := o.record(ctx, result)
	result.OK = result.step(o.Log, "Test it", func() (string, error) { return o.test(ctx, result) })
	stopRecording()
	return ctx.Err()
}

// shell runs command as the project's own setup commands run, in a process
// group of its own that ends with ctx.
func shell(ctx context.Context, dir, command string) *exec.Cmd {
	cmd := aoprocess.CommandContext(ctx, "sh", "-c", command)
	aoprocess.ConfigureTreeTermination(cmd, stopGrace)
	// A program the command left behind must not keep its output open.
	cmd.WaitDelay = stopGrace + time.Second
	cmd.Dir = dir
	return cmd
}

// waitReady returns once the app answers its URL. A Start command that ends
// well may have started the app in the background; one that fails has not.
// exited is nil for an app that Run did not start.
func waitReady(ctx context.Context, recipe Recipe, exited chan error) error {
	limit := defaultReadyTimeout
	if recipe.ReadyTimeoutSeconds > 0 {
		limit = time.Duration(recipe.ReadyTimeoutSeconds) * time.Second
	}
	deadline := time.After(limit)
	client := &http.Client{Timeout: 5 * time.Second}
	for {
		if answers(ctx, client, recipe.URL) {
			return nil
		}
		select {
		case err := <-exited:
			exited <- err
			if err != nil {
				return fmt.Errorf("the start command failed (%w); see app.log", err)
			}
			exited = nil
		case <-deadline:
			return fmt.Errorf("the app did not answer at %s within %s", recipe.URL, limit)
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(probeEvery):
		}
	}
}

func answers(ctx context.Context, client *http.Client, target string) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, http.NoBody)
	if err != nil {
		return false
	}
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	_ = res.Body.Close()
	return res.StatusCode < http.StatusInternalServerError
}

// record opens the app in the session's browser and films it until the
// returned function is called. A session whose browser cannot record is still
// verified, and the report says there is no video.
func (o Options) record(ctx context.Context, result *Result) (stop func()) {
	if o.Browser == nil {
		result.NoVideo = "this session has no browser that can record"
		return func() {}
	}
	video := filepath.Join(o.OutDir, "video.mp4")
	sheet := filepath.Join(o.OutDir, "video.contact-sheet.png")
	_ = os.Remove(video)
	_ = os.Remove(sheet)
	err := o.Browser(ctx, "open", o.Recipe.URL)
	if err == nil {
		err = o.Browser(ctx, "record", "start", video, "--cursor", "--contact-sheet")
	}
	if err != nil {
		result.NoVideo = "the browser could not record: " + err.Error()
		return func() {}
	}
	return func() {
		// Stop the recording also when the run was interrupted.
		stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), stopTimeout)
		defer cancel()
		if err := o.Browser(stopCtx, "record", "stop"); err != nil {
			result.NoVideo = "the browser could not save the video: " + err.Error()
			return
		}
		if _, err := os.Stat(video); err != nil {
			result.NoVideo = "the browser saved no video"
			return
		}
		result.Video = filepath.Base(video)
		if _, err := os.Stat(sheet); err == nil {
			result.Sheet = filepath.Base(sheet)
		}
	}
}

func (o Options) test(ctx context.Context, result *Result) (string, error) {
	if strings.TrimSpace(o.Recipe.Test) == "" {
		return "the app answers; the recipe has no test", nil
	}
	limit := defaultTestTimeout
	if o.Recipe.TestTimeoutSeconds > 0 {
		limit = time.Duration(o.Recipe.TestTimeoutSeconds) * time.Second
	}
	log, err := os.Create(filepath.Join(o.OutDir, "test.log"))
	if err != nil {
		return "", err
	}
	defer func() { _ = log.Close() }()
	result.TestLog = "test.log"
	testCtx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	cmd := shell(testCtx, o.Root, o.Recipe.Test)
	cmd.Env = append(os.Environ(), "AO_VERIFY_URL="+o.Recipe.URL, "AO_VERIFY_DIR="+o.OutDir)
	out := io.MultiWriter(log, o.Log)
	cmd.Stdout, cmd.Stderr = out, out
	err = cmd.Run()
	aoprocess.CleanupTree(cmd)
	if errors.Is(testCtx.Err(), context.DeadlineExceeded) {
		return "", fmt.Errorf("the test did not end within %s", limit)
	}
	if err != nil {
		return "", fmt.Errorf("the test failed (%w); see test.log", err)
	}
	return o.Recipe.Test, nil
}

// stop runs the recipe's Stop and ends the Start command.
func (o Options) stop(ctx context.Context, app *exec.Cmd, stopApp func(), exited <-chan error, appLog io.Writer, result *Result) {
	result.step(o.Log, "Stop the app", func() (string, error) {
		stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), stopTimeout)
		defer cancel()
		var err error
		if strings.TrimSpace(o.Recipe.Stop) != "" {
			cmd := shell(stopCtx, o.Root, o.Recipe.Stop)
			cmd.Stdout, cmd.Stderr = appLog, appLog
			err = cmd.Run()
		}
		stopApp()
		<-exited
		aoprocess.CleanupTree(app)
		if err != nil {
			result.OK = false
			return "", fmt.Errorf("the stop command failed (%w); see app.log", err)
		}
		return "", nil
	})
}

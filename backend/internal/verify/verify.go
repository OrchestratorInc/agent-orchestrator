// Package verify runs a project's app, tests it and keeps the proof: a video
// of the browser, the logs and a one-page report. `ao verify` is its command.
package verify

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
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
	personTimeout       = time.Hour
	stopTimeout         = time.Minute
	demoTimeout         = 5 * time.Minute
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
	// ${AO_VERIFY_PORT} in it is a free port, so that runs can overlap.
	URL string `json:"url"`
	// Test checks the app: exit status 0 is a pass. Optional.
	Test string `json:"test,omitempty"`
	// Stop cleans up what Start leaves behind. Optional.
	Stop                string `json:"stop,omitempty"`
	ReadyTimeoutSeconds int    `json:"readyTimeoutSeconds,omitempty"`
	TestTimeoutSeconds  int    `json:"testTimeoutSeconds,omitempty"`
	// Repos are other repositories the app needs to run, as "owner/name" by a
	// short name. Each command gets the path of a checkout in
	// AO_VERIFY_REPO_<NAME>. Optional.
	Repos map[string]string `json:"repos,omitempty"`
	// Needs are the programs that the commands use, such as docker and python3.
	// A remote host gets the ones it lacks. Optional: a command that says
	// docker needs Docker.
	Needs []string `json:"needs,omitempty"`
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
	target, err := url.Parse(strings.ReplaceAll(recipe.URL, portVariable, strconv.Itoa(firstPort)))
	if err != nil || target.Scheme != "http" && target.Scheme != "https" || !loopback(target.Hostname()) {
		return Recipe{}, fmt.Errorf("%s: url must be an http address on this machine, such as http://127.0.0.1:%s/ or http://127.0.0.1:3000/", RecipePath, portVariable)
	}
	if recipe.ReadyTimeoutSeconds < 0 || recipe.TestTimeoutSeconds < 0 {
		return Recipe{}, fmt.Errorf("%s: a time limit cannot be negative", RecipePath)
	}
	if err := errors.Join(checkRepos(recipe.Repos), checkNeeds(recipe.Needs)); err != nil {
		return Recipe{}, fmt.Errorf("%s: %w", RecipePath, err)
	}
	return recipe, nil
}

const example = `{
  "version": 1,
  "start": "docker compose up --build",
  "url": "http://127.0.0.1:${AO_VERIFY_PORT}/",
  "test": "npm run test:e2e",
  "stop": "docker compose down -v"
}
with the port in compose.yaml: "127.0.0.1:${AO_VERIFY_PORT:-3000}:3000"`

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
	// Checkout is the one the run was asked for, when Root is a throwaway copy.
	Checkout string
	// OutDir receives the report, the video and the logs.
	OutDir string
	// LockDir keeps this machine's runs out of each other's way.
	LockDir string
	Recipe  Recipe
	// Repos are the checkouts of the recipe's other repositories.
	Repos []Repo
	// Browser records the run. The machine's runs share it, so they take turns.
	Browser Browser
	// Size is the size of the browser's page. Zero leaves a browser that is not
	// the run's own at the size it has.
	Size image.Point
	// BrowserProgram is agent-browser, which gives the run a browser of its own
	// when Browser is nil. Without either, nothing is recorded.
	BrowserProgram string
	// Show gets the running app's address when a person takes part in the test,
	// and returns how to take it away again. The test starts once it is shown:
	// AO_VERIFY_WITH_ME then tells it so, and it has time to wait for them.
	Show func(address string) (hide func(), err error)
	// Log receives progress and the test's own output.
	Log io.Writer
	// Env is the environment of the recipe's commands; nil is what they need of
	// this process's.
	Env []string

	port, project string
	browserEnv    []string
	kept          bool
}

// WithPersonEnv is set for a test that can ask a person to do a step.
const WithPersonEnv = "AO_VERIFY_WITH_ME"

// StartStep is the step that starts the app.
const StartStep = "Start the app"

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
	OK     bool   `json:"ok"`
	Commit string `json:"commit"`
	Branch string `json:"branch,omitempty"`
	With   []With `json:"with,omitempty"`
	Dirty  bool   `json:"dirty,omitempty"`
	// Base is the newest default branch that was merged in for the test.
	Base  *Base  `json:"base,omitempty"`
	Repos []Repo `json:"repos,omitempty"`
	// RecipeEdits are the files of .ao that the tested change edits itself.
	RecipeEdits []string `json:"recipeEdits,omitempty"`
	// Machine is the one it ran on, when that is not the computer it was asked
	// for on.
	Machine string `json:"machine,omitempty"`
	// WithPerson is a run in which a person could do steps of the test.
	WithPerson bool   `json:"withPerson,omitempty"`
	Steps      []Step `json:"steps"`
	Video      string `json:"video,omitempty"`
	// Recording is the whole recording when Video is a demo made from it.
	Recording string `json:"recording,omitempty"`
	Sheet     string `json:"contactSheet,omitempty"`
	NoVideo   string `json:"noVideo,omitempty"`
	// OpenPorts are ports of the app that other computers can reach.
	OpenPorts []string `json:"openPorts,omitempty"`
	Report    string   `json:"report,omitempty"`
	TestLog   string   `json:"testLog,omitempty"`
	AppLog    string   `json:"appLog,omitempty"`
	Finished  string   `json:"finished"`
}

// Step runs one part of a run, and tells and keeps how it went.
func (r *Result) Step(log io.Writer, name string, run func() (string, error)) bool {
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
// Runs in different checkouts overlap; in one checkout they take turns.
func Run(ctx context.Context, opts Options, result *Result) error {
	if err := os.MkdirAll(opts.OutDir, 0o755); err != nil { //nolint:gosec // the session's deliverables
		return err
	}
	if opts.Checkout == "" {
		opts.Checkout = opts.Root
	}
	if opts.Recipe.Start == "" {
		if !result.Step(opts.Log, "Reach the app", func() (string, error) {
			return opts.Recipe.URL, waitReady(ctx, opts.Recipe, nil)
		}) {
			return nil
		}
		return opts.check(ctx, result, nil)
	}
	appLog, err := os.Create(filepath.Join(opts.OutDir, "app.log"))
	if err != nil {
		return err
	}
	defer func() { _ = appLog.Close() }()
	result.AppLog = "app.log"

	opts.project = composeProject("ao-verify-", opts.Checkout)
	app, err := opts.launch(ctx, appLog, "app.log", result)
	if err != nil {
		return err
	}
	defer app.end()
	if !app.ready {
		return nil
	}
	if len(result.OpenPorts) > 0 {
		_, _ = fmt.Fprintf(opts.Log, "Warning: %s\n", openPortsProblem(result.OpenPorts))
	}
	return opts.check(ctx, result, app.exited)
}

// launched is an app that launch started. exited gets the start command's
// result; end stops the app.
type launched struct {
	ready  bool
	exited chan error
	end    func()
}

// launch waits for its turn, starts the app and waits until it answers. Its
// output goes to appLog, which a person finds at logName.
func (o *Options) launch(ctx context.Context, appLog io.Writer, logName string, result *Result) (*launched, error) {
	doing := "is testing this checkout"
	if o.kept {
		doing = "still stops this checkout's app"
	}
	nextInCheckout, err := o.turn(ctx, o.project, doing)
	if err != nil {
		return nil, err
	}
	nextOnPort, err := o.takePort(ctx)
	if err != nil {
		nextInCheckout()
		return nil, err
	}
	finished := o.clearLeftovers(ctx)

	appCtx, stopApp := context.WithCancel(ctx)
	cmd := o.command(appCtx, o.Recipe.Start)
	cmd.Stdout, cmd.Stderr = appLog, appLog
	app := &launched{exited: make(chan error, 1)}
	started := false
	app.end = func() {
		if !started || o.stop(ctx, cmd, stopApp, app.exited, appLog, logName, result) {
			finished()
		}
		stopApp()
		nextOnPort()
		nextInCheckout()
	}
	app.ready = result.Step(o.Log, StartStep, func() (string, error) {
		// Else an app left running earlier would be the one that is tested.
		if answers(ctx, &http.Client{Timeout: 5 * time.Second}, o.Recipe.URL) {
			return "", fmt.Errorf("something already answers at %s; stop it first", o.Recipe.URL)
		}
		if err := cmd.Start(); err != nil {
			return "", err
		}
		started = true
		go func() { app.exited <- cmd.Wait() }()
		err := waitReady(ctx, o.Recipe, app.exited)
		if err != nil && ctx.Err() == nil {
			err = fmt.Errorf("%w; see %s", err, logName)
			for _, need := range o.Recipe.AllNeeds() {
				if problem := Lacks(ctx, need); problem != "" {
					err = fmt.Errorf("%s: %w", problem, err)
				}
			}
		}
		return o.Recipe.URL, err
	})
	if app.ready {
		result.OpenPorts = o.openPorts(ctx)
	}
	return app, nil
}

// check records the browser while the test runs. exited gets the start
// command's result when the run started the app.
func (o *Options) check(ctx context.Context, result *Result, exited chan error) error {
	release, err := o.takeBrowser(ctx)
	if err != nil {
		return err
	}
	defer release()
	stopRecording := o.record(ctx, result)
	if o.Show != nil {
		result.WithPerson = true
		var hide func()
		defer func() {
			if hide != nil {
				hide()
			}
		}()
		if !result.Step(o.Log, "Show the app to the person", func() (_ string, err error) {
			hide, err = o.Show(o.Recipe.URL)
			return o.Recipe.URL, err
		}) {
			stopRecording()
			return ctx.Err()
		}
	}
	result.OK = result.Step(o.Log, "Test it", func() (string, error) { return o.test(ctx, result) })
	select {
	case err := <-exited:
		exited <- err
		// One that ended well has started the app in the background.
		if err != nil && ctx.Err() == nil {
			result.OK = result.Step(o.Log, "Keep the app running", func() (string, error) {
				return "", fmt.Errorf("the app stopped before the test was over (%w); see app.log", err)
			})
		}
	default:
	}
	stopRecording()
	return ctx.Err()
}

// command runs one of the recipe's commands as the project's own setup commands
// run, in a process group of its own that ends with ctx.
func (o *Options) command(ctx context.Context, line string) *exec.Cmd {
	cmd := shell(ctx, line)
	aoprocess.ConfigureTreeTermination(cmd, stopGrace)
	// A program the command left behind must not keep its output open.
	cmd.WaitDelay = stopGrace + time.Second
	cmd.Dir = o.Root
	cmd.Env = append(o.environment(), "AO_VERIFY_URL="+o.Recipe.URL)
	for _, repo := range o.Repos {
		cmd.Env = append(cmd.Env, repo.Env()+"="+repo.Dir)
	}
	if o.OutDir != "" {
		cmd.Env = append(cmd.Env, "AO_VERIFY_DIR="+o.OutDir)
	}
	if o.port != "" {
		cmd.Env = append(cmd.Env, "AO_VERIFY_PORT="+o.port, "COMPOSE_PROJECT_NAME="+o.project)
	}
	return cmd
}

func (o *Options) environment() []string {
	if o.Env != nil {
		return slices.Clone(o.Env)
	}
	return recipeEnvironment(os.Environ())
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
				return fmt.Errorf("the start command failed (%w)", err)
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
func (o *Options) record(ctx context.Context, result *Result) (stop func()) {
	if o.Browser == nil {
		result.NoVideo = "this computer lacks agent-browser, which records the test; the test-suite-setup skill sets it up"
		return func() {}
	}
	video := filepath.Join(o.OutDir, "video.mp4")
	sheet := filepath.Join(o.OutDir, "video.contact-sheet.png")
	recording := filepath.Join(o.OutDir, recordingFile)
	for _, old := range []string{video, sheet, recording, filepath.Join(o.OutDir, subtitlesFile)} {
		_ = os.Remove(old)
	}
	start := []string{"record", "start", video, "--cursor"}
	own := len(o.browserEnv) > 0
	if !own {
		start = append(start, "--contact-sheet")
	}
	// Before the recording starts: a later change squeezes the picture.
	size := o.Size
	if own && size == (image.Point{}) {
		size = image.Pt(1280, 720)
	}
	var err error
	if size != (image.Point{}) {
		page := []string{"set", "viewport", strconv.Itoa(size.X), strconv.Itoa(size.Y)}
		if own {
			page = append(page, pixelDensity)
		}
		err = o.Browser(ctx, page...)
	}
	if err == nil {
		err = o.Browser(ctx, "open", o.Recipe.URL)
	}
	if err == nil {
		err = o.Browser(ctx, start...)
	}
	if err != nil {
		result.NoVideo = "the browser could not record: " + err.Error()
		return func() {}
	}
	started := time.Now()
	return func() {
		length := time.Since(started)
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
		parts := scenes(o.OutDir, started, length, !result.OK)
		spoken := os.Remove(filepath.Join(o.OutDir, subtitlesFile)) == nil
		if !spoken {
			_, _ = fmt.Fprintln(o.Log, "The video has no subtitles: say what each step shows with `ao verify say`.")
			if own {
				drawSheet(stopCtx, video, sheet, length)
			}
		} else {
			o.demo(ctx, result, video, recording, sheet, parts)
		}
		if _, err := os.Stat(sheet); err == nil {
			result.Sheet = filepath.Base(sheet)
		}
	}
}

// demo replaces the video by one of its scenes, and keeps the recording. What
// the test cut is never shown as the video, so without a demo there is none.
func (o *Options) demo(ctx context.Context, result *Result, video, recording, sheet string, parts []scene) {
	_, _ = fmt.Fprintf(o.Log, "Making the video of %d scenes...\n", len(parts))
	demoCtx, cancel := context.WithTimeout(ctx, demoTimeout)
	defer cancel()
	err := os.Rename(video, recording)
	if err == nil {
		result.Recording = filepath.Base(recording)
		if err = makeDemo(demoCtx, recording, video, sheet, result.Label(), parts); err == nil {
			return
		}
	}
	for _, unfinished := range []string{video, sheet} {
		_ = os.Remove(unfinished)
	}
	result.Video, result.NoVideo = "", "it could not be made from the recording: "+err.Error()
}

func (o *Options) testTimeout() time.Duration {
	limit := defaultTestTimeout
	if o.Recipe.TestTimeoutSeconds > 0 {
		limit = time.Duration(o.Recipe.TestTimeoutSeconds) * time.Second
	}
	if o.Show != nil {
		limit += personTimeout
	}
	return limit
}

// runTree runs the command and ends what it left running. A command that
// succeeded has not failed because something it left kept its output open.
func runTree(cmd *exec.Cmd) error {
	err := cmd.Run()
	aoprocess.CleanupTree(cmd)
	if errors.Is(err, exec.ErrWaitDelay) {
		return nil
	}
	return err
}

func (o *Options) test(ctx context.Context, result *Result) (string, error) {
	if strings.TrimSpace(o.Recipe.Test) == "" {
		return "the app answers; the recipe has no test", nil
	}
	limit := o.testTimeout()
	log, err := os.Create(filepath.Join(o.OutDir, "test.log"))
	if err != nil {
		return "", err
	}
	defer func() { _ = log.Close() }()
	result.TestLog = "test.log"
	testCtx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	cmd := o.command(testCtx, o.Recipe.Test)
	if o.browserEnv != nil {
		cmd.Env = append(cmd.Env, o.browserEnv...)
	} else {
		cmd.Env = append(cmd.Env, sessionBrowser(os.Environ())...)
	}
	if o.Show != nil {
		cmd.Env = append(cmd.Env, WithPersonEnv+"=1")
	}
	out := io.MultiWriter(log, o.Log)
	cmd.Stdout, cmd.Stderr = out, out
	err = runTree(cmd)
	if errors.Is(testCtx.Err(), context.DeadlineExceeded) {
		return "", fmt.Errorf("the test did not end within %s", limit)
	}
	if err != nil {
		return "", fmt.Errorf("the test failed (%w); see test.log", err)
	}
	return o.Recipe.Test, nil
}

// stop runs the recipe's Stop and ends the Start command.
func (o *Options) stop(ctx context.Context, app *exec.Cmd, stopApp func(), exited <-chan error, appLog io.Writer, logName string, result *Result) bool {
	return result.Step(o.Log, "Stop the app", func() (string, error) {
		stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), stopTimeout)
		defer cancel()
		var err error
		if strings.TrimSpace(o.Recipe.Stop) != "" {
			cmd := o.command(stopCtx, o.Recipe.Stop)
			cmd.Stdout, cmd.Stderr = appLog, appLog
			err = runTree(cmd)
		}
		stopApp()
		<-exited
		aoprocess.CleanupTree(app)
		if err != nil {
			result.OK = false
			return "", fmt.Errorf("the stop command failed (%w); see %s", err, logName)
		}
		// The next run must not meet this app on its way out.
		for deadline := time.Now().Add(stopGrace); listening(stopCtx, address(o.Recipe.URL)); time.Sleep(probeEvery / 10) {
			if time.Now().After(deadline) {
				result.OK = false
				return "", fmt.Errorf("it still answers at %s; the recipe's stop must end it", o.Recipe.URL)
			}
		}
		return "", nil
	})
}

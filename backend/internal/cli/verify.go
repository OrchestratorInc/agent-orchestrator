package cli

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"image"
	"io"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// envSessionArtifactsDir is the folder a Cloud session's deliverables go in.
const envSessionArtifactsDir = "AO_SESSION_ARTIFACTS_DIR"

func newVerifyCommand(ctx *commandContext) *cobra.Command {
	var with, trust, repos []string
	var run verifyRun
	var withMe bool
	var size string
	cmd := &cobra.Command{
		Use:   "verify [-- <test command>]",
		Short: "Start this project's app, test it, and keep a video and a report as proof",
		Long: "Start the project's app, wait until it answers, run its test while the browser is\n" +
			"recorded, stop the app, and write a report with the video, the steps and the test's\n" +
			"output. The command fails when the app does not start or the test fails.\n\n" +
			"The repository's " + verify.RecipePath + " says how to start and test the app. A command after --\n" +
			"replaces its test, for example a script of `ao browser` steps for the change at hand.\n" +
			"The test gets the app's address in AO_VERIFY_URL and a folder for more files in\n" +
			"AO_VERIFY_DIR. Its `ao verify say` lines become the subtitles of the video.\n\n" +
			"Several sessions can test on one machine at once. A recipe whose url has\n" +
			"${AO_VERIFY_PORT} gets a free port for each run; runs on a fixed port take turns.\n" +
			"Each checkout has its own Docker Compose project.\n\n" +
			"The change is tested as it would land: in a throwaway copy of this checkout with the\n" +
			"newest default branch of origin merged in. The copy also has what is not committed, but\n" +
			"not what Git ignores. No branch and no file of this checkout changes. --base names the\n" +
			"branch that the pull request goes to when it is another one. --as-is tests this folder\n" +
			"itself, without that branch.\n\n" +
			"--with also merges other branches or pull requests into the copy, to test them together.\n" +
			"Their code runs with this machine's sign-ins, so a pull request from a fork needs --trust\n" +
			"too: give it only for one that the person asked you to test.\n\n" +
			"A recipe can name other repositories the app needs, such as a server's client, in repos.\n" +
			"The run checks out their newest default branch, with the changes of --with that are\n" +
			"theirs (owner/name#12) merged in. --repo tests a folder instead, in a copy like this one's.\n\n" +
			"The run is on the machine that new agents start on (Settings, Remote hosts), or on this\n" +
			"computer when none is chosen. --on names another one. That machine gets the copy, and the\n" +
			"report and the video come back here. A remote host installs Docker, a recording browser and\n" +
			"other programs of the recipe's needs first when it lacks them. On your own computer only\n" +
			"--install does that, on Linux: Docker then makes you equal to root there.\n" +
			"When the test cannot run at all, the command says why and exits 77: nothing was tested, and\n" +
			"nothing failed.\n\n" +
			"--with-me is for a run in which a person does some steps, such as a sign-in or an\n" +
			"approval. It opens the running app in the session's Browser tab, or prints its address,\n" +
			"and the test hands over with `ao verify ask`.\n\n" +
			"--url tests an app that already runs at that address, such as a preview of the branch\n" +
			"on another machine. Nothing is started or stopped.\n\n" +
			"In a Cloud session the report and the video are added to the session's artifacts.\n" +
			"Elsewhere the video needs agent-browser, Google Chrome and ffmpeg on the machine. The\n" +
			"run then has a browser of its own, which the test's `ao browser` commands use.",
		Example: `  ao verify
  ao verify -- ./e2e/checkout-flow.sh
  ao verify --size 390x844 -- ./e2e/phone-menu.sh
  ao verify --with feature/cart --with '#12'
  ao verify --with '#12' --with acme/shop-app#34
  ao verify --with '#56' --trust '#56'
  ao verify --repo app=../shop-app
  ao verify --on build-box
  ao verify --with-me -- ./e2e/approve.sh
  ao verify --base release-2
  ao verify --as-is
  ao verify --url http://127.0.0.1:41234/`,
		Args: func(cmd *cobra.Command, args []string) error {
			if len(args) > 0 && cmd.ArgsLenAtDash() != 0 {
				return usageError{errors.New("put the test command after --")}
			}
			if target, err := url.Parse(run.url); run.url != "" && (err != nil || target.Host == "" || target.Scheme != "http" && target.Scheme != "https") {
				return usageError{errors.New("--url must be an http address")}
			}
			if run.install && (runtime.GOOS != "linux" || os.Getenv(envSessionArtifactsDir) != "") {
				return usageError{errors.New("--install is for a Linux computer of your own; the test-suite-setup skill says what to do elsewhere")}
			}
			var err error
			if run.size, err = pageSize(size); err != nil {
				return usageError{err}
			}
			if run.with, run.folders, err = verifyChanges(with, trust, repos); err != nil {
				return usageError{err}
			}
			if len(args) > 0 {
				run.test = shellCommandLine(args)
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			// SIGHUP is a closed terminal, such as an ended session's: the app stops then too.
			runCtx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
			defer stop()
			if withMe {
				run.show = func(log io.Writer, address string) (func(), error) { return ctx.showApp(runCtx, log, address), nil }
			}
			return ctx.verify(runCtx, cmd, run)
		},
	}
	cmd.Flags().StringArrayVar(&with, "with", nil, "also merge this branch or pull request before testing: a branch, #12 or owner/name#12 (repeatable)")
	cmd.Flags().StringArrayVar(&trust, "trust", nil, "test this pull request of --with also when it comes from a fork (repeatable)")
	cmd.Flags().StringArrayVar(&repos, "repo", nil, "use this folder for a repository of the recipe, as name=folder (repeatable)")
	cmd.Flags().StringVar(&run.base, "base", "", "merge this branch of origin in, instead of its default one")
	cmd.Flags().BoolVar(&run.asIs, "as-is", false, "test this folder itself, without the newest default branch")
	cmd.Flags().StringVar(&run.outDir, "out", "", "folder for the report, video and logs (default: the session's artifacts, or a temporary folder)")
	cmd.Flags().StringVar(&run.url, "url", "", "test the app that already runs at this address")
	cmd.Flags().StringVar(&size, "size", "", "the browser page's size, such as 390x844 for a phone (default: 1280x720 in a browser of the run's own)")
	cmd.Flags().StringVar(&run.machine, "on", "", "test on this machine of your account, by `NAME` or ID from ao hosts, or on this computer with here (default: where new agents start)")
	cmd.Flags().BoolVar(&run.install, "install", false, "install what the test lacks on this computer too (Linux, with sudo)")
	cmd.Flags().BoolVar(&withMe, "with-me", false, "a person takes part: show them the running app, and let the test wait for their steps")
	cmd.MarkFlagsMutuallyExclusive("url", "on")
	cmd.MarkFlagsMutuallyExclusive("url", "with")
	cmd.MarkFlagsMutuallyExclusive("url", "repo")
	cmd.MarkFlagsMutuallyExclusive("url", "as-is", "base")
	cmd.MarkFlagsMutuallyExclusive("as-is", "with")
	cmd.AddCommand(newVerifySayCommand(), newVerifyCutCommand(), newVerifyAskCommand())
	return markJSON(cmd)
}

func newVerifySayCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "say <subtitle>",
		Short: "Start a scene with this subtitle in the video of the test that runs",
		Long: "Start a scene with this subtitle in the video of the `ao verify` run whose test calls\n" +
			"this. The picture waits until the subtitle is read, then shows what the test does next.\n" +
			"What comes before the first scene is left out, and so is waiting.\n\n" +
			"Outside a run it only prints the line, so a test's script also works alone.",
		Example: `  ao verify say "An empty cart says so, and offers the shop"`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			text := strings.TrimSpace(args[0])
			if text == "" {
				return usageError{errors.New("say what the next step shows; `ao verify cut` leaves a part out")}
			}
			if utf8.RuneCountInString(text) > longSubtitle {
				_, _ = fmt.Fprintf(cmd.ErrOrStderr(), "Longer than %d characters: the video may cut it off. Say one thing for each step.\n", longSubtitle)
			}
			_, _ = fmt.Fprintln(cmd.OutOrStdout(), "== "+text)
			return sayInVideo(text)
		},
	}
}

func newVerifyCutCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "cut",
		Short: "Leave what follows out of the video, up to the next `ao verify say`",
		Args:  cobra.NoArgs,
		RunE:  func(*cobra.Command, []string) error { return sayInVideo("") },
	}
}

func newVerifyAskCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "ask <step>",
		Short: "Hand a step of the test over to the person who takes part",
		Long: "Say what the person who takes part in the `ao verify --with-me` run should do now. The\n" +
			"command does not wait: the test then waits for what their step changes.\n\n" +
			"It fails when no person takes part, so that the test does the step itself.",
		Example: `  ao verify ask "Approve the request" || ao browser click "#approve"
  until ao browser wait --text "Approved"; do sleep 1; done`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if os.Getenv(verify.WithPersonEnv) == "" {
				return errors.New("no person takes part (--with-me): the test does this step itself")
			}
			_, _ = fmt.Fprintln(cmd.OutOrStdout(), "YOUR TURN: "+strings.TrimSpace(args[0]))
			return nil
		},
	}
}

// takePerson waits until no other test of this session has its person.
func takePerson(ctx context.Context, lockDir string, log io.Writer) (next func(), err error) {
	session := os.Getenv("AO_SESSION_ID")
	if session == "" {
		return func() {}, nil
	}
	lock, err := datadirlock.WaitNamed(ctx, lockDir, "person-"+url.PathEscape(session)+".lock", func(int) {
		_, _ = fmt.Fprintln(log, "Another ao verify of this session has the person's attention. Waiting for it to finish...")
	})
	if err != nil {
		return nil, err
	}
	return func() { _ = lock.Release() }, nil
}

// showApp shows the running app to the person who takes part in its test. hide
// gives the session's Browser tab back what it showed before.
func (c *commandContext) showApp(ctx context.Context, log io.Writer, address string) (hide func()) {
	_, _ = fmt.Fprintf(log, "The person who takes part finds the app at %s\n", address)
	if os.Getenv("AO_SESSION_ID") == "" {
		return nil
	}
	hide, err := c.borrowPreview(ctx, address)
	if err != nil {
		_, _ = fmt.Fprintln(log, "It did not open in the session's Browser tab:", err)
		return nil
	}
	_, _ = fmt.Fprintln(log, "It is open in the session's Browser tab.")
	return hide
}

// longSubtitle is about two lines below a 1280 x 720 page.
const longSubtitle = 120

func sayInVideo(text string) error {
	dir := os.Getenv("AO_VERIFY_DIR")
	if dir == "" {
		return nil
	}
	return verify.Say(dir, text)
}

// pageSize reads "390x844". An empty value is no size.
func pageSize(value string) (image.Point, error) {
	if value == "" {
		return image.Point{}, nil
	}
	width, height, _ := strings.Cut(strings.ToLower(value), "x")
	size := image.Point{}
	var errX, errY error
	size.X, errX = strconv.Atoi(width)
	size.Y, errY = strconv.Atoi(height)
	if errX != nil || errY != nil || size.X < 200 || size.Y < 200 || size.X > 3840 || size.Y > 3840 {
		return image.Point{}, errors.New("--size must be a page's width and height, such as 390x844")
	}
	return size, nil
}

// verifyChanges reads the values of --with, --trust and --repo.
func verifyChanges(with, trust, repos []string) ([]verify.With, map[string]string, error) {
	changes := make([]verify.With, len(with))
	for i, value := range with {
		var err error
		if changes[i], err = verify.ParseWith(value); err != nil {
			return nil, nil, err
		}
	}
	for _, value := range trust {
		trusted, err := verify.ParseWith(value)
		if err != nil {
			return nil, nil, err
		}
		i := slices.IndexFunc(changes, func(change verify.With) bool {
			return change.Ref == trusted.Ref && strings.EqualFold(change.Repository, trusted.Repository) &&
				(change.Host == trusted.Host || change.Host == "" || trusted.Host == "")
		})
		if i < 0 {
			return nil, nil, fmt.Errorf("--trust %s: no --with names it; write it the same way there", value)
		}
		changes[i].Trusted = true
		// SplitWith refuses a host that is not origin's.
		changes[i].Host = cmp.Or(changes[i].Host, trusted.Host)
	}
	folders := map[string]string{}
	for _, value := range repos {
		name, folder, _ := strings.Cut(value, "=")
		if name == "" || folder == "" {
			return nil, nil, fmt.Errorf("--repo takes a name of the recipe's repos and a folder, such as app=../shop-app, not %q", value)
		}
		folders[name] = folder
	}
	return changes, folders, nil
}

// verifyRun is what one `ao verify` was asked for.
type verifyRun struct {
	with    []verify.With
	folders map[string]string
	outDir  string
	url     string
	size    image.Point
	test    string
	// machine is the one to test on: "" for the person's choice, hereMachine
	// for this one.
	machine string
	// base is the branch of origin to merge in, or "" for its default one. asIs
	// is a test of the folder itself.
	base string
	asIs bool
	// install is the person's yes to installing here what the test lacks.
	install bool
	// checkout is the person's own one when the test runs in a copy of it.
	checkout string
	// sources are what the copies were made from: the tested one's has no name,
	// and the ones of --repo have the recipe's.
	sources map[string]verify.Source
	// show shows the app to the person who takes part, and returns how to take it
	// away. It is nil when nobody does.
	show func(log io.Writer, address string) (hide func(), err error)
}

// hereMachine is this computer as the value of --on.
const hereMachine = "here"

func (c *commandContext) verify(ctx context.Context, cmd *cobra.Command, run verifyRun) error {
	root, err := verify.Git(ctx, ".", "rev-parse", "--show-toplevel")
	if err != nil {
		return errors.New("ao verify runs in a Git checkout")
	}
	// Progress goes to standard error with --json, whose output is the result.
	log := cmd.OutOrStdout()
	if c.json {
		log = cmd.ErrOrStderr()
	}
	_, dataDir, _, err := config.ResolvePaths()
	if err != nil {
		return err
	}
	if run.machine == "" && run.url == "" {
		if run.machine, err = c.verifyMachine(ctx); err != nil {
			return err
		}
	}
	artifacts, name := verifyArtifactsDir(dataDir), "verify"
	if len(run.with) > 0 {
		name = "verify-together"
	}
	switch {
	case run.outDir != "":
		run.outDir, err = filepath.Abs(run.outDir)
	case artifacts != "":
		run.outDir = filepath.Join(artifacts, name)
	default:
		run.outDir, err = os.MkdirTemp("", "ao-verify-report-")
	}
	if err != nil {
		return err
	}
	if err := os.MkdirAll(run.outDir, 0o755); err != nil { //nolint:gosec // the session's deliverables
		return err
	}
	there := run.machine != "" && run.machine != hereMachine
	if err := testCommandArrives(ctx, root, run.test, there, run.asIs || run.url != ""); err != nil {
		return usageError{err}
	}
	run.checkout = root
	if run.show != nil {
		// The session has one Browser tab: with two apps in it, the person would end up at one that stopped.
		next, err := takePerson(ctx, verify.LockDir(dataDir), log)
		if err != nil {
			return err
		}
		defer next()
	}
	var result *verify.Result
	if run.url == "" && !run.asIs {
		var remove func()
		root, remove, result, err = c.withNewest(ctx, log, root, &run)
		defer remove()
	}
	switch {
	case result != nil || err != nil:
	case there:
		result, err = c.verifyThere(ctx, log, root, run)
	default:
		result, err = c.verifyHere(ctx, log, root, dataDir, run)
	}
	var impossible notTestedError
	if errors.As(err, &impossible) {
		return c.notTested(cmd, log, impossible)
	}
	if err != nil {
		return err
	}
	return c.finishVerify(ctx, cmd, log, run.outDir, result, artifacts != "" && inFolder(artifacts, run.outDir))
}

// verifyHere tests the checkout at root on this machine and writes the report to run.outDir.
func (c *commandContext) verifyHere(ctx context.Context, log io.Writer, root, dataDir string, run verifyRun) (*verify.Result, error) {
	own, others, err := verify.SplitWith(ctx, root, run.with)
	if err != nil {
		return nil, usageError{err}
	}
	if err := verify.RefuseForks(ctx, root, own); err != nil {
		return nil, notTestedError{reason: err.Error()}
	}
	source, known := run.sources[""]
	if !known {
		if source, err = verify.SourceOf(ctx, root); err != nil {
			return nil, err
		}
	}
	result := &verify.Result{Branch: source.Branch, Commit: source.Commit, Dirty: source.Dirty, Base: source.Base, With: own}
	title, checkout := "Test of "+filepath.Base(root), root
	if len(run.with) > 0 {
		title = "Combined test of " + filepath.Base(root)
	}
	var recipe verify.Recipe
	report := func() (*verify.Result, error) {
		result.Finished = time.Now().UTC().Format("2006-01-02 15:04 UTC")
		return result, verify.WriteReport(run.outDir, title, recipe, result)
	}
	if len(own) > 0 {
		remove := func() {}
		names := make([]string, len(own))
		for i, change := range own {
			names[i] = change.Name
		}
		if !result.Step(log, "Merge "+strings.Join(names, ", "), func() (_ string, err error) {
			checkout, remove, err = verify.Combine(ctx, root, own)
			return "", err
		}) {
			return report()
		}
		defer remove()
	}
	// A running app and a test of its own need no recipe.
	if recipe, err = verify.LoadRecipe(checkout); err != nil && (run.url == "" || run.test == "") {
		return nil, usageError{err}
	}
	result.RecipeEdits = verify.RecipeEdits(ctx, checkout, source.Base)
	// Before the needs: they are those of the test that runs.
	if run.test != "" {
		recipe.Test = run.test
	}
	if run.url != "" {
		recipe.Start, recipe.Stop, recipe.URL, recipe.Repos = "", "", run.url, nil
	} else if err := c.installNeeds(ctx, log, recipe, result, run.install); err != nil {
		return nil, err
	}
	if err := verify.CheckNames(recipe.Repos, run.folders, others); err != nil {
		return nil, usageError{err}
	}
	if err := verify.RefuseForks(ctx, root, others); err != nil {
		return nil, notTestedError{reason: err.Error()}
	}
	if len(recipe.Repos) > 0 {
		remove := func() {}
		if !result.Step(log, "Check out the other repositories", func() (_ string, err error) {
			result.Repos, remove, err = verify.CheckOutRepos(ctx, root, verify.LockDir(dataDir), recipe.Repos, run.folders, others)
			for i, repo := range result.Repos {
				if source, ok := run.sources[repo.Name]; ok {
					result.Repos[i].Branch, result.Repos[i].Commit, result.Repos[i].Dirty, result.Repos[i].Base = source.Branch, source.Commit, source.Dirty, source.Base
				}
			}
			return "", err
		}) {
			return report()
		}
		defer remove()
	}
	opts := verify.Options{Root: checkout, Checkout: cmp.Or(run.checkout, root), OutDir: run.outDir, LockDir: verify.LockDir(dataDir),
		Recipe: recipe, Repos: result.Repos, Size: run.size, Browser: c.verifyBrowser(), Log: log}
	if run.show != nil {
		opts.Show = func(address string) (func(), error) { return run.show(log, address) }
	}
	if opts.Browser == nil {
		c.installRecorder(ctx, log, run.install)
		if program, err := c.deps.LookPath("agent-browser"); err == nil {
			opts.BrowserProgram = program
		}
	}
	if err := verify.Run(ctx, opts, result); err != nil {
		return nil, err
	}
	if known && slices.ContainsFunc(result.Steps, func(step verify.Step) bool { return step.Name == verify.StartStep && !step.OK }) {
		_, _ = fmt.Fprintln(log, "The app starts from a copy without submodules and the files that Git ignores, such as .env and installed packages: the recipe's start makes what it needs. --as-is tests this folder itself.")
	}
	return report()
}

// verifyArtifactsDir is the folder of the session this runs in, or "". Cloud names it in the environment; the daemon of
// a person's own machine keeps it in the data directory.
func verifyArtifactsDir(dataDir string) string {
	if dir := strings.TrimSpace(os.Getenv(envSessionArtifactsDir)); dir != "" {
		return dir
	}
	id := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if id == "" {
		return ""
	}
	dir := sessionartifacts.Dir(dataDir, domain.SessionID(id))
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return ""
	}
	return dir
}

// inFolder is whether path is folder or something in it.
func inFolder(folder, path string) bool {
	rel, err := filepath.Rel(folder, path)
	return err == nil && filepath.IsLocal(rel)
}

// shellCommandLine is args as one shell command. A single argument is already
// one, as in `ao verify -- 'npm run a && npm run b'`.
func shellCommandLine(args []string) string {
	if len(args) == 1 {
		return args[0]
	}
	quoted := make([]string, len(args))
	for i, arg := range args {
		quoted[i] = "'" + strings.ReplaceAll(arg, "'", `'\''`) + "'"
	}
	return strings.Join(quoted, " ")
}

// verifyBrowser is the browser service of a Cloud session or a remote host,
// which can record. The desktop's own browser cannot.
func (c *commandContext) verifyBrowser() verify.Browser {
	remote, _, err := remoteBrowserForward(os.Getenv, []string{"browser", "status"})
	if err != nil || remote == nil {
		return nil
	}
	return func(ctx context.Context, args ...string) error {
		var out bytes.Buffer
		deps := c.deps
		deps.Out = &out
		err := runRemoteBrowserCommand(ctx, deps, *remote, args)
		return browserFailure(out.String(), err)
	}
}

// browserFailure adds the last line the browser printed to err: the error of
// a failed command is only its exit status, and the reason is in its output.
func browserFailure(output string, err error) error {
	if err == nil {
		return nil
	}
	lines := strings.Split(strings.TrimSpace(output), "\n")
	reason := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(lines[len(lines)-1]), "✗"))
	if reason == "" {
		return err
	}
	return fmt.Errorf("%s (%w)", reason, err)
}

func (c *commandContext) finishVerify(ctx context.Context, cmd *cobra.Command, log io.Writer, outDir string, result *verify.Result, register bool) error {
	if register {
		files := []string{filepath.Join(outDir, result.Report)}
		if result.Video != "" {
			files = append(files, filepath.Join(outDir, result.Video))
		}
		if err := c.artifactAdd(ctx, log, files, false); err != nil {
			_, _ = fmt.Fprintln(log, "The report was not added to the session's artifacts:", err)
		}
	}
	if c.json {
		if err := writeJSON(cmd.OutOrStdout(), map[string]any{"result": result, "dir": outDir}); err != nil {
			return err
		}
	} else {
		_, _ = fmt.Fprintf(log, "\nReport: %s\n", filepath.Join(outDir, result.Report))
		if result.Video != "" {
			_, _ = fmt.Fprintf(log, "Video:  %s\n", filepath.Join(outDir, result.Video))
		} else if result.NoVideo != "" {
			_, _ = fmt.Fprintf(log, "No video: %s\n", result.NoVideo)
		}
		if note := result.RecipeNote(); note != "" {
			_, _ = fmt.Fprintln(log, note)
		}
	}
	if !result.OK {
		return errors.New("verify failed")
	}
	if !c.json {
		_, _ = fmt.Fprintln(log, "Verified.")
	}
	return nil
}

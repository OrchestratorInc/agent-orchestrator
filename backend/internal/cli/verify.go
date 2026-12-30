package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"io"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// envSessionArtifactsDir is the folder a Cloud session's deliverables go in.
const envSessionArtifactsDir = "AO_SESSION_ARTIFACTS_DIR"

func newVerifyCommand(ctx *commandContext) *cobra.Command {
	var with, repos []string
	var outDir, runningURL, size string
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
			"--with merges other branches or pull requests into a throwaway checkout of the current\n" +
			"commit and tests them together. It changes no branch and no file of this checkout. Changes\n" +
			"that are not committed are left out.\n\n" +
			"A recipe can name other repositories the app needs, such as a server's client, in repos.\n" +
			"The run checks out their newest default branch, with the changes of --with that are\n" +
			"theirs (owner/name#12) merged in. --repo uses a folder instead, as it is.\n\n" +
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
  ao verify --repo app=../shop-app
  ao verify --url http://127.0.0.1:41234/`,
		Args: func(cmd *cobra.Command, args []string) error {
			if len(args) > 0 && cmd.ArgsLenAtDash() != 0 {
				return usageError{errors.New("put the test command after --")}
			}
			if target, err := url.Parse(runningURL); runningURL != "" && (err != nil || target.Host == "" || target.Scheme != "http" && target.Scheme != "https") {
				return usageError{errors.New("--url must be an http address")}
			}
			if _, err := pageSize(size); err != nil {
				return usageError{err}
			}
			if _, _, err := verifyChanges(with, repos); err != nil {
				return usageError{err}
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			// SIGHUP is a closed terminal, such as an ended session's: the app stops then too.
			runCtx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
			defer stop()
			page, err := pageSize(size)
			if err != nil {
				return usageError{err}
			}
			return ctx.verify(runCtx, cmd, with, repos, outDir, runningURL, page, args)
		},
	}
	cmd.Flags().StringArrayVar(&with, "with", nil, "also merge this branch or pull request before testing: a branch, #12 or owner/name#12 (repeatable)")
	cmd.Flags().StringArrayVar(&repos, "repo", nil, "use this folder for a repository of the recipe, as name=folder (repeatable)")
	cmd.Flags().StringVar(&outDir, "out", "", "folder for the report, video and logs (default: the session's artifacts, or a temporary folder)")
	cmd.Flags().StringVar(&runningURL, "url", "", "test the app that already runs at this address")
	cmd.Flags().StringVar(&size, "size", "", "the browser page's size, such as 390x844 for a phone (default: 1280x720 in a browser of the run's own)")
	cmd.MarkFlagsMutuallyExclusive("url", "with")
	cmd.MarkFlagsMutuallyExclusive("url", "repo")
	cmd.AddCommand(newVerifySayCommand(), newVerifyCutCommand())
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

// verifyChanges reads the values of --with and --repo.
func verifyChanges(with, repos []string) ([]verify.With, map[string]string, error) {
	changes := make([]verify.With, len(with))
	for i, value := range with {
		var err error
		if changes[i], err = verify.ParseWith(value); err != nil {
			return nil, nil, err
		}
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

func (c *commandContext) verify(ctx context.Context, cmd *cobra.Command, with, repos []string, outDir, runningURL string, size image.Point, test []string) error {
	root, err := verify.Git(ctx, ".", "rev-parse", "--show-toplevel")
	if err != nil {
		return errors.New("ao verify runs in a Git checkout")
	}
	changes, folders, err := verifyChanges(with, repos)
	if err != nil {
		return usageError{err}
	}
	own, others := verify.SplitWith(ctx, root, changes)
	result := &verify.Result{}
	for _, change := range own {
		result.With = append(result.With, change.Name)
	}
	if result.Commit, err = verify.Git(ctx, root, "rev-parse", "HEAD"); err != nil {
		return err
	}
	result.Branch, _ = verify.Git(ctx, root, "branch", "--show-current")
	uncommitted, err := verify.Git(ctx, root, "status", "--porcelain")
	if err != nil {
		return err
	}
	// Progress goes to standard error with --json, whose output is the result.
	log := cmd.OutOrStdout()
	if c.json {
		log = cmd.ErrOrStderr()
	}
	title := "Test of " + filepath.Base(root)
	_, dataDir, _, err := config.ResolvePaths()
	if err != nil {
		return err
	}
	artifacts, name := verifyArtifactsDir(dataDir), "verify"
	checkout := root
	if len(changes) > 0 {
		title, name = "Combined test of "+filepath.Base(root), "verify-together"
	}
	if len(own) == 0 {
		result.Dirty = uncommitted != ""
	} else if uncommitted != "" {
		_, _ = fmt.Fprintln(log, "Changes that are not committed are left out of a combined test.")
	}
	switch {
	case outDir != "":
		outDir, err = filepath.Abs(outDir)
	case artifacts != "":
		outDir = filepath.Join(artifacts, name)
	default:
		outDir, err = os.MkdirTemp("", "ao-verify-report-")
	}
	if err != nil {
		return err
	}
	register := artifacts != "" && inFolder(artifacts, outDir)
	if err := os.MkdirAll(outDir, 0o755); err != nil { //nolint:gosec // the session's deliverables
		return err
	}
	var recipe verify.Recipe
	if len(own) > 0 {
		remove := func() {}
		if !result.Step(log, "Merge "+strings.Join(result.With, ", "), func() (_ string, err error) {
			checkout, remove, err = verify.Combine(ctx, root, own)
			return "", err
		}) {
			return c.finishVerify(ctx, cmd, log, outDir, title, recipe, result, register)
		}
		defer remove()
	}
	// A running app and a test of its own need no recipe.
	if recipe, err = verify.LoadRecipe(checkout); err != nil && (runningURL == "" || len(test) == 0) {
		return usageError{err}
	}
	if runningURL != "" {
		recipe.Start, recipe.Stop, recipe.URL, recipe.Repos = "", "", runningURL, nil
	}
	if len(recipe.Repos)+len(others)+len(folders) > 0 {
		remove := func() {}
		if !result.Step(log, "Check out the other repositories", func() (_ string, err error) {
			result.Repos, remove, err = verify.CheckOutRepos(ctx, root, verify.LockDir(dataDir), recipe.Repos, folders, others)
			return "", err
		}) {
			return c.finishVerify(ctx, cmd, log, outDir, title, recipe, result, register)
		}
		defer remove()
	}
	if len(test) > 0 {
		recipe.Test = shellCommandLine(test)
	}
	browserProgram, err := c.deps.LookPath("agent-browser")
	if err != nil {
		browserProgram = ""
	}
	opts := verify.Options{Root: checkout, Checkout: root, OutDir: outDir, LockDir: verify.LockDir(dataDir),
		Recipe: recipe, Repos: result.Repos, Size: size, Browser: c.verifyBrowser(), BrowserProgram: browserProgram, Log: log}
	if err := verify.Run(ctx, opts, result); err != nil {
		return err
	}
	return c.finishVerify(ctx, cmd, log, outDir, title, recipe, result, register)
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

func (c *commandContext) finishVerify(ctx context.Context, cmd *cobra.Command, log io.Writer, outDir, title string, recipe verify.Recipe, result *verify.Result, register bool) error {
	result.Finished = time.Now().UTC().Format("2006-01-02 15:04 UTC")
	if err := verify.WriteReport(outDir, title, recipe, result); err != nil {
		return err
	}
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
	}
	if !result.OK {
		return errors.New("verify failed")
	}
	if !c.json {
		_, _ = fmt.Fprintln(log, "Verified.")
	}
	return nil
}

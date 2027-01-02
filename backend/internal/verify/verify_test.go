//go:build !windows

package verify

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestHelperApp is the app under test: this test binary, started by the
// recipe's Start command.
func TestHelperApp(t *testing.T) {
	addr := os.Getenv("VERIFY_TEST_APP")
	if addr == "" {
		t.Skip("run by the other tests")
	}
	http.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { _, _ = fmt.Fprint(w, "hello") })
	_ = http.ListenAndServe(addr, nil) //nolint:gosec // a test's own server
}

func freeAddr(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	return l.Addr().String()
}

func appRecipe(t *testing.T) (Recipe, string) {
	t.Helper()
	addr := freeAddr(t)
	return Recipe{Version: 1, URL: "http://" + addr + "/", ReadyTimeoutSeconds: 20,
		Start: fmt.Sprintf("VERIFY_TEST_APP=%s exec '%s' -test.run='^TestHelperApp$'", addr, os.Args[0])}, addr
}

// stopped is whether nothing listens at addr soon: a killed program's socket
// closes a moment after the signal.
func stopped(addr string) bool {
	for range 30 {
		if !listening(context.Background(), addr) {
			return true
		}
		time.Sleep(100 * time.Millisecond)
	}
	return false
}

// filmingBrowser saves a video when a recording it started is stopped.
func filmingBrowser(calls *[]string) Browser {
	video := ""
	return func(_ context.Context, args ...string) error {
		*calls = append(*calls, strings.Join(args[:min(2, len(args))], " "))
		if args[0] == "record" && args[1] == "start" {
			video = args[2]
		}
		if args[0] == "record" && args[1] == "stop" {
			_ = os.WriteFile(strings.TrimSuffix(video, ".mp4")+".contact-sheet.png", []byte("png"), 0o600)
			return os.WriteFile(video, []byte("mp4"), 0o600)
		}
		return nil
	}
}

func run(ctx context.Context, t *testing.T, recipe Recipe, browser Browser) (*Result, string) {
	t.Helper()
	out := t.TempDir()
	result := &Result{Commit: "0123456789abcdef"}
	var log bytes.Buffer
	if err := Run(ctx, Options{Root: t.TempDir(), OutDir: out, LockDir: t.TempDir(), Recipe: recipe, Browser: browser, Log: &log}, result); err != nil && ctx.Err() == nil {
		t.Fatalf("run: %v\n%s", err, log.String())
	}
	return result, out
}

func failedStep(result *Result) string {
	for _, step := range result.Steps {
		if !step.OK {
			return step.Name + ": " + step.Detail
		}
	}
	return ""
}

// The recorder misses clicks when only the page has a density of its own.
func TestTheBrowserStartsWithTheDensityOfTheVideo(t *testing.T) {
	const density = "--force-device-scale-factor=1.5"
	for own, want := range map[string]string{
		"":                          density,
		"--no-sandbox,--lang=de":    "--no-sandbox,--lang=de," + density,
		"--no-sandbox\n--lang=de\n": "--no-sandbox\n--lang=de\n" + density,
	} {
		if got := browserArgs(own); got != want {
			t.Errorf("%q: %q, want %q", own, got, want)
		}
	}
	recipe, _ := appRecipe(t)
	var pages []string
	browser := func(_ context.Context, args ...string) error {
		if args[0] == "set" {
			pages = append(pages, strings.Join(args, " "))
		}
		return nil
	}
	if err := Run(t.Context(), Options{Root: t.TempDir(), OutDir: t.TempDir(), LockDir: t.TempDir(), Recipe: recipe, Browser: browser, Size: image.Pt(390, 844), Log: io.Discard}, &Result{}); err != nil {
		t.Fatal(err)
	}
	if want := []string{"set viewport 390 844"}; !slices.Equal(pages, want) {
		t.Errorf("a browser that was started elsewhere got %q, want %q", pages, want)
	}
}

func TestRunTestsTheAppAndKeepsTheProof(t *testing.T) {
	recipe, addr := appRecipe(t)
	recipe.Test = `echo "testing $AO_VERIFY_URL"; echo extra > "$AO_VERIFY_DIR/extra.txt"`
	var calls []string
	result, out := run(t.Context(), t, recipe, filmingBrowser(&calls))
	if !result.OK || result.Video != "video.mp4" || result.Sheet == "" {
		t.Fatalf("result = %+v, failed step %q", result, failedStep(result))
	}
	if want := []string{"open " + recipe.URL, "record start", "record stop"}; !slices.Equal(calls, want) {
		t.Fatalf("browser calls = %q, want %q", calls, want)
	}
	if log, _ := os.ReadFile(filepath.Join(out, "test.log")); string(log) != "testing "+recipe.URL+"\n" {
		t.Fatalf("test log = %q", log)
	}
	if _, err := os.Stat(filepath.Join(out, "extra.txt")); err != nil {
		t.Fatal("the test could not add a file to the proof")
	}
	if !stopped(addr) {
		t.Fatal("the app still runs")
	}
}

func TestTheRecipesCommandsGetAShortEnvironment(t *testing.T) {
	recipe, _ := appRecipe(t)
	dir := t.TempDir()
	dump := func(name string) string { return "env > '" + filepath.Join(dir, name) + "'" }
	recipe.Start = dump("start") + "; " + recipe.Start
	recipe.Test, recipe.Stop = dump("test"), dump("stop")
	for _, name := range []string{"PAYMENT_API_KEY", "AO_BROWSER_CAPABILITY", "AO_RUN_FILE", "AO_VERIFY_OPTION", "DOCKER_CERT_PATH", "https_proxy"} {
		t.Setenv(name, "set")
	}
	if result, _ := run(t.Context(), t, recipe, nil); !result.OK {
		t.Fatal(failedStep(result))
	}
	for command, want := range map[string]string{
		"start": "AO_RUN_FILE AO_VERIFY_OPTION DOCKER_CERT_PATH https_proxy",
		"test":  "AO_BROWSER_CAPABILITY AO_RUN_FILE AO_VERIFY_OPTION DOCKER_CERT_PATH https_proxy",
		"stop":  "AO_RUN_FILE AO_VERIFY_OPTION DOCKER_CERT_PATH https_proxy",
	} {
		env, err := os.ReadFile(filepath.Join(dir, command))
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for line := range strings.Lines(string(env)) {
			if name, ok := strings.CutSuffix(line, "=set\n"); ok {
				got = append(got, name)
			}
		}
		slices.Sort(got)
		if strings.Join(got, " ") != want {
			t.Errorf("%s gets %q, want %q", command, got, want)
		}
	}
}

func TestAFailedTestStillKeepsTheProofAndStopsTheApp(t *testing.T) {
	recipe, addr := appRecipe(t)
	recipe.Test = "echo wrong total; exit 1"
	var calls []string
	result, _ := run(t.Context(), t, recipe, filmingBrowser(&calls))
	if result.OK || !strings.HasPrefix(failedStep(result), "Test it: the test failed") || result.Video == "" {
		t.Fatalf("result = %+v", result)
	}
	if !stopped(addr) {
		t.Fatal("the app still runs")
	}
}

func TestAnAppThatDoesNotStart(t *testing.T) {
	recipe, _ := appRecipe(t)
	recipe.Start, recipe.Test = "echo no database; exit 3", "true"
	began := time.Now()
	result, out := run(t.Context(), t, recipe, nil)
	if result.OK || !strings.Contains(failedStep(result), "the start command failed (exit status 3)") {
		t.Fatalf("result = %+v", result)
	}
	if time.Since(began) > 10*time.Second {
		t.Fatal("waited for an app that had already failed")
	}
	if log, _ := os.ReadFile(filepath.Join(out, "app.log")); string(log) != "no database\n" {
		t.Fatalf("app log = %q", log)
	}
}

// Else a copy left running from an earlier run would be tested instead.
func TestAnAppAlreadyRunningIsNotTested(t *testing.T) {
	recipe, addr := appRecipe(t)
	server := &http.Server{Addr: addr} //nolint:gosec // a test's own server
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve(listener) }()
	defer func() { _ = server.Close() }()
	result, _ := run(t.Context(), t, recipe, nil)
	if result.OK || !strings.Contains(failedStep(result), "already answers") {
		t.Fatalf("result = %+v", result)
	}
}

func TestAnAppThatRunsElsewhereIsTestedAndLeftRunning(t *testing.T) {
	app := httptest.NewServer(http.NotFoundHandler())
	defer app.Close()
	var calls []string
	result, out := run(t.Context(), t, Recipe{URL: app.URL, Test: `echo "testing $AO_VERIFY_URL"`}, filmingBrowser(&calls))
	if !result.OK || len(result.Steps) != 2 || result.AppLog != "" || result.Video == "" {
		t.Fatalf("result = %+v, failed step %q", result, failedStep(result))
	}
	if log, _ := os.ReadFile(filepath.Join(out, "test.log")); string(log) != "testing "+app.URL+"\n" {
		t.Fatalf("test log = %q", log)
	}
	if !answers(t.Context(), app.Client(), app.URL) {
		t.Fatal("the run stopped an app it did not start")
	}
	app.Close()
	if result, _ := run(t.Context(), t, Recipe{URL: app.URL, ReadyTimeoutSeconds: 1}, nil); result.OK || !strings.Contains(failedStep(result), "did not answer") {
		t.Fatalf("an app that is gone: %+v", result)
	}
}

func TestStartInTheBackgroundAndStop(t *testing.T) {
	recipe, addr := appRecipe(t)
	marker := filepath.Join(t.TempDir(), "stopped")
	recipe.Start = "( " + strings.Replace(recipe.Start, "exec ", "", 1) + " ) >/dev/null 2>&1 &"
	recipe.Stop = "echo done > '" + marker + "'"
	result, _ := run(t.Context(), t, recipe, nil)
	if !result.OK {
		t.Fatalf("failed: %s", failedStep(result))
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatal("the stop command did not run")
	}
	if !stopped(addr) {
		t.Fatal("the app still runs")
	}
}

// An agent's tool ends a command that takes too long: nothing may stay behind.
func TestAnInterruptedRunCleansUp(t *testing.T) {
	recipe, addr := appRecipe(t)
	recipe.Test = "sleep 60"
	ctx, cancel := context.WithCancel(t.Context())
	var calls []string
	film := filmingBrowser(&calls)
	result, _ := run(ctx, t, recipe, func(ctx context.Context, args ...string) error {
		if len(args) > 1 && args[1] == "start" {
			time.AfterFunc(300*time.Millisecond, cancel)
		}
		return film(ctx, args...)
	})
	if result.OK || !slices.Contains(calls, "record stop") || !stopped(addr) {
		t.Fatalf("ok %v, calls %q, app running %v", result.OK, calls, listening(t.Context(), addr))
	}
}

func TestAnInterruptedRunClosesItsOwnBrowser(t *testing.T) {
	recipe, _ := appRecipe(t)
	recipe.Test = "sleep 60"
	dir := t.TempDir()
	program, calls := filepath.Join(dir, "agent-browser"), filepath.Join(dir, "calls")
	if err := os.WriteFile(program, []byte("#!/bin/sh\necho \"$1 $2\" >>'"+calls+"'\n"), 0o700); err != nil { //nolint:gosec // it is run
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	log, ended := &liveLog{}, make(chan error, 1)
	go func() {
		ended <- Run(ctx, Options{Root: dir, OutDir: dir, LockDir: filepath.Join(dir, "locks"), Recipe: recipe, BrowserProgram: program, Log: log}, &Result{})
	}()
	log.waitFor(t, "Test it...")
	cancel()
	if err := <-ended; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(calls); !strings.HasSuffix(string(got), "record stop\nclose \n") {
		t.Fatalf("calls = %q", got)
	}
}

// overlapping starts a run beside the others in the test. Its log is live.
func overlapping(t *testing.T, opts Options) (log *liveLog, done <-chan *Result) {
	t.Helper()
	log = &liveLog{}
	opts.OutDir, opts.Log = t.TempDir(), log
	if opts.Root == "" {
		opts.Root = t.TempDir()
	}
	ended := make(chan *Result, 1)
	go func() {
		result := &Result{}
		if err := Run(t.Context(), opts, result); err != nil {
			t.Errorf("run: %v", err)
		}
		ended <- result
	}()
	return log, ended
}

type liveLog struct {
	mu   sync.Mutex
	text strings.Builder
}

func (l *liveLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(p)
}

func (l *liveLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

func (l *liveLog) waitFor(t *testing.T, text string) {
	t.Helper()
	for range 200 {
		if strings.Contains(l.String(), text) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("the log never says %q:\n%s", text, l)
}

func touch(t *testing.T, path string) {
	t.Helper()
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
}

// until is a shell command that ends once the file at path exists.
func until(path string) string { return "while [ ! -e '" + path + "' ]; do sleep 0.05; done" }

func TestRunsWithTheirOwnPortOverlap(t *testing.T) {
	locks, both := t.TempDir(), t.TempDir()
	recipe := Recipe{URL: "http://127.0.0.1:${AO_VERIFY_PORT}/", ReadyTimeoutSeconds: 20,
		Start: fmt.Sprintf("VERIFY_TEST_APP=127.0.0.1:$AO_VERIFY_PORT exec '%s' -test.run='^TestHelperApp$'", os.Args[0]),
		Stop:  `echo "$AO_VERIFY_PORT $COMPOSE_PROJECT_NAME" > "$AO_VERIFY_TEST_STOP"`}
	t.Setenv("AO_VERIFY_TEST_STOP", filepath.Join(both, "stop"))
	var logs []*liveLog
	var results []<-chan *Result
	for _, name := range []string{"a", "b"} {
		other := map[string]string{"a": "b", "b": "a"}[name]
		mine := recipe
		mine.Test = `echo "port $AO_VERIFY_PORT project $COMPOSE_PROJECT_NAME url $AO_VERIFY_URL."; touch '` + filepath.Join(both, name) + "'; " + until(filepath.Join(both, other))
		mine.TestTimeoutSeconds = 20
		log, done := overlapping(t, Options{LockDir: locks, Recipe: mine})
		logs, results = append(logs, log), append(results, done)
	}
	var seen []string
	for i := range results {
		if result := <-results[i]; !result.OK {
			t.Fatalf("failed: %s\n%s", failedStep(result), logs[i])
		}
		var port, project, url string
		_, line, _ := strings.Cut(logs[i].String(), "\nport ")
		if _, err := fmt.Sscanf("port "+line, "port %s project %s url %s", &port, &project, &url); err != nil {
			t.Fatalf("%v in %s", err, logs[i])
		}
		if url != "http://127.0.0.1:"+port+"/." || !strings.HasPrefix(project, "ao-verify-") {
			t.Fatalf("port %s, project %s, url %s", port, project, url)
		}
		seen = append(seen, port, project)
	}
	if seen[0] == seen[2] || seen[1] == seen[3] {
		t.Fatalf("the runs shared a port or a Compose project: %q", seen)
	}
	if stop, _ := os.ReadFile(filepath.Join(both, "stop")); !strings.Contains(string(stop), " ao-verify-") {
		t.Fatalf("the stop command got %q", stop)
	}
}

func TestRunsOnOnePortTakeTurns(t *testing.T) {
	recipe, addr := appRecipe(t)
	locks, dir := t.TempDir(), t.TempDir()
	// The app is left to the run's clean-up, so its port closes late.
	recipe.Start = "( " + strings.Replace(recipe.Start, "exec ", "", 1) + " ) >/dev/null 2>&1 &"
	first, second := recipe, recipe
	first.Test = "touch '" + filepath.Join(dir, "testing") + "'; " + until(filepath.Join(dir, "go"))
	log1, done1 := overlapping(t, Options{LockDir: locks, Recipe: first})
	log1.waitFor(t, "Test it...")
	log2, done2 := overlapping(t, Options{LockDir: locks, Recipe: second})
	_, port, _ := net.SplitHostPort(addr)
	log2.waitFor(t, fmt.Sprintf("Another ao verify (process %d) uses port %s. Waiting", os.Getpid(), port))
	if strings.Contains(log2.String(), "Start the app") {
		t.Fatalf("the second run did not wait:\n%s", log2)
	}
	touch(t, filepath.Join(dir, "go"))
	for _, done := range []<-chan *Result{done1, done2} {
		if result := <-done; !result.OK {
			t.Fatalf("failed: %s", failedStep(result))
		}
	}
}

func TestRecordingsTakeTurns(t *testing.T) {
	recipe := Recipe{URL: "http://127.0.0.1:${AO_VERIFY_PORT}/", ReadyTimeoutSeconds: 20, Test: "sleep 0.3",
		Start: fmt.Sprintf("VERIFY_TEST_APP=127.0.0.1:$AO_VERIFY_PORT exec '%s' -test.run='^TestHelperApp$'", os.Args[0])}
	locks := t.TempDir()
	var inBrowser atomic.Int32
	browser := func(_ context.Context, args ...string) error {
		switch {
		case args[0] == "open" && inBrowser.Add(1) != 1:
			t.Error("two runs use the browser at once")
		case args[0] == "record" && args[1] == "stop":
			inBrowser.Add(-1)
		}
		return nil
	}
	_, done1 := overlapping(t, Options{LockDir: locks, Recipe: recipe, Browser: browser})
	_, done2 := overlapping(t, Options{LockDir: locks, Recipe: recipe, Browser: browser})
	for _, done := range []<-chan *Result{done1, done2} {
		if result := <-done; !result.OK {
			t.Fatalf("failed: %s", failedStep(result))
		}
	}
}

// TestHelperRun is a whole run in a process of its own, for a test to kill.
func TestHelperRun(t *testing.T) {
	root := os.Getenv("VERIFY_TEST_RUN")
	if root == "" {
		t.Skip("run by the other tests")
	}
	recipe, err := LoadRecipe(root)
	if err != nil {
		t.Fatal(err)
	}
	repos := []Repo{{Name: "app", Dir: os.Getenv("VERIFY_TEST_REPO")}}
	_ = Run(context.Background(), Options{Root: root, OutDir: t.TempDir(), LockDir: os.Getenv("VERIFY_TEST_LOCKS"), Recipe: recipe, Repos: repos, Log: os.Stdout}, &Result{})
}

// A killed run cannot clean up: its turn passes on, and the next run in its
// checkout stops what it left running.
func TestAKilledRunBlocksNobody(t *testing.T) {
	recipe, _ := appRecipe(t)
	root, locks, repo := t.TempDir(), t.TempDir(), t.TempDir()
	// The stop finds the app through the checkout of the other repository.
	recipe.Start = strings.Replace(recipe.Start, "exec ", "", 1) + ` >/dev/null 2>&1 & echo $! >"$AO_VERIFY_REPO_APP/pid"`
	recipe.Stop = `kill $(cat "$AO_VERIFY_REPO_APP/pid")`
	recipe.Test = "sleep 60"
	_ = os.Mkdir(filepath.Join(root, ".ao"), 0o700)
	content, _ := json.Marshal(recipe)
	if err := os.WriteFile(filepath.Join(root, RecipePath), content, 0o600); err != nil {
		t.Fatal(err)
	}
	log := &liveLog{}
	killed := exec.Command(os.Args[0], "-test.run=^TestHelperRun$", "-test.v")
	killed.Env = append(os.Environ(), "VERIFY_TEST_RUN="+root, "VERIFY_TEST_LOCKS="+locks, "VERIFY_TEST_REPO="+repo)
	killed.Stdout = log
	killed.WaitDelay = time.Second
	if err := killed.Start(); err != nil {
		t.Fatal(err)
	}
	log.waitFor(t, "Test it...")
	next := recipe
	next.Test = "true"
	nextLog, done := overlapping(t, Options{Root: root, LockDir: locks, Recipe: next, Repos: []Repo{{Name: "app", Dir: t.TempDir()}}})
	nextLog.waitFor(t, fmt.Sprintf("Another ao verify (process %d) is testing this checkout. Waiting", killed.Process.Pid))
	_ = killed.Process.Kill()
	_ = killed.Wait()
	if result := <-done; !result.OK {
		t.Fatalf("failed: %s\n%s", failedStep(result), nextLog)
	}
}

func TestWhatACommandLeavesRunningIsEndedAndIsNoFailure(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("needs sh")
	}
	o := &Options{Root: t.TempDir()}
	run := func(line string) (string, error) {
		cmd := o.command(t.Context(), line)
		cmd.WaitDelay = 200 * time.Millisecond
		out := &liveLog{}
		// Not a file, so a child that keeps the output open holds up Run.
		cmd.Stdout = out
		err := runTree(cmd)
		return strings.TrimSpace(out.String()), err
	}
	pid, err := run("sleep 60 & echo $!")
	if err != nil {
		t.Errorf("a command that succeeded failed: %v", err)
	}
	for deadline := time.Now().Add(5 * time.Second); exec.Command("sh", "-c", "kill -0 "+pid).Run() == nil; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("process %s still runs", pid)
		}
	}
	if _, err := run("sleep 60 & exit 3"); err == nil {
		t.Error("a command that failed passed")
	}
}

func TestARunSaysWhenDockerIsTheProblem(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	if err := os.Symlink(sh, filepath.Join(bin, "sh")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	recipe := Recipe{URL: "http://127.0.0.1:${AO_VERIFY_PORT}/", Start: "docker compose up --build"}
	result, _ := run(t.Context(), t, recipe, nil)
	if want := "Start the app: Docker is not installed on this machine: the start command failed"; !strings.HasPrefix(failedStep(result), want) {
		t.Errorf("no Docker: %q", failedStep(result))
	}
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte("#!/bin/sh\necho 'Cannot connect to the Docker daemon.' >&2\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	result, _ = run(t.Context(), t, recipe, nil)
	if want := "Start the app: Docker does not answer on this machine (Cannot connect to the Docker daemon.): "; !strings.HasPrefix(failedStep(result), want) {
		t.Errorf("Docker not running: %q", failedStep(result))
	}
}

func TestLoadRecipe(t *testing.T) {
	for content, want := range map[string]string{
		`{"version":1,"start":"npm start","url":"http://localhost:3000/"}`:      "",
		`{"version":1,"start":"x","url":"http://127.0.0.1:${AO_VERIFY_PORT}/"}`: "",
		`{"version":1,"start":"npm start","url":"http://127.0.0.1:${PORT}/"}`:   "${AO_VERIFY_PORT}",
		`{"version":2,"start":"npm start","url":"http://localhost:3000/"}`:      "version must be 1",
		`{"version":1,"url":"http://localhost:3000/"}`:                          "start is missing",
		`{"version":1,"start":"npm start","url":"https://shop.example.com/"}`:   "on this machine",
		`{"version":1,"start":"npm start","url":"x","tests":"a"}`:               "unknown field",
	} {
		root := t.TempDir()
		_ = os.Mkdir(filepath.Join(root, ".ao"), 0o700)
		if err := os.WriteFile(filepath.Join(root, RecipePath), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := LoadRecipe(root)
		if want == "" && err != nil || want != "" && (err == nil || !strings.Contains(err.Error(), want)) {
			t.Errorf("%s: %v, want %q", content, err, want)
		}
	}
	if _, err := LoadRecipe(t.TempDir()); err == nil || !strings.Contains(err.Error(), `"start"`) {
		t.Errorf("a missing recipe shows no example: %v", err)
	}
}

func repository(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	mustGit(t, root, "init", "-q", "-b", "main")
	commit(t, root, "app.txt", "one\n")
	return root
}

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := Git(t.Context(), dir, args...)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func commit(t *testing.T, root, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	mustGit(t, root, "add", name)
	mustGit(t, root, "commit", "-q", "-m", name)
}

func branch(t *testing.T, root, name, file, content string) {
	t.Helper()
	mustGit(t, root, "switch", "-q", "-c", name, "main")
	commit(t, root, file, content)
	mustGit(t, root, "switch", "-q", "main")
}

func TestCombineTestsBranchesTogetherAndLeavesTheCheckoutAlone(t *testing.T) {
	root := repository(t)
	branch(t, root, "cart", "cart.txt", "cart")
	branch(t, root, "search", "search.txt", "search")
	before := mustGit(t, root, "for-each-ref")
	dir, remove, err := Combine(t.Context(), root, []With{{Ref: "refs/heads/cart", Name: "cart"}, {Ref: "refs/heads/search", Name: "search"}})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"app.txt", "cart.txt", "search.txt"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Errorf("the combined checkout lacks %s", name)
		}
	}
	remove()
	if mustGit(t, root, "for-each-ref") != before || mustGit(t, root, "status", "--porcelain") != "" ||
		strings.Count(mustGit(t, root, "worktree", "list"), "\n") != 0 {
		t.Fatal("the repository changed")
	}
}

func TestCombineNamesTheBranchAndFilesThatConflict(t *testing.T) {
	root := repository(t)
	branch(t, root, "cart", "app.txt", "two\n")
	branch(t, root, "search", "app.txt", "three\n")
	_, _, err := Combine(t.Context(), root, []With{{Ref: "refs/heads/cart", Name: "cart"}, {Ref: "refs/heads/search", Name: "search"}})
	if err == nil || !strings.Contains(err.Error(), "search does not merge with the changes before it: both change app.txt") {
		t.Fatalf("err = %v", err)
	}
	if strings.Count(mustGit(t, root, "worktree", "list"), "\n") != 0 {
		t.Fatal("the throwaway checkout was left behind")
	}
	if _, _, err := Combine(t.Context(), root, []With{{Ref: "refs/heads/nothing", Name: "nothing"}}); err == nil || !strings.Contains(err.Error(), "no branch nothing") {
		t.Fatalf("err = %v", err)
	}
}

func TestReportShowsTheRunAsText(t *testing.T) {
	out := t.TempDir()
	_ = os.WriteFile(filepath.Join(out, "test.log"), []byte("got <script>alert(1)</script>\n"), 0o600)
	result := &Result{Commit: "0123456789abcdef", With: []With{{Name: "cart", Commit: "fedcba9876543210", Local: true}}, TestLog: "test.log", NoVideo: "no browser",
		Steps: []Step{{Name: "Test it", Detail: "the test failed"}}}
	if err := WriteReport(out, "Test of shop", Recipe{}, result); err != nil {
		t.Fatal(err)
	}
	page, _ := os.ReadFile(filepath.Join(out, "report.html"))
	for _, want := range []string{"Failed", "0123456789", "+ cart at fedcba9876 (not on origin)", "No video: no browser", "&lt;script&gt;"} {
		if !strings.Contains(string(page), want) {
			t.Errorf("the report lacks %q", want)
		}
	}
	if strings.Contains(string(page), "<script>") {
		t.Error("the report runs text from the test's output")
	}
	result.NoVideo = ""
	if err := WriteReport(out, "Test of shop", Recipe{}, result); err != nil {
		t.Fatal(err)
	}
	if page, _ = os.ReadFile(filepath.Join(out, "report.html")); !strings.Contains(string(page), "No video: the run ended before the recording started.") {
		t.Error("the report does not say why a run that ended early has no video")
	}
	for _, recording := range []string{"", recordingFile} {
		result.Video, result.Recording = "video.mp4", recording
		if err := WriteReport(out, "Test of shop", Recipe{}, result); err != nil {
			t.Fatal(err)
		}
		page, _ = os.ReadFile(filepath.Join(out, "report.html"))
		if raw := strings.Contains(string(page), "It is not a demo"); raw != (recording == "") {
			t.Errorf("recording %q: the report calls the video raw: %v", recording, raw)
		}
	}
}

// The newest commit of a branch is origin's to say. When origin cannot be asked,
// this computer's older one must not pass for it.
func TestCombineTakesNoStaleBranch(t *testing.T) {
	origin := repository(t)
	branch(t, origin, "cart", "cart.txt", "one")
	root := filepath.Join(t.TempDir(), "clone")
	mustGit(t, origin, "clone", "-q", origin, root)
	mustGit(t, root, "branch", "-q", "cart", "origin/cart")
	branch(t, root, "mine", "mine.txt", "mine")
	mustGit(t, origin, "switch", "-q", "cart")
	commit(t, origin, "cart.txt", "two")
	newest := mustGit(t, origin, "rev-parse", "HEAD")

	changes := []With{{Ref: "refs/heads/cart", Name: "cart"}, {Ref: "refs/heads/mine", Name: "mine"}}
	dir, remove, err := Combine(t.Context(), root, changes)
	if err != nil {
		t.Fatal(err)
	}
	if text, _ := os.ReadFile(filepath.Join(dir, "cart.txt")); string(text) != "two" {
		t.Errorf("cart.txt = %q", text)
	}
	remove()
	if changes[0].Commit != newest || changes[0].Local || changes[1].Commit != mustGit(t, root, "rev-parse", "mine") || !changes[1].Local {
		t.Errorf("merged %+v", changes)
	}
	mustGit(t, root, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "gone"))
	for _, change := range changes {
		if _, _, err := Combine(t.Context(), root, []With{change}); err == nil || !strings.Contains(err.Error(), "origin's "+change.Name) {
			t.Errorf("%s without its origin: %v", change.Name, err)
		}
	}
}

// Inside a git hook, git's own variables name the person's checkout.
func TestCombineIgnoresTheRepositoryOfAHook(t *testing.T) {
	root := repository(t)
	branch(t, root, "cart", "cart.txt", "cart")
	if err := os.WriteFile(filepath.Join(root, "app.txt"), []byte("not committed"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_DIR", filepath.Join(root, ".git"))
	t.Setenv("GIT_WORK_TREE", root)
	_, remove, err := Combine(t.Context(), root, []With{{Ref: "refs/heads/cart", Name: "cart"}})
	if err != nil {
		t.Fatal(err)
	}
	remove()
	if text, _ := os.ReadFile(filepath.Join(root, "app.txt")); string(text) != "not committed" {
		t.Errorf("the person's file is now %q", text)
	}
}

func TestAnAppThatStopsDuringTheTestFailsTheRun(t *testing.T) {
	for end, want := range map[string]string{"exit 3": "Keep the app running: the app stopped before the test was over (exit status 3); see app.log", "exit 0": ""} {
		recipe, _ := appRecipe(t)
		recipe.Start = strings.Replace(recipe.Start, "exec ", "", 1) + " & sleep 1; " + end
		recipe.Test = "sleep 2"
		result, _ := run(t.Context(), t, recipe, nil)
		if got := failedStep(result); result.OK != (want == "") || got != want {
			t.Errorf("%s: OK %v, failed %q", end, result.OK, got)
		}
	}
}

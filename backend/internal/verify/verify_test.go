//go:build !windows

package verify

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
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

func listening(addr string) bool {
	conn, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// stopped is whether nothing listens at addr soon: a killed program's socket
// closes a moment after the signal.
func stopped(addr string) bool {
	for range 30 {
		if !listening(addr) {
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
	if err := Run(ctx, Options{Root: t.TempDir(), OutDir: out, Recipe: recipe, Browser: browser, Log: &log}, result); err != nil && ctx.Err() == nil {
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
		t.Fatalf("ok %v, calls %q, app running %v", result.OK, calls, listening(addr))
	}
}

func TestLoadRecipe(t *testing.T) {
	for content, want := range map[string]string{
		`{"version":1,"start":"npm start","url":"http://localhost:3000/"}`:    "",
		`{"version":2,"start":"npm start","url":"http://localhost:3000/"}`:    "version must be 1",
		`{"version":1,"url":"http://localhost:3000/"}`:                        "start is missing",
		`{"version":1,"start":"npm start","url":"https://shop.example.com/"}`: "on this machine",
		`{"version":1,"start":"npm start","url":"x","tests":"a"}`:             "unknown field",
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
	dir, remove, err := Combine(t.Context(), root, []string{"cart", "search"})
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
	_, _, err := Combine(t.Context(), root, []string{"cart", "search"})
	if err == nil || !strings.Contains(err.Error(), "search does not merge with the branches before it: both change app.txt") {
		t.Fatalf("err = %v", err)
	}
	if strings.Count(mustGit(t, root, "worktree", "list"), "\n") != 0 {
		t.Fatal("the throwaway checkout was left behind")
	}
	if _, _, err := Combine(t.Context(), root, []string{"nothing"}); err == nil || !strings.Contains(err.Error(), "no branch nothing") {
		t.Fatalf("err = %v", err)
	}
}

func TestReportShowsTheRunAsText(t *testing.T) {
	out := t.TempDir()
	_ = os.WriteFile(filepath.Join(out, "test.log"), []byte("got <script>alert(1)</script>\n"), 0o600)
	result := &Result{Commit: "0123456789abcdef", With: []string{"cart"}, TestLog: "test.log", NoVideo: "no browser",
		Steps: []Step{{Name: "Test it", Detail: "the test failed"}}}
	if err := WriteReport(out, "Test of shop", Recipe{}, result); err != nil {
		t.Fatal(err)
	}
	page, _ := os.ReadFile(filepath.Join(out, "report.html"))
	for _, want := range []string{"Failed", "0123456789", "cart", "No video: no browser", "&lt;script&gt;"} {
		if !strings.Contains(string(page), want) {
			t.Errorf("the report lacks %q", want)
		}
	}
	if strings.Contains(string(page), "<script>") {
		t.Error("the report runs text from the test's output")
	}
}

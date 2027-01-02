//go:build !windows

package cli

import (
	"encoding/json"
	"image"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// noBrowserProgram keeps an agent-browser installed on this machine out of a test.
var noBrowserProgram = Deps{LookPath: func(string) (string, error) { return "", exec.ErrNotFound }}

func verifyTestRepo(t *testing.T, recipe string) {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".ao"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".ao", "verify.json"), []byte(recipe), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-q"}, {"add", "."}, {"-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "x"}} {
		cmd := exec.CommandContext(t.Context(), "git", args...)
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	t.Chdir(root)
	t.Setenv(testSuiteEnv, "1")
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	t.Setenv("AO_SESSION_ARTIFACTS_DIR", "")
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv("AO_DATA_DIR", t.TempDir())
	t.Setenv("AO_RUN_FILE", filepath.Join(t.TempDir(), "running.json"))
}

// A run that fails still leaves its report, and the command fails.
func TestVerifyReportsAFailure(t *testing.T) {
	verifyTestRepo(t, `{"version":1,"start":"echo no database; exit 3","url":"http://127.0.0.1:9/"}`)
	dir := t.TempDir()
	out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", dir)
	if err == nil || !strings.Contains(out, "the start command failed") {
		t.Fatalf("err = %v, output %q", err, out)
	}
	page, readErr := os.ReadFile(filepath.Join(dir, "report.html"))
	if readErr != nil || !strings.Contains(string(page), "Failed") {
		t.Fatalf("report: %v", readErr)
	}
}

// A server's run gets its app's repository, with the app's pull request in it.
func TestVerifyWithAPullRequestOfAnotherRepository(t *testing.T) {
	verifyTestRepo(t, `{"version":1,"start":"cat \"$AO_VERIFY_REPO_APP/new.txt\"; exit 3","url":"http://127.0.0.1:9/","repos":{"app":"acme/app"}}`)
	host := t.TempDir()
	app := filepath.Join(host, "acme", "app")
	if err := os.MkdirAll(app, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "new.txt"), []byte("the app's change"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"remote", "add", "origin", "file://" + host + "/acme/server"},
		{"-C", app, "init", "-q"},
		{"-C", app, "commit", "-q", "--allow-empty", "-m", "main"},
		{"-C", app, "switch", "-q", "-c", "change"},
		{"-C", app, "add", "."},
		{"-C", app, "commit", "-q", "-m", "change"},
		{"-C", app, "update-ref", "refs/pull/7/head", "HEAD"},
		{"-C", app, "switch", "-q", "-"},
	} {
		if out, err := exec.CommandContext(t.Context(), "git", append([]string{"-c", "user.name=t", "-c", "user.email=t@localhost"}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	dir := t.TempDir()
	out, _, _ := executeCLI(t, noBrowserProgram, "verify", "--out", dir, "--with", "acme/app#7")
	if started, _ := os.ReadFile(filepath.Join(dir, "app.log")); string(started) != "the app's change" {
		t.Fatalf("the start command read %q, output %q", started, out)
	}
	if page, _ := os.ReadFile(filepath.Join(dir, "report.html")); !strings.Contains(string(page), "acme/app#7") {
		t.Error("the report does not name the pull request")
	}
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", dir, "--with", "acme/app#8"); err == nil || !strings.Contains(out, "pull request acme/app#8") {
		t.Errorf("a pull request that is not there: err = %v, output %q", err, out)
	}
	for _, args := range [][]string{{"--with", "acme/app@"}, {"--with", "acme/other#1"}, {"--repo", "app"}, {"--repo", "typo=../app"}} {
		name, _, _ := strings.Cut(args[1], "=")
		if _, _, err := executeCLI(t, noBrowserProgram, append([]string{"verify", "--out", dir}, args...)...); ExitCode(err) != 2 || !strings.Contains(err.Error(), name) {
			t.Errorf("%v: err = %v", args, err)
		}
	}
}

// An app that already runs needs no recipe when the test is given.
func TestVerifyARunningApp(t *testing.T) {
	app := httptest.NewServer(http.NotFoundHandler())
	defer app.Close()
	verifyTestRepo(t, `{"version":1,"start":"exit 3","url":"http://127.0.0.1:9/","test":"exit 4"}`)
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", t.TempDir(), "--url", app.URL, "--", `test "$AO_VERIFY_URL" = "`+app.URL+`"`); err != nil {
		t.Fatalf("err = %v, output %q", err, out)
	}
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", t.TempDir(), "--url", app.URL); err == nil || !strings.Contains(out, "exit status 4") {
		t.Fatalf("the recipe's own test did not run: err = %v, output %q", err, out)
	}
	if err := os.Remove(filepath.Join(".ao", "verify.json")); err != nil {
		t.Fatal(err)
	}
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", t.TempDir(), "--url", app.URL, "--", "true"); err != nil {
		t.Fatalf("without a recipe: err = %v, output %q", err, out)
	}
}

func TestVerifyArtifactsDir(t *testing.T) {
	data := t.TempDir()
	own := filepath.Join(data, "artifacts", "shop-1")
	if err := os.MkdirAll(own, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ cloud, session, want string }{
		{"/cloud/artifacts", "shop-1", "/cloud/artifacts"},
		{"", "shop-1", own},
		{"", "shop-2", ""},
		{"", "", ""},
	} {
		t.Setenv("AO_SESSION_ARTIFACTS_DIR", test.cloud)
		t.Setenv("AO_SESSION_ID", test.session)
		if got := verifyArtifactsDir(data); got != test.want {
			t.Errorf("%+v: got %q", test, got)
		}
	}
}

func TestInFolder(t *testing.T) {
	for path, want := range map[string]bool{"/a/files/verify": true, "/a/files": true, "/a/files2": false, "/a": false} {
		if got := inFolder("/a/files", path); got != want {
			t.Errorf("inFolder(%s) = %v, want %v", path, got, want)
		}
	}
}

func TestVerifyArguments(t *testing.T) {
	verifyTestRepo(t, `{"version":1,"start":"true","url":"http://127.0.0.1:9/"}`)
	if _, _, err := executeCLI(t, noBrowserProgram, "verify", "npm", "test"); err == nil || !strings.Contains(err.Error(), "after --") {
		t.Fatalf("err = %v", err)
	}
	if _, _, err := executeCLI(t, noBrowserProgram, "verify", "--url", "127.0.0.1:80"); err == nil || !strings.Contains(err.Error(), "http address") {
		t.Fatalf("err = %v", err)
	}
	if _, _, err := executeCLI(t, noBrowserProgram, "verify", "--url", "http://127.0.0.1:9/", "--with", "main"); err == nil {
		t.Fatal("--url and --with were accepted together")
	}
	if got := shellCommandLine([]string{"npm run a && npm run b"}); got != "npm run a && npm run b" {
		t.Fatalf("one argument = %q", got)
	}
	if got := shellCommandLine([]string{"./flow.sh", "it's here"}); got != `'./flow.sh' 'it'\''s here'` {
		t.Fatalf("arguments = %q", got)
	}
}

func TestVerifySay(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AO_VERIFY_DIR", "")
	t.Setenv(testSuiteEnv, "1")
	if out, _, err := executeCLI(t, Deps{}, "verify", "say", "The cart is empty"); err != nil || out != "== The cart is empty\n" {
		t.Fatalf("outside a run: err = %v, output %q", err, out)
	}
	t.Setenv("AO_VERIFY_DIR", dir)
	for _, args := range [][]string{{"say", "The cart is empty"}, {"cut"}} {
		if _, _, err := executeCLI(t, Deps{}, append([]string{"verify"}, args...)...); err != nil {
			t.Fatal(err)
		}
	}
	files, _ := os.ReadDir(dir)
	if len(files) != 1 {
		t.Fatalf("files = %v", files)
	}
	said, _ := os.ReadFile(filepath.Join(dir, files[0].Name()))
	if lines := strings.Split(strings.TrimSpace(string(said)), "\n"); len(lines) != 2 || !strings.Contains(lines[0], "The cart is empty") || !strings.Contains(lines[1], `"text":""`) {
		t.Fatalf("said %q", said)
	}
	if _, _, err := executeCLI(t, Deps{}, "verify", "say", " "); err == nil {
		t.Fatal("an empty subtitle must say what to use instead")
	}
	if _, errOut, err := executeCLI(t, Deps{}, "verify", "say", strings.Repeat("long ", 30)); err != nil || !strings.Contains(errOut, "cut it off") {
		t.Fatalf("a long subtitle: err = %v, output %q", err, errOut)
	}
}

func TestPageSize(t *testing.T) {
	if got, err := pageSize("390x844"); err != nil || got != image.Pt(390, 844) {
		t.Fatalf("size = %v, err = %v", got, err)
	}
	if got, err := pageSize(""); err != nil || got != (image.Point{}) {
		t.Fatalf("size = %v, err = %v", got, err)
	}
	for _, bad := range []string{"390", "x", "390x", "10x10", "99999x800", "390x844x2"} {
		if _, err := pageSize(bad); err == nil {
			t.Errorf("%q is taken as a size", bad)
		}
	}
}

// A recording that fails names the browser's reason, not only its exit status.
func TestVerifySaysWhyThereIsNoVideo(t *testing.T) {
	browser := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req remoteBrowserRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
		}
		var out remoteBrowserResponse
		if strings.HasPrefix(strings.Join(req.Args, " "), "record stop") {
			out = remoteBrowserResponse{Output: "✗ Recording encoder fell behind\n", Error: "exit status 1"}
		}
		if err := json.NewEncoder(w).Encode(out); err != nil {
			t.Error(err)
		}
	}))
	defer browser.Close()
	app := httptest.NewServer(http.NotFoundHandler())
	defer app.Close()
	verifyTestRepo(t, `{"version":1,"start":"exit 3","url":"http://127.0.0.1:9/"}`)
	t.Setenv("AO_AGENT_BROWSER_URL", browser.URL)
	t.Setenv("AO_AGENT_BROWSER_TOKEN", "test")
	t.Setenv("AO_BROWSER_CAPABILITY", "")
	out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", t.TempDir(), "--url", app.URL, "--", "true")
	if err != nil || !strings.Contains(out, "could not save the video: Recording encoder fell behind (exit status 1)") {
		t.Fatalf("err = %v, output %q", err, out)
	}
}

func TestATestReachesTheSessionsBrowser(t *testing.T) {
	app := httptest.NewServer(http.NotFoundHandler())
	defer app.Close()
	verifyTestRepo(t, `{"version":1,"start":"exit 3","url":"http://127.0.0.1:9/"}`)
	setBrowserIdentity(t)
	capture := &browserRequestCapture{}
	writeRunFileFor(t, setConfigEnv(t), browserCLIServer(t, capture))
	env := filepath.Join(t.TempDir(), "env")
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", t.TempDir(), "--url", app.URL, "--", "env >'"+env+"'"); err != nil {
		t.Fatalf("err = %v, output %q", err, out)
	}
	testEnv, err := os.ReadFile(env)
	if err != nil {
		t.Fatal(err)
	}
	for _, variable := range os.Environ() {
		name, value, _ := strings.Cut(variable, "=")
		t.Setenv(name, value)
		_ = os.Unsetenv(name)
	}
	for line := range strings.Lines(string(testEnv)) {
		if name, value, ok := strings.Cut(strings.TrimSuffix(line, "\n"), "="); ok {
			_ = os.Setenv(name, value)
		}
	}
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "browser", "status")
	if err != nil || !strings.Contains(out, "Browser runtime: connected") || capture.capability != "capability-1" {
		t.Fatalf("err = %v, capability %q, output %q", err, capture.capability, out)
	}
}

// Without a browser service, agent-browser gives the run a browser that the
// test's own `ao browser` reaches, also in a session of the desktop app.
func TestVerifyWithABrowserOfItsOwn(t *testing.T) {
	app := httptest.NewServer(http.NotFoundHandler())
	defer app.Close()
	verifyTestRepo(t, `{"version":1,"start":"exit 3","url":"http://127.0.0.1:9/"}`)
	t.Setenv("AO_BROWSER_CAPABILITY", "the desktop's")
	t.Setenv("AGENT_BROWSER_ARGS", "")
	dir, out := t.TempDir(), t.TempDir()
	program, calls, env := filepath.Join(dir, "agent-browser"), filepath.Join(dir, "calls"), filepath.Join(dir, "env")
	script := `#!/bin/sh
echo "$AGENT_BROWSER_SESSION $*" >>'` + calls + `'
[ "$1 $2" != "record start" ] || echo mp4 >"$3"
[ "$1" != fail ] || { echo "✗ No such button" >&2; exit 1; }
`
	if err := os.WriteFile(program, []byte(script), 0o700); err != nil { //nolint:gosec // it is run
		t.Fatal(err)
	}
	deps := Deps{LookPath: func(string) (string, error) { return program, nil }}
	got, _, err := executeCLI(t, deps, "verify", "--out", out, "--url", app.URL, "--", "env >'"+env+"'")
	if err != nil || !strings.Contains(got, "Video:") {
		t.Fatalf("err = %v, output %q", err, got)
	}
	// Now as the test's own commands.
	testEnv, err := os.ReadFile(env)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(testEnv), "\n") {
		if name, value, _ := strings.Cut(line, "="); strings.HasPrefix(name, "AGENT_BROWSER_") || name == verify.BrowserProgramVariable {
			t.Setenv(name, value)
		}
	}
	if _, _, err := executeCLIRoot(t, Deps{}, "browser", "click", "#add"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeCLIRoot(t, Deps{}, "browser", "fail"); err == nil || err.Error() != "No such button (exit status 1)" {
		t.Fatalf("err = %v", err)
	}
	if args := os.Getenv("AGENT_BROWSER_ARGS"); args != "--force-device-scale-factor=1.5" {
		t.Errorf("Chrome starts with %q", args)
	}
	log, _ := os.ReadFile(calls)
	session, _, _ := strings.Cut(string(log), " ")
	want := []string{"close", "set viewport 1280 720 1.5", "open " + app.URL, "record start " + filepath.Join(out, "video.mp4") + " --cursor", "record stop", "close", "click #add", "fail", ""}
	if got := strings.Split(strings.ReplaceAll(string(log), session+" ", ""), "\n"); session == "" || !slices.Equal(got, want) {
		t.Fatalf("session %q, calls %q, want %q", session, got, want)
	}
}

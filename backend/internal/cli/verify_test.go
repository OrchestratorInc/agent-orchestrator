//go:build !windows

package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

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
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	t.Setenv("AO_SESSION_ARTIFACTS_DIR", "")
}

// A run that fails still leaves its report, and the command fails.
func TestVerifyReportsAFailure(t *testing.T) {
	verifyTestRepo(t, `{"version":1,"start":"echo no database; exit 3","url":"http://127.0.0.1:9/"}`)
	dir := t.TempDir()
	out, _, err := executeCLI(t, Deps{}, "verify", "--out", dir)
	if err == nil || !strings.Contains(out, "the start command failed") {
		t.Fatalf("err = %v, output %q", err, out)
	}
	page, readErr := os.ReadFile(filepath.Join(dir, "report.html"))
	if readErr != nil || !strings.Contains(string(page), "Failed") {
		t.Fatalf("report: %v", readErr)
	}
}

// An app that already runs needs no recipe when the test is given.
func TestVerifyARunningApp(t *testing.T) {
	app := httptest.NewServer(http.NotFoundHandler())
	defer app.Close()
	verifyTestRepo(t, `{"version":1,"start":"exit 3","url":"http://127.0.0.1:9/","test":"exit 4"}`)
	if out, _, err := executeCLI(t, Deps{}, "verify", "--out", t.TempDir(), "--url", app.URL, "--", `test "$AO_VERIFY_URL" = "`+app.URL+`"`); err != nil {
		t.Fatalf("err = %v, output %q", err, out)
	}
	if out, _, err := executeCLI(t, Deps{}, "verify", "--out", t.TempDir(), "--url", app.URL); err == nil || !strings.Contains(out, "exit status 4") {
		t.Fatalf("the recipe's own test did not run: err = %v, output %q", err, out)
	}
	if err := os.Remove(filepath.Join(".ao", "verify.json")); err != nil {
		t.Fatal(err)
	}
	if out, _, err := executeCLI(t, Deps{}, "verify", "--out", t.TempDir(), "--url", app.URL, "--", "true"); err != nil {
		t.Fatalf("without a recipe: err = %v, output %q", err, out)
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
	if _, _, err := executeCLI(t, Deps{}, "verify", "npm", "test"); err == nil || !strings.Contains(err.Error(), "after --") {
		t.Fatalf("err = %v", err)
	}
	if _, _, err := executeCLI(t, Deps{}, "verify", "--url", "127.0.0.1:80"); err == nil || !strings.Contains(err.Error(), "http address") {
		t.Fatalf("err = %v", err)
	}
	if _, _, err := executeCLI(t, Deps{}, "verify", "--url", "http://127.0.0.1:9/", "--with", "main"); err == nil {
		t.Fatal("--url and --with were accepted together")
	}
	if got := shellCommandLine([]string{"npm run a && npm run b"}); got != "npm run a && npm run b" {
		t.Fatalf("one argument = %q", got)
	}
	if got := shellCommandLine([]string{"./flow.sh", "it's here"}); got != `'./flow.sh' 'it'\''s here'` {
		t.Fatalf("arguments = %q", got)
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
	out, _, err := executeCLI(t, Deps{}, "verify", "--out", t.TempDir(), "--url", app.URL, "--", "true")
	if err != nil || !strings.Contains(out, "could not save the video: Recording encoder fell behind (exit status 1)") {
		t.Fatalf("err = %v, output %q", err, out)
	}
}

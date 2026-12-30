//go:build !windows

package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

const otherMachine = "h_box"

// aRemoteHost is another of the account's machines, on which new agents start.
// It tests with a real `ao verify-host` when tests is true. opened gets what a
// session of this computer shows in its Browser tab.
func aRemoteHost(t *testing.T, tests bool, opened func(address string)) (stop func()) {
	t.Helper()
	cfg := setConfigEnv(t)
	account := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(account.Close)
	previous := workOSAPIBase
	workOSAPIBase = account.URL // a machine that does not answer is looked up again
	t.Cleanup(func() { workOSAPIBase = previous })
	t.Setenv("PATH", os.Getenv("PATH")) // the helper changes it, here in this process
	t.Setenv("AO_VERIFY_OPTION", "")
	lan := httpd.NewMobileLAN(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprintf(w, `{"hostId":%q,"apiVersion":1}`, otherMachine)
	}), otherMachine, 0, slog.New(slog.DiscardHandler), nil)
	lan.SetPasswordHash(mobilebridge.HashPassword(forwardPassword))
	if tests {
		lan.UseVerifyHost(func(ctx context.Context, conn io.ReadWriter) error {
			cmd := NewRootCommand(Deps{In: conn, Out: conn, Err: io.Discard, LookPath: noBrowserProgram.LookPath})
			cmd.SetArgs([]string{"verify-host"})
			return cmd.ExecuteContext(ctx)
		})
	}
	port, err := lan.Start(0)
	if err != nil {
		t.Fatal(err)
	}
	stop = func() { _ = lan.Stop(context.Background()) }
	t.Cleanup(stop)
	if err := writeCLILogin(&cliLogin{RefreshToken: "refresh-1", Hosts: []accountHost{
		{HostID: otherMachine, Label: "Build Box", URL: fmt.Sprintf("http://127.0.0.1:%d", port), Token: forwardPassword}}}); err != nil {
		t.Fatal(err)
	}
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/sessions/shop-1/preview" {
			var shown struct{ URL string }
			if err := json.NewDecoder(r.Body).Decode(&shown); err != nil {
				t.Error(err)
			}
			opened(shown.URL)
			return
		}
		if r.URL.Path != "/api/v1/settings" {
			http.NotFound(w, r)
			return
		}
		_, _ = fmt.Fprintf(w, `{"newAgentsHost":%q}`, otherMachine)
	}))
	t.Cleanup(daemon.Close)
	writeRunFileFor(t, cfg, daemon)
	return stop
}

// shopCheckout is a clone with a commit that is not pushed.
func shopCheckout(t *testing.T, recipe string) string {
	t.Helper()
	host := t.TempDir()
	origin, root := filepath.Join(host, "acme", "shop"), filepath.Join(host, "my-shop")
	if err := os.MkdirAll(filepath.Join(origin, ".ao"), 0o700); err != nil {
		t.Fatal(err)
	}
	put := func(dir, name, text string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	git := func(dir string, args ...string) {
		if out, err := exec.CommandContext(t.Context(), "git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost"}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	put(origin, ".ao/verify.json", recipe)
	put(origin, ".gitignore", "*.env\n")
	git(origin, "init", "-q")
	git(origin, "add", ".")
	git(origin, "commit", "-q", "-m", "main")
	git(host, "clone", "-q", "file://"+origin, root)
	put(root, "committed.txt", "committed")
	git(root, "add", ".")
	git(root, "commit", "-q", "-m", "cart")
	put(root, "flow.sh", "#!/bin/sh\nset -e\ntest \"$(cat committed.txt)\" = committed\necho \"option $AO_VERIFY_OPTION\"\necho kept > \"$AO_VERIFY_DIR/extra.txt\"\nexit ${FLOW_EXIT:-0}\n")
	put(root, "my.env", "TOKEN=x")
	t.Chdir(root)
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	t.Setenv("AO_SESSION_ARTIFACTS_DIR", "")
	t.Setenv("AO_SESSION_ID", "")
	return root
}

func runningApp(t *testing.T) string {
	t.Helper()
	program, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("no python3 to be the app")
	}
	return `{"version":1,"start":"` + program + ` -m http.server --bind 127.0.0.1 $AO_VERIFY_PORT","url":"http://127.0.0.1:${AO_VERIFY_PORT}/"}`
}

func TestVerifyRunsOnTheMachineThatNewAgentsStartOn(t *testing.T) {
	aRemoteHost(t, true, nil)
	shopCheckout(t, runningApp(t))
	t.Setenv("AO_VERIFY_OPTION", "full")
	dir := t.TempDir()
	out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", dir, "--", "./flow.sh")
	if err != nil {
		t.Fatalf("err = %v\n%s", err, out)
	}
	for _, want := range []string{"Testing on Build Box...", "Start the app: ok", "option full", "Verified."} {
		if !strings.Contains(out, want) {
			t.Errorf("no %q in:\n%s", want, out)
		}
	}
	for name, want := range map[string]string{"report.html": "Test of my-shop", "extra.txt": "kept", "test.log": "option full"} {
		if text, _ := os.ReadFile(filepath.Join(dir, name)); !strings.Contains(string(text), want) {
			t.Errorf("%s = %.300q", name, text)
		}
	}
	// The machine cleans up by itself, and keeps only its clone.
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		left, _ := filepath.Glob(filepath.Join(os.Getenv("AO_DATA_DIR"), "verify", "checkouts", "*", "*", "*"))
		if len(left) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("left there: %v", left)
		}
	}

	t.Setenv("FLOW_EXIT", "4")
	out, _, err = executeCLI(t, noBrowserProgram, "verify", "--out", dir, "--on", "build box", "--", "FLOW_EXIT=4 ./flow.sh")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(out, "exit status 4") {
		t.Errorf("a failed test: err = %v\n%s", err, out)
	}
}

// A person at this computer reaches the running app, wherever it is, while its
// test waits for them.
func TestAPersonTakesPartInATest(t *testing.T) {
	did := filepath.Join(t.TempDir(), "did")
	aRemoteHost(t, true, func(address string) {
		res, err := http.Get(address + "committed.txt") //nolint:gosec,noctx // the app of this test
		if err != nil {
			t.Error(err)
			return
		}
		defer func() { _ = res.Body.Close() }()
		page, _ := io.ReadAll(res.Body)
		if err := os.WriteFile(did, page, 0o600); err != nil {
			t.Error(err)
		}
	})
	root := shopCheckout(t, runningApp(t))
	script := "#!/bin/sh\n[ \"$AO_VERIFY_WITH_ME\" ] || exit 5\nfor i in $(seq 200); do [ \"$(cat \"$AO_VERIFY_OPTION\" 2>/dev/null)\" = committed ] && exit 0; sleep 0.05; done; exit 6\n"
	if err := os.WriteFile(filepath.Join(root, "person.sh"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_VERIFY_OPTION", did)
	t.Setenv("AO_SESSION_ID", "shop-1")
	for _, machine := range []string{"build box", "here"} {
		_ = os.Remove(did)
		dir := t.TempDir()
		out, _, err := executeCLI(t, noBrowserProgram, "verify", "--with-me", "--on", machine, "--out", dir, "--", "./person.sh")
		if err != nil || !strings.Contains(out, "It is open in the session's Browser tab.") {
			t.Errorf("%s: err = %v\n%s", machine, err, out)
		}
		if report, _ := os.ReadFile(filepath.Join(dir, "report.html")); !strings.Contains(string(report), "A person took part.") {
			t.Errorf("%s: the report does not say that a person took part", machine)
		}
	}
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--on", "here", "--out", t.TempDir(), "--", "./person.sh"); err == nil || !strings.Contains(out, "exit status 5") {
		t.Errorf("nobody takes part: err = %v\n%s", err, out)
	}
}

func TestATestAsksOnlyAPersonWhoTakesPart(t *testing.T) {
	t.Setenv("AO_VERIFY_WITH_ME", "")
	if _, _, err := executeCLI(t, noBrowserProgram, "verify", "ask", "Approve it"); ExitCode(err) != 1 {
		t.Errorf("nobody takes part: err = %v", err)
	}
	t.Setenv("AO_VERIFY_WITH_ME", "1")
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "ask", "Approve it"); err != nil || out != "YOUR TURN: Approve it\n" {
		t.Errorf("out = %q, err = %v", out, err)
	}
}

func TestVerifySaysWhatDoesNotGoToAnotherMachine(t *testing.T) {
	aRemoteHost(t, true, nil)
	root := shopCheckout(t, `{"version":1,"start":"exit 3","url":"http://127.0.0.1:9/"}`)
	outside := filepath.Join(t.TempDir(), "flow.sh")
	if err := os.WriteFile(outside, []byte("true"), 0o700); err != nil {
		t.Fatal(err)
	}
	for test, want := range map[string]string{
		outside:                  "not in this checkout",
		"sh " + outside + " -v":  "not in this checkout",
		root + "/flow.sh":        "name it from the repository's root",
		"env $(cat my.env) true": "",
		"cat my.env":             "ignored by Git",
	} {
		_, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", t.TempDir(), "--", test)
		if want == "" {
			continue
		}
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: err = %v", test, err)
		}
	}
	t.Setenv(agentTokenEnv, "agent")
	if _, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", t.TempDir()); ExitCode(err) != exitRefused {
		t.Errorf("with an agent's token: err = %v", err)
	}
}

// A test that cannot run is no pass and no failure, and never moves to this
// computer by itself.
func TestVerifySaysWhenNothingCanBeTested(t *testing.T) {
	stop := aRemoteHost(t, false, nil)
	shopCheckout(t, `{"version":1,"start":"docker compose up","url":"http://127.0.0.1:9/"}`)
	verify := func(want string, args ...string) {
		t.Helper()
		out, errOut, err := executeCLI(t, noBrowserProgram, append([]string{"verify", "--out", t.TempDir()}, args...)...)
		if ExitCode(err) != exitNotTested || !strings.Contains(err.Error(), "not tested: ") || !strings.Contains(err.Error()+out+errOut, want) {
			t.Errorf("%v: err = %v, want %q\n%s%s", args, err, want, out, errOut)
		}
		if strings.Contains(out, "Start the app") {
			t.Errorf("%v: this computer started the app", args)
		}
	}
	verify("Build Box: its Orchestrator is too old")
	stop()
	verify("Build Box")
	verify(`"notTested"`, "--on", "build box", "--json")
	if err := os.Remove(filepath.Join(os.Getenv("AO_DATA_DIR"), "..", "running.json")); err != nil {
		t.Fatal(err)
	}
	// No machine is chosen, and this one lacks Docker.
	bin := t.TempDir()
	for _, program := range []string{"sh", "git"} {
		path, err := exec.LookPath(program)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(path, filepath.Join(bin, program)); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	t.Setenv("HOME", t.TempDir())
	verify("Docker is not installed on this machine")
	verify("New agents start on", "--on", "here")
}

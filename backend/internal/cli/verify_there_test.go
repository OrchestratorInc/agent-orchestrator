//go:build !windows

package cli

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

const otherMachine = "h_box"

// browserTab is what the session shop-1 shows in its Browser tab.
type browserTab struct {
	mu       sync.Mutex
	url      string
	revision int
	// restored is called when it shows the agent's own preview again.
	restored func()
}

func (b *browserTab) show(url string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.url, b.revision = url, b.revision+1
}

func (b *browserTab) serve(t *testing.T, w http.ResponseWriter, r *http.Request, opened func(address string)) bool {
	if !strings.HasPrefix(r.URL.Path, "/api/v1/sessions/shop-1") || opened == nil {
		return false
	}
	var shown struct{ URL string }
	switch r.Method {
	case http.MethodPost:
		if err := json.NewDecoder(r.Body).Decode(&shown); err != nil {
			t.Error(err)
		}
		b.show(shown.URL)
	case http.MethodDelete:
		b.show("")
	}
	b.mu.Lock()
	_, _ = fmt.Fprintf(w, `{"session":{"previewUrl":%q,"previewRevision":%d}}`, b.url, b.revision)
	b.mu.Unlock()
	if shown.URL != "" && shown.URL != agentsPreview {
		opened(shown.URL)
	}
	if shown.URL == agentsPreview && b.restored != nil {
		b.restored()
	}
	return true
}

// agentsPreview is what the session shows before a run.
const agentsPreview = "http://127.0.0.1:1/the-agents-own"

var tab browserTab

// aRemoteHost is another of the account's machines, on which new agents start.
// It tests with a real `ao verify-host` when tests is true. opened gets what a
// session of this computer shows in its Browser tab.
func aRemoteHost(t *testing.T, tests bool, opened func(address string)) (stop func()) {
	t.Helper()
	if !tests {
		return aRemoteHostThat(t, nil, opened)
	}
	return aRemoteHostThat(t, func(ctx context.Context, conn io.ReadWriter) error {
		cmd := NewRootCommand(Deps{In: conn, Out: conn, Err: io.Discard, LookPath: noBrowserProgram.LookPath})
		cmd.SetArgs([]string{"verify-host"})
		return cmd.ExecuteContext(ctx)
	}, opened)
}

func aRemoteHostThat(t *testing.T, tests func(context.Context, io.ReadWriter) error, opened func(address string)) (stop func()) {
	t.Helper()
	return aRemoteHostWithSwitch(t, true, tests, opened)
}

func aRemoteHostWithSwitch(t *testing.T, testSuite bool, tests func(context.Context, io.ReadWriter) error, opened func(address string)) (stop func()) {
	t.Helper()
	tab.show("")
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
	if tests != nil {
		lan.UseVerifyHost(tests, func(context.Context) bool { return testSuite })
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
		if tab.serve(t, w, r, opened) {
			return
		}
		if r.URL.Path != "/api/v1/settings" {
			http.NotFound(w, r)
			return
		}
		_, _ = fmt.Fprintf(w, `{"testSuite":true,"newAgentsHost":%q}`, otherMachine)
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

func TestAForksCodeRunsOnlyWhenItIsTrusted(t *testing.T) {
	asked := false
	stop := aRemoteHostThat(t, func(context.Context, io.ReadWriter) error { asked = true; return nil }, nil)
	root := shopCheckout(t, runningApp(t))
	origin := filepath.Join(filepath.Dir(root), "acme", "shop")
	for _, args := range [][]string{{"checkout", "-q", "--detach"}, {"mv", ".gitignore", ".ao/theirs"}, {"commit", "-q", "-m", "theirs"}, {"update-ref", "refs/pull/12/head", "HEAD"}, {"switch", "-q", "-"}} {
		if out, err := exec.CommandContext(t.Context(), "git", append([]string{"-C", origin, "-c", "user.name=t", "-c", "user.email=t@localhost"}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	verifyFork := func(args ...string) (ran bool, err error) {
		t.Helper()
		out, _, err := executeCLI(t, noBrowserProgram, append(append([]string{"verify", "--out", t.TempDir(), "--with", "#12"}, args...), "--", "echo the test ran")...)
		if ran = strings.Contains(out, "\nthe test ran\n"); ran && !strings.Contains(out, "This change edits .ao/theirs, which decides what is tested") {
			t.Errorf("it does not say that the pull request edits the test:\n%s", out)
		}
		return ran, err
	}
	for _, machine := range []string{"here", "build box"} {
		ran, err := verifyFork("--on", machine)
		if ran || asked || ExitCode(err) != exitNotTested || !strings.Contains(err.Error(), "#12 is on no branch of its repository") {
			t.Errorf("on %s: ran %v, asked the other machine %v, err = %v", machine, ran, asked, err)
		}
	}
	if _, err := verifyFork("--trust", "#13"); ExitCode(err) != 2 {
		t.Errorf("trust in another pull request: err = %v", err)
	}
	if ran, err := verifyFork("--on", "here", "--trust", "#12"); err != nil || !ran {
		t.Errorf("trusted here: ran %v, err = %v", ran, err)
	}
	stop()
	aRemoteHost(t, true, nil)
	if ran, err := verifyFork("--on", "build box", "--trust", "#12"); err != nil || !ran {
		t.Errorf("trusted there: ran %v, err = %v", ran, err)
	}

	// The yes was to what the pull request had then, not to what comes while the
	// other machine gets ready.
	aRemoteHostThat(t, func(ctx context.Context, conn io.ReadWriter) error {
		if out, err := exec.CommandContext(ctx, "git", "-C", origin, "update-ref", "refs/pull/12/head", "refs/pull/12/head~1").CombinedOutput(); err != nil {
			t.Errorf("git: %v\n%s", err, out)
		}
		cmd := NewRootCommand(Deps{In: conn, Out: conn, Err: io.Discard, LookPath: noBrowserProgram.LookPath})
		cmd.SetArgs([]string{"verify-host"})
		return cmd.ExecuteContext(ctx)
	}, nil)
	if ran, err := verifyFork("--on", "build box", "--trust", "#12"); ran || ExitCode(err) != exitNotTested || !strings.Contains(err.Error(), "#12 changed since") {
		t.Errorf("a pull request that changed on the way: ran %v, err = %v", ran, err)
	}
}

func TestTrustIsForOneHostsPullRequest(t *testing.T) {
	const here, there = "https://a.example/acme/shop/pull/12", "https://b.example/acme/shop/pull/12"
	for name, tc := range map[string]struct {
		with, trust string
		host        string // of the trusted change; "" is a refusal
	}{
		"the same address":         {here, here, "a.example"},
		"as the refusal names it":  {here, "acme/shop#12", "a.example"},
		"another host":             {here, there, ""},
		"another pull request":     {here, "acme/shop#13", ""},
		"the address for its name": {"acme/shop#12", there, "b.example"}, // refused unless origin is there (SplitWith)
	} {
		changes, _, err := verifyChanges([]string{tc.with}, []string{tc.trust}, nil)
		if refused := err != nil; refused != (tc.host == "") {
			t.Errorf("%s: %v", name, err)
		} else if !refused && (!changes[0].Trusted || changes[0].Host != tc.host) {
			t.Errorf("%s: %+v", name, changes[0])
		}
	}
}

// The stop command can be another one by then.
func TestARetryRunsTheStopCommandOfTheRunThatFailed(t *testing.T) {
	aRemoteHost(t, true, nil)
	root := shopCheckout(t, strings.TrimSuffix(runningApp(t), "}")+`,"stop":"./stop.sh"}`)
	stops, refuse := filepath.Join(t.TempDir(), "stops"), filepath.Join(t.TempDir(), "refuse")
	run := func(version string) (string, error) {
		t.Helper()
		script := "#!/bin/sh\necho " + version + " >> '" + stops + "'\n[ ! -e '" + refuse + "' ]\n"
		if err := os.WriteFile(filepath.Join(root, "stop.sh"), []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		out, _, err := executeCLI(t, noBrowserProgram, "verify", "--on", "build box", "--out", t.TempDir(), "--", "true")
		return out, err
	}
	if err := os.WriteFile(refuse, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := run("A"); err == nil || !strings.Contains(out, "the stop command failed") {
		t.Fatalf("err = %v\n%s", err, out)
	}
	if err := os.Remove(refuse); err != nil {
		t.Fatal(err)
	}
	if out, err := run("B"); err != nil || !strings.Contains(out, "Stopping the app that an earlier run of") {
		t.Errorf("err = %v\n%s", err, out)
	}
	if text, _ := os.ReadFile(stops); string(text) != "A\nA\nB\n" {
		t.Errorf("stopped with %q", text)
	}
	left := []string{"?"}
	for deadline := time.Now().Add(10 * time.Second); len(left) > 0 && time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		left, _ = filepath.Glob(filepath.Join(os.Getenv("AO_DATA_DIR"), "verify", "checkouts", "*", "copy-*"))
	}
	if len(left) > 0 {
		t.Errorf("left there: %v", left)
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
	root := shopCheckout(t, strings.TrimSuffix(runningApp(t), "}")+`,"stop":"touch $AO_VERIFY_OPTION.stopped"}`)
	restored := 0
	tab.restored = func() {
		restored++
		if _, err := os.Stat(did + ".stopped"); err == nil {
			t.Error("the app was hidden only after it stopped: its port could be another's by then")
		}
	}
	t.Cleanup(func() { tab.restored = nil })
	script := "#!/bin/sh\n[ \"$AO_VERIFY_WITH_ME\" ] || exit 5\nfor i in $(seq 200); do [ \"$(cat \"$AO_VERIFY_OPTION\" 2>/dev/null)\" = committed ] && exit 0; sleep 0.05; done; exit 6\n"
	if err := os.WriteFile(filepath.Join(root, "person.sh"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_VERIFY_OPTION", did)
	t.Setenv("AO_SESSION_ID", "shop-1")
	for machine, before := range map[string]string{"build box": agentsPreview, "here": ""} {
		_, _ = os.Remove(did), os.Remove(did+".stopped")
		tab.show(before)
		dir := t.TempDir()
		out, _, err := executeCLI(t, noBrowserProgram, "verify", "--with-me", "--on", machine, "--out", dir, "--", "./person.sh")
		if err != nil || !strings.Contains(out, "It is open in the session's Browser tab.") {
			t.Errorf("%s: err = %v\n%s", machine, err, out)
		}
		if report, _ := os.ReadFile(filepath.Join(dir, "report.html")); !strings.Contains(string(report), "Interactive mode enabled (--with-me).") {
			t.Errorf("%s: the report does not say that a person could take part", machine)
		}
		// The app's port can be another app's from now on.
		if tab.url != before {
			t.Errorf("%s: the Browser tab shows %q after the run, want %q", machine, tab.url, before)
		}
	}
	if _, err := os.Stat(did + ".stopped"); err != nil || restored != 1 {
		t.Errorf("stopped: %v, given back %d times", err, restored)
	}
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--on", "here", "--out", t.TempDir(), "--", "./person.sh"); err == nil || !strings.Contains(out, "exit status 5") {
		t.Errorf("nobody takes part: err = %v\n%s", err, out)
	}
}

// What the person opens during the run stays, and nobody did anything says the
// report of a run that passed by itself.
func TestTheBrowserTabStaysAsThePersonLeftIt(t *testing.T) {
	const chosen = "http://127.0.0.1:2/chosen"
	aRemoteHost(t, true, func(string) { tab.show(chosen) })
	shopCheckout(t, runningApp(t))
	t.Setenv("AO_SESSION_ID", "shop-1")
	tab.show(agentsPreview)
	dir := t.TempDir()
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--with-me", "--on", "here", "--out", dir, "--", "true"); err != nil {
		t.Fatalf("err = %v\n%s", err, out)
	}
	if tab.url != chosen {
		t.Errorf("the Browser tab shows %q", tab.url)
	}
	report, _ := os.ReadFile(filepath.Join(dir, "report.html"))
	if !strings.Contains(string(report), "Passed") || strings.Contains(string(report), "took part") {
		t.Errorf("nobody did anything, and the report says otherwise")
	}
}

// A preview that does not open leaves the address in the output. The report
// claims no more than what is known.
func TestAPersonWithoutABrowserTab(t *testing.T) {
	aRemoteHost(t, true, nil)
	shopCheckout(t, runningApp(t))
	t.Setenv("AO_SESSION_ID", "shop-1")
	dir := t.TempDir()
	out, _, err := executeCLI(t, noBrowserProgram, "verify", "--with-me", "--on", "here", "--out", dir, "--", "true")
	if err != nil || !strings.Contains(out, "finds the app at http://127.0.0.1:") || !strings.Contains(out, "It did not open in the session's Browser tab") {
		t.Fatalf("err = %v\n%s", err, out)
	}
	if report, _ := os.ReadFile(filepath.Join(dir, "report.html")); strings.Contains(string(report), "took part") {
		t.Error("the report says that a person took part")
	}
}

// aPeer answers a run with these frames, and then with what it gets back after
// the objects.
func aPeer(t *testing.T, answer chan<- string, frames ...verifyFrame) func(context.Context, io.ReadWriter) error {
	return func(_ context.Context, conn io.ReadWriter) error {
		in := bufio.NewReader(conn)
		line, err := in.ReadBytes('\n')
		var order verifyOrder
		if err := errors.Join(err, json.Unmarshal(line, &order)); err != nil {
			return err
		}
		for _, packed := range order.Checkouts {
			if _, err := io.CopyN(io.Discard, in, packed.Size); err != nil {
				return err
			}
		}
		for _, frame := range frames {
			if err := json.NewEncoder(conn).Encode(frame); err != nil {
				return err
			}
		}
		said, _ := in.ReadString('\n')
		answer <- said
		return nil
	}
}

// An older machine would test for minutes, and then its report is refused.
func TestVersionsAreComparedBeforeTheTest(t *testing.T) {
	passed := verifyFrame{Result: &verify.Result{OK: true}}
	answer := make(chan string, 2)
	for _, args := range [][]string{{}, {"--with-me"}} {
		stop := aRemoteHostThat(t, aPeer(t, answer, verifyFrame{}, verifyFrame{Log: "Getting the code...\n"}, passed), nil)
		shopCheckout(t, runningApp(t))
		out, errOut, err := executeCLI(t, noBrowserProgram, slices.Concat([]string{"verify", "--out", t.TempDir()}, args, []string{"--", "true"})...)
		if ExitCode(err) != exitNotTested || !strings.Contains(err.Error()+out+errOut, "Build Box: its Orchestrator is too old for this one; update it there") || strings.Contains(out, "Getting the code") {
			t.Errorf("%v: an older machine: err = %v\n%s%s", args, err, out, errOut)
		}
		stop()
	}
	var out bytes.Buffer
	t.Setenv("AO_DATA_DIR", t.TempDir())
	cmd := NewRootCommand(Deps{In: strings.NewReader(fmt.Sprintf(`{"key":%q,"checkouts":[{"folder":"shop"}]}`+"\n", strings.Repeat("a1", 8))), Out: &out, Err: io.Discard})
	cmd.SetArgs([]string{"verify-host"})
	if err := cmd.ExecuteContext(t.Context()); err != nil {
		t.Fatal(err)
	}
	if said := out.String(); !strings.Contains(said, `"notTested":"the Orchestrator of the computer that asks is too old`) || strings.Contains(said, "Getting the code") {
		t.Errorf("an older computer that asks hears %s", said)
	}
}

func TestATestWithAPersonHearsThatTheAppIsNotShown(t *testing.T) {
	answer := make(chan string, 2)
	shopCheckout(t, runningApp(t))
	// Nothing listens there. The machine hears it, and so does not start the test.
	for _, app := range []string{"http://127.0.0.1:9/", "http://localhost/"} {
		aRemoteHostThat(t, aPeer(t, answer, verifyFrame{Protocol: verifyProtocol}, verifyFrame{App: app}), nil)
		for len(answer) > 0 {
			<-answer
		}
		if _, _, err := executeCLI(t, noBrowserProgram, "verify", "--with-me", "--out", t.TempDir(), "--", "true"); err == nil {
			t.Errorf("%s: no error", app)
		}
		if said := <-answer; !strings.Contains(said, "cannot be shown on the other computer") || strings.Contains(said, "has no port") {
			t.Errorf("%s: this computer said %q", app, said)
		}
	}
}

// A report with a video takes a while, and the app's port there is free by then.
func TestTheAppIsNotForwardedWhileTheReportArrives(t *testing.T) {
	app := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(app.Close)
	shown, after := "", ""
	gone := false
	aRemoteHostThat(t, func(ctx context.Context, conn io.ReadWriter) error {
		if err := aPeer(t, make(chan string, 1), verifyFrame{Protocol: verifyProtocol}, verifyFrame{App: app.URL + "/"})(ctx, conn); err != nil {
			return err
		}
		if err := json.NewEncoder(conn).Encode(verifyFrame{Result: &verify.Result{OK: true}}); err != nil {
			return err
		}
		address, err := url.Parse(shown)
		if err != nil {
			return err
		}
		for range 100 {
			open, err := net.Dial("tcp", address.Host) //nolint:noctx // on this computer
			if gone = err != nil; !gone {
				_ = open.Close()
			}
			tab.mu.Lock()
			after = tab.url
			tab.mu.Unlock()
			if gone && after == agentsPreview {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		return nil
	}, func(address string) { shown = address })
	shopCheckout(t, runningApp(t))
	t.Setenv("AO_SESSION_ID", "shop-1")
	tab.show(agentsPreview)
	_, _, err := executeCLI(t, noBrowserProgram, "verify", "--with-me", "--out", t.TempDir(), "--", "true")
	if err == nil || !strings.Contains(err.Error(), "its report did not arrive") {
		t.Errorf("err = %v", err)
	}
	if shown == "" || !gone || after != agentsPreview {
		t.Errorf("shown at %q; while the report arrives: gone = %v, the Browser tab shows %q", shown, gone, after)
	}
}

// Another run's app can take the port as soon as this one's is stopped, long
// before the result is here.
func TestThePersonNeverReachesTheNextAppOnThePort(t *testing.T) {
	serve := func(listener net.Listener, text string) *http.Server {
		server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, text) }), ReadHeaderTimeout: time.Minute}
		go func() { _ = server.Serve(listener) }()
		t.Cleanup(func() { _ = server.Close() })
		return server
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0") //nolint:noctx // on this computer
	if err != nil {
		t.Fatal(err)
	}
	at := listener.Addr().String()
	mine := serve(listener, "mine")
	client := &http.Client{Timeout: 5 * time.Second} // keeps its connection, as a browser does
	get := func(address string) string {
		res, err := client.Get(address) //nolint:noctx // on this computer
		if err != nil {
			return ""
		}
		defer func() { _ = res.Body.Close() }()
		page, _ := io.ReadAll(res.Body)
		return string(page)
	}
	shown, during, hidden, next, after := "", "", "", "", "not asked"
	aRemoteHostThat(t, func(ctx context.Context, conn io.ReadWriter) error {
		said := make(chan string, 1)
		if err := aPeer(t, said, verifyFrame{Protocol: verifyProtocol}, verifyFrame{App: "http://" + at + "/"})(ctx, conn); err != nil {
			return err
		}
		during = get(shown)
		if err := json.NewEncoder(conn).Encode(verifyFrame{Hide: true}); err != nil {
			return err
		}
		if _, err := bufio.NewReader(conn).ReadString('\n'); err != nil {
			return err
		}
		tab.mu.Lock()
		hidden = tab.url
		tab.mu.Unlock()
		_ = mine.Close()
		again, err := net.Listen("tcp", at) //nolint:noctx // on this computer
		if err != nil {
			return err
		}
		serve(again, "another's")
		next, after = get("http://"+at+"/"), get(shown)
		return json.NewEncoder(conn).Encode(verifyFrame{Result: &verify.Result{OK: true}})
	}, func(address string) { shown = address })
	shopCheckout(t, runningApp(t))
	t.Setenv("AO_SESSION_ID", "shop-1")
	tab.show(agentsPreview)
	_, _, _ = executeCLI(t, noBrowserProgram, "verify", "--with-me", "--out", t.TempDir(), "--", "true")
	if during != "mine" || next != "another's" || after != "" || hidden != agentsPreview {
		t.Errorf("shown at %q: %q during the test, then %q while the port has %q; the Browser tab shows %q", shown, during, after, next, hidden)
	}
}

// A session has one Browser tab, so its person takes part in one test at a time.
func TestTwoTestsDoNotShareAPerson(t *testing.T) {
	opened := make(chan string, 1)
	aRemoteHost(t, true, func(address string) { opened <- address })
	shopCheckout(t, runningApp(t))
	t.Setenv("AO_SESSION_ID", "shop-1")
	tab.show(agentsPreview)
	_, dataDir, _, err := config.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	first, err := takePerson(t.Context(), verify.LockDir(dataDir), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	ended := make(chan string, 1)
	dir := t.TempDir()
	go func() {
		out, _, err := executeCLI(t, noBrowserProgram, "verify", "--with-me", "--on", "here", "--out", dir, "--", "true")
		ended <- fmt.Sprintf("%v\n%s", err, out)
	}()
	select {
	case address := <-opened:
		t.Errorf("%s is shown beside the first test's app", address)
	case said := <-ended:
		t.Errorf("the second test did not wait: %s", said)
	case <-time.After(time.Second):
	}
	first()
	if said := <-ended; !strings.HasPrefix(said, "<nil>") || !strings.Contains(said, "has the person's attention. Waiting") || len(opened) != 1 || tab.url != agentsPreview {
		t.Errorf("the second test: %s\nthe Browser tab shows %q", said, tab.url)
	}
}

// The app is not shown, so its test does not start.
func TestATestDoesNotStartWithoutItsPerson(t *testing.T) {
	var result verify.Result
	out := t.TempDir()
	app := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(app.Close)
	opts := verify.Options{Root: out, OutDir: out, LockDir: t.TempDir(), Log: io.Discard, Recipe: verify.Recipe{URL: app.URL, Test: "touch ran"},
		Show: func(string) (func(), error) { return nil, errors.New("no way there") }}
	if err := verify.Run(t.Context(), opts, &result); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(out, "ran")); err == nil || result.OK || !strings.Contains(result.Steps[len(result.Steps)-1].Detail, "no way there") {
		t.Errorf("result = %+v, stat = %v", result, err)
	}
}

// deliver sends the result and folder's files as the other machine does. after
// bytes of them the connection ends; 0 is never.
func deliver(t *testing.T, folder, outDir string, result verify.Result, after int) (string, error) {
	t.Helper()
	var sent, log bytes.Buffer
	answer := &verifyAnswer{out: &sent}
	answer.send(verifyFrame{Protocol: verifyProtocol})
	hello := sent.Len()
	if err := answer.finish(&result, folder); err != nil {
		t.Fatal(err)
	}
	data := sent.Bytes()
	if after > 0 {
		data = data[:hello+bytes.IndexByte(data[hello:], '\n')+1+after]
	}
	here, there := net.Pipe()
	go func() { _, _ = there.Write(data); _ = there.Close() }()
	got, err := receiveVerify(here, &log, outDir, nil, func() {})
	if err == nil && got.OK != result.OK {
		t.Errorf("result = %+v", got)
	}
	return log.String(), err
}

func TestAReportArrivesWholeOrNotAtAll(t *testing.T) {
	folder, out := t.TempDir(), t.TempDir()
	put := func(dir, name, text string) {
		t.Helper()
		if err := errors.Join(os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o700), os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	put(folder, "00-extra", "secret")
	put(folder, "more/page.txt", "page")
	put(folder, "report.html", "the new one")
	put(folder, "video.mp4", strings.Repeat("v", 3000))
	put(out, "report.html", "an older run's")
	result := verify.Result{OK: true, Report: "report.html", Video: "video.mp4"}
	old := func(why string) {
		t.Helper()
		if text, _ := os.ReadFile(filepath.Join(out, "report.html")); string(text) != "an older run's" {
			t.Errorf("%s: report.html = %q", why, text)
		}
		if left, _ := os.ReadDir(out); len(left) != 1 {
			t.Errorf("%s: left %v", why, left)
		}
	}
	// Between two files, in one, and right before the end.
	for _, after := range []int{1024, 1500, 4 * 1024} {
		if _, err := deliver(t, folder, out, result, after); err == nil || !strings.Contains(err.Error(), "the test passed, but its report did not arrive") {
			t.Errorf("after %d bytes: err = %v", after, err)
		}
		old("interrupted")
	}
	limit := maxVerifyFiles
	maxVerifyFiles = 3 << 10
	if _, err := deliver(t, folder, out, result, 0); err == nil || !strings.Contains(err.Error(), "its files are larger than") {
		t.Errorf("too much arrives: err = %v", err)
	}
	maxVerifyFiles = limit
	old("too large")
	missing := result
	missing.TestLog = "test.log"
	if _, err := deliver(t, folder, out, missing, 0); err == nil || !strings.Contains(err.Error(), "test.log is not among its files") {
		t.Errorf("a file of the report is missing: err = %v", err)
	}
	old("incomplete")

	if err := os.Chmod(filepath.Join(folder, "00-extra"), 0); err != nil {
		t.Fatal(err)
	}
	log, err := deliver(t, folder, out, result, 0)
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"report.html": "the new one", "more/page.txt": "page"} {
		if text, _ := os.ReadFile(filepath.Join(out, name)); string(text) != want {
			t.Errorf("%s = %q", name, text)
		}
	}
	if left, _ := filepath.Glob(filepath.Join(out, ".a*")); len(left) > 0 {
		t.Errorf("left %v", left)
	}
	// A file that cannot be put there leaves the older report whole.
	put(out, "report.html", "an older run's")
	put(out, "test.log", "an older run's log")
	put(folder, "test.log/part", "new")
	put(folder, "zz/last", "new")
	put(out, "zz", "in the way")
	if _, err := deliver(t, folder, out, result, 0); err == nil {
		t.Error("no error for a file that cannot be put there")
	}
	for name, want := range map[string]string{"report.html": "an older run's", "test.log": "an older run's log", "zz": "in the way", "more/page.txt": "page"} {
		if text, _ := os.ReadFile(filepath.Join(out, name)); string(text) != want {
			t.Errorf("after a failure: %s = %q", name, text)
		}
	}
	// A folder with the name of a file is not an older run's.
	folder, out = t.TempDir(), t.TempDir()
	put(folder, "report.html", "the new one")
	put(folder, "test.log", "new")
	put(out, "report.html", "an older run's")
	put(out, "test.log/keep.txt", "the person's")
	if _, err := deliver(t, folder, out, verify.Result{OK: true, Report: "report.html"}, 0); err == nil || !strings.Contains(err.Error(), "test.log in the output folder is a folder") {
		t.Errorf("a folder is in the way: err = %v", err)
	}
	for name, want := range map[string]string{"report.html": "an older run's", "test.log/keep.txt": "the person's"} {
		if text, _ := os.ReadFile(filepath.Join(out, name)); string(text) != want {
			t.Errorf("with a folder in the way: %s = %q", name, text)
		}
	}
	if os.Getuid() != 0 && !strings.Contains(log, `Not sent with the report: "00-extra" (permission denied)`) {
		t.Errorf("log = %q", log)
	}
}

// The needs are those of the test that runs, not of the one it replaces. This
// computer has no Docker.
func TestTheNeedsFollowTheTest(t *testing.T) {
	aRemoteHost(t, false, nil)
	bin, path := t.TempDir(), os.Getenv("PATH")
	for _, program := range []string{"sh", "git", "python3"} {
		found, err := exec.LookPath(program)
		if err != nil {
			t.Skip("no " + program)
		}
		if err := os.Symlink(found, filepath.Join(bin, program)); err != nil {
			t.Fatal(err)
		}
	}
	app := strings.TrimSuffix(runningApp(t), "}")
	for _, tc := range []struct {
		recipe, test string
		runs         bool
	}{
		{`,"test":"docker ps"}`, "true", true},
		{`}`, "docker ps", false},
		{`,"needs":["python3"],"test":"docker ps"}`, "", false},
		{`,"needs":["python3"],"test":"docker ps"}`, "true", true},
		{`,"needs":["python3"]}`, "docker run x", false},
		{`,"needs":["docker"],"test":"true"}`, "", false},
	} {
		t.Setenv("PATH", path)
		shopCheckout(t, app+tc.recipe)
		t.Setenv("PATH", bin)
		args := []string{"verify", "--on", "here", "--out", t.TempDir()}
		if tc.test != "" {
			args = append(args, "--", tc.test)
		}
		out, _, err := executeCLI(t, noBrowserProgram, args...)
		if tc.runs && err != nil || !tc.runs && ExitCode(err) != exitNotTested {
			t.Errorf("%s with the test %q: err = %v\n%s", tc.recipe, tc.test, err, out)
		}
	}
}

// A person's own computer gets nothing installed unless they agreed.
func TestInstallingHereNeedsTheFlag(t *testing.T) {
	t.Setenv(testSuiteEnv, "1")
	if runtime.GOOS != "linux" {
		if _, _, err := executeCLI(t, noBrowserProgram, "verify", "--install"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "test-suite-setup") {
			t.Errorf("err = %v", err)
		}
		return
	}
	aRemoteHost(t, false, nil)
	shopCheckout(t, strings.TrimSuffix(runningApp(t), "}")+`,"test":"docker ps"}`)
	bin, asked := t.TempDir(), filepath.Join(t.TempDir(), "asked")
	for _, program := range []string{"sh", "git"} {
		found, err := exec.LookPath(program)
		if err != nil {
			t.Skip("no " + program)
		}
		if err := os.Symlink(found, filepath.Join(bin, program)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(bin, "sudo"), []byte("#!/bin/sh\necho \"$*\" >>'"+asked+"'\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	out, errOut, err := executeCLI(t, noBrowserProgram, "verify", "--on", "here", "--out", t.TempDir())
	if said := out + errOut; ExitCode(err) != exitNotTested || !strings.Contains(said, "the test-suite-setup skill, after you agree") {
		t.Errorf("without the flag: err = %v\n%s", err, said)
	}
	if _, err := os.Stat(asked); err == nil {
		t.Error("without the flag, it tried to install")
	}
	_, _, err = executeCLI(t, noBrowserProgram, "verify", "--on", "here", "--install", "--out", t.TempDir())
	if ExitCode(err) != exitNotTested || !strings.Contains(err.Error(), "sudo true && ao verify --install") {
		t.Errorf("sudo asks for a password: err = %v", err)
	}
	if calls, _ := os.ReadFile(asked); string(calls) != "-n true\n" {
		t.Errorf("sudo was called with %q", calls)
	}
	t.Setenv(envSessionArtifactsDir, t.TempDir())
	if _, _, err := executeCLI(t, noBrowserProgram, "verify", "--install"); ExitCode(err) != 2 {
		t.Errorf("in a Cloud session: err = %v", err)
	}
}

func TestATestAsksOnlyAPersonWhoTakesPart(t *testing.T) {
	t.Setenv(testSuiteEnv, "1")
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
	// A copy on this computer lacks it just the same.
	if _, _, err := executeCLI(t, noBrowserProgram, "verify", "--on", "here", "--out", t.TempDir(), "--", "cat my.env"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "ignored by Git") {
		t.Errorf("here: err = %v", err)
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
	t.Setenv(testSuiteEnv, "1")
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

func TestAMachineWithTestSuiteOffTestsNothing(t *testing.T) {
	aRemoteHostWithSwitch(t, false, func(context.Context, io.ReadWriter) error { t.Error("it tests"); return nil }, nil)
	shopCheckout(t, runningApp(t))
	_, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", t.TempDir(), "--", "true")
	if ExitCode(err) != exitNotTested || !strings.Contains(err.Error(), "not tested: Build Box: Test suite is off there") {
		t.Errorf("err = %v", err)
	}
}

// The test is of the change as it would land, here and on another machine.
func TestVerifyTestsTheChangeWithTheNewestMain(t *testing.T) {
	aRemoteHost(t, true, nil)
	root := shopCheckout(t, runningApp(t))
	origin := filepath.Join(filepath.Dir(root), "acme", "shop")
	land := func(name, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(origin, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		for _, args := range [][]string{{"add", "."}, {"-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", name}} {
			if out, err := exec.CommandContext(t.Context(), "git", append([]string{"-C", origin}, args...)...).CombinedOutput(); err != nil {
				t.Fatalf("git %v: %v\n%s", args, err, out)
			}
		}
	}
	land("landed.txt", "meanwhile")
	land(".ao/landed", "not this change's")
	recipeFile, script := filepath.Join(root, ".ao/verify.json"), filepath.Join(root, ".ao/flow.sh")
	recipe, _ := os.ReadFile(recipeFile)
	const note = "decides what is tested"
	for _, machine := range []string{"build box", hereMachine} {
		dir := t.TempDir()
		out, _, err := executeCLI(t, noBrowserProgram, "verify", "--on", machine, "--out", dir, "--", "cat landed.txt && ./flow.sh")
		if err != nil {
			t.Fatalf("%s: err = %v\n%s", machine, err, out)
		}
		page, _ := os.ReadFile(filepath.Join(dir, "report.html"))
		for _, want := range []string{"Test of my-shop", " + ", " of ", "with changes that are not committed"} {
			if !strings.Contains(string(page), want) {
				t.Errorf("%s: the report lacks %q", machine, want)
			}
		}
		if strings.Contains(string(page)+out, note) {
			t.Errorf("%s: an edit of the recipe that is not this change's:\n%s", machine, out)
		}
		if err := errors.Join(os.WriteFile(recipeFile, append(slices.Clone(recipe), '\n'), 0o600), os.WriteFile(script, nil, 0o600)); err != nil {
			t.Fatal(err)
		}
		for _, args := range [][]string{{"--as-is", "--", "test ! -e landed.txt && ./flow.sh"}, {"--", "./flow.sh"}} {
			out, _, err := executeCLI(t, noBrowserProgram, append([]string{"verify", "--on", machine, "--out", dir}, args...)...)
			if err != nil {
				t.Errorf("%s: %v: err = %v\n%s", machine, args, err, out)
			}
			page, _ := os.ReadFile(filepath.Join(dir, "report.html"))
			for _, want := range []string{".ao/verify.json", ".ao/flow.sh", note} {
				if !strings.Contains(string(page), want) || !strings.Contains(out, want) {
					t.Errorf("%s: %v: the report or the output lacks %q:\n%s", machine, args, want, out)
				}
			}
		}
		if err := errors.Join(os.WriteFile(recipeFile, recipe, 0o600), os.Remove(script)); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := executeCLI(t, noBrowserProgram, "verify", "--base", "typo", "--out", t.TempDir()); ExitCode(err) != 2 || !strings.Contains(err.Error(), "--base typo: ") {
		t.Errorf("a base that is not there: err = %v", err)
	}
	land("committed.txt", "main's own")
	dir := t.TempDir()
	out, _, err := executeCLI(t, noBrowserProgram, "verify", "--out", dir, "--", "./flow.sh")
	if ExitCode(err) != 1 || !strings.Contains(out, "both change committed.txt") || strings.Contains(out, "Testing on") {
		t.Errorf("a conflict: err = %v\n%s", err, out)
	}
	if page, _ := os.ReadFile(filepath.Join(dir, "report.html")); !strings.Contains(string(page), "both change committed.txt") {
		t.Error("the report does not name the conflict")
	}
	// Without an origin there is no newest main, which is fine until somebody asks for a branch.
	if out, err := exec.CommandContext(t.Context(), "git", "-C", root, "remote", "remove", "origin").CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if out, _, err := executeCLI(t, noBrowserProgram, "verify", "--on", "here", "--out", t.TempDir(), "--", "./flow.sh"); err != nil {
		t.Errorf("no origin: err = %v\n%s", err, out)
	}
	out, _, err = executeCLI(t, noBrowserProgram, "verify", "--on", "here", "--base", "release", "--out", t.TempDir(), "--", "./flow.sh")
	if ExitCode(err) != 2 || !strings.Contains(err.Error(), "--base release: this repository has no origin") || strings.Contains(out, "Start the app") {
		t.Errorf("--base without an origin: err = %v\n%s", err, out)
	}
}

func TestTheProjectsOwnBaseIsMerged(t *testing.T) {
	cfg := setConfigEnv(t)
	root := shopCheckout(t, `{"version":1,"start":"exit 3","url":"http://127.0.0.1:9/"}`)
	origin, _ := exec.CommandContext(t.Context(), "git", "-C", root, "config", "remote.origin.url").Output()
	repo := strings.TrimSpace(string(origin))
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/projects/shop" {
			http.NotFound(w, r)
			return
		}
		_, _ = fmt.Fprintf(w, `{"status":"ok","project":{"id":"shop","repo":%q,"defaultBranch":"main","config":{"defaultBranch":"release"}}}`, repo)
	}))
	defer daemon.Close()
	writeRunFileFor(t, cfg, daemon)
	c := &commandContext{deps: Deps{}.withDefaults()}
	base := func() string { return c.projectBase(t.Context(), root) }
	if got := base(); got != "" {
		t.Errorf("outside a session it is %q", got)
	}
	t.Setenv("AO_PROJECT_ID", "shop")
	if got := base(); got != "release" {
		t.Errorf("it is %q", got)
	}
	repo = "https://github.com/acme/other"
	if got := base(); got != "" {
		t.Errorf("for another repository it is %q", got)
	}
}

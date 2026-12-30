package agentauth

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// switchableProberFake reports a sign-in state the test can change while a
// login is running.
type switchableProberFake struct {
	mu    sync.Mutex
	state domain.AgentAuthenticationState
}

func (f *switchableProberFake) set(state domain.AgentAuthenticationState) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state = state
}

func (f *switchableProberFake) ResolveAgentBinary(_ context.Context, agentID string) (string, error) {
	return "/test/bin/" + agentID, nil
}
func (f *switchableProberFake) ProbeLoginAuthentication(context.Context, string) (domain.AgentAuthenticationObservation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return domain.AgentAuthenticationObservation{State: f.state, Freshness: domain.AgentReadinessFresh}, nil
}

const agyMenuScreen = "Welcome to the Antigravity CLI. You are currently not signed in.\n" +
	"Select login method:\n> 1. Google OAuth\n  2. Use a Google Cloud project\n↑/↓ Navigate · enter Select\n"

// agyWrappedLink is how Agy prints its sign-in link: wrapped across
// full-width lines, followed by its viewport footer.
var agyWrappedLink = []string{
	"https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=107100",
	"6060591-example.apps.googleusercontent.com&code_challenge=abc&code_challenge_m",
	"ethod=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&resp",
	"onse_type=code&state=xyz",
}

const agyLink = "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-example.apps.googleusercontent.com&code_challenge=abc&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=xyz"

// agyShortLink is a complete sign-in link that fits on one line.
const agyShortLink = "https://accounts.google.com/o/oauth2/auth?client_id=x&redirect_uri=y&response_type=code&state=z"

func withVirtualTime(test func(*testing.T)) func(*testing.T) {
	return func(t *testing.T) {
		synctest.Test(t, test)
	}
}

func waitFor(t *testing.T, what string, timeout time.Duration, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if done() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// onPlatform pins the platform guided sign-in is checked against. Tests using
// it must not run in parallel.
func onPlatform(t *testing.T, goos string) {
	t.Helper()
	previous := currentGOOS
	currentGOOS = goos
	t.Cleanup(func() { currentGOOS = previous })
}

func (f *guidedTerminalFake) setOutput(output string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.output = output
}

func (f *guidedTerminalFake) pressed() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.keys...)
}

func (f *guidedTerminalFake) openCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.opens
}

func (f *guidedTerminalFake) isClosed() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closed
}

func TestAgyLoginMethodsListGoogleAccountAndCloudProject(t *testing.T) {
	for _, goos := range []string{"darwin", "windows"} {
		t.Run(goos, func(t *testing.T) {
			onPlatform(t, goos)

			var ids []string
			for _, method := range loginMethods("agy") {
				ids = append(ids, method.ID)
				if method.Secret {
					t.Fatalf("method %q asks for a secret", method.ID)
				}
			}
			if want := []string{"browser", "cloud_project", "native"}; !reflect.DeepEqual(ids, want) {
				t.Fatalf("agy methods = %v, want %v", ids, want)
			}
		})
	}
}

// agyCloudFirstMenuScreen is Agy 1.5's login menu: Google Cloud first, with
// Google OAuth moved into the "Other sign-in options" submenu.
const agyCloudFirstMenuScreen = "Welcome back! You are currently not signed in.\n" +
	"Select login method:\n> 1. Continue with Google Cloud\n  2. Other sign-in options\n↑/↓ Navigate · enter Select\n"

const agyOtherSignInScreen = "Welcome back! You are currently not signed in.\n" +
	"Select login method:\n> 1. Google OAuth\n  2. Use a Google Cloud project\n· esc Back\n"

// A Google account sign-in must not take the Google Cloud entry Agy 1.5 puts
// first: that path ends at a billing model choice.
// TestGuidedLoginDarwin pins currentGOOS to "darwin" once and runs all
// darwin-only guided login scenarios in parallel so their real poll/settle
// timers overlap instead of accumulating serially.
func TestGuidedLoginDarwin(t *testing.T) {
	onPlatform(t, "darwin")
	fastGuidedDelays(t)
	for _, tc := range []struct {
		name string
		fn   func(*testing.T)
	}{
		{"AgyGoogleLoginOpensOtherSignInOptionsWhenGoogleCloudComesFirst", testAgyGoogleLoginOpensOtherSignInOptionsWhenGoogleCloudComesFirst},
		{"AgyGoogleLoginChoosesContinueWithGoogleOnTheSSOMenu", testAgyGoogleLoginChoosesContinueWithGoogleOnTheSSOMenu},
		{"AgyCloudProjectLoginFailsOnTheSSOMenu", withVirtualTime(testAgyCloudProjectLoginFailsOnTheSSOMenu)},
		{"AgyLoginCommandSignsInWithoutTheMenu", testAgyLoginCommandSignsInWithoutTheMenu},
		{"AgyLoginCommandFailsWhenItRejectsTheCode", testAgyLoginCommandFailsWhenItRejectsTheCode},
		{"AgyLoginCommandRunsInTheAccountFolder", testAgyLoginCommandRunsInTheAccountFolder},
		{"AgyWithoutLoginCommandKeepsTheMenu", testAgyWithoutLoginCommandKeepsTheMenu},
		{"AgyGoogleLoginDrivesMenuShowsLinkAndFinishesWhileAgyRuns", testAgyGoogleLoginDrivesMenuShowsLinkAndFinishesWhileAgyRuns},
		{"AgyCloudProjectLoginWalksBothMenus", withVirtualTime(testAgyCloudProjectLoginWalksBothMenus)},
		{"GuidedLoginFinishesOnlyAfterItsStepsAreSent", withVirtualTime(testGuidedLoginFinishesOnlyAfterItsStepsAreSent)},
		{"GuidedLoginThatExitsWithStepsUnsentFails", withVirtualTime(testGuidedLoginThatExitsWithStepsUnsentFails)},
		{"GuidedLoginReplacesAnExistingSignIn", testGuidedLoginReplacesAnExistingSignIn},
		{"GuidedLoginFailsWhenAgyRestartsStillSignedIn", testGuidedLoginFailsWhenAgyRestartsStillSignedIn},
		{"GuidedLoginSkipsTrustWhenAgyOpensItsChat", withVirtualTime(testGuidedLoginSkipsTrustWhenAgyOpensItsChat)},
		{"GuidedLoginDoesNotSignOutAfterAFreshSignIn", testGuidedLoginDoesNotSignOutAfterAFreshSignIn},
		{"AgyLoginTakesTheAuthorizationCodeFromThePanel", testAgyLoginTakesTheAuthorizationCodeFromThePanel},
		{"AgyLoginFailsWhenAgyRejectsTheCode", testAgyLoginFailsWhenAgyRejectsTheCode},
		{"AgyLoginFailsAtTheBillingModelMenu", testAgyLoginFailsAtTheBillingModelMenu},
		{"AgyLoginIgnoresARejectionPrintedBeforeTheCode", testAgyLoginIgnoresARejectionPrintedBeforeTheCode},
		{"GuidedLoginIgnoresAStaleSignIn", testGuidedLoginIgnoresAStaleSignIn},
		{"GuidedLoginWaitsForItsMenu", testGuidedLoginWaitsForItsMenu},
		{"GuidedLoginRefusesCredentials", testGuidedLoginRefusesCredentials},
		{"AgyNativeSignInIsNotEndedByAnExistingSignIn", withVirtualTime(testAgyNativeSignInIsNotEndedByAnExistingSignIn)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			tc.fn(t)
		})
	}
}

func testAgyGoogleLoginOpensOtherSignInOptionsWhenGoogleCloudComesFirst(t *testing.T) {

	pty := &guidedTerminalFake{output: agyCloudFirstMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	if _, err := svc.StartLogin(t.Context(), "agy", "browser", ""); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the submenu to be opened", 5*time.Second, func() bool { return len(pty.pressed()) >= 2 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"next", "select"}) {
		t.Fatalf("keys = %v, want [next select] onto Other sign-in options", got)
	}
	pty.setOutput(agyOtherSignInScreen)
	waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 3 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"next", "select", "select"}) {
		t.Fatalf("keys = %v, want [next select select] ending on Google OAuth", got)
	}
}

// agySSOMenuScreen is Agy 1.5.30's login menu, as a signed-out agy shows it
// on start and right after /logout.
const agySSOMenuScreen = "Welcome to the Antigravity CLI. You are currently not signed in.\n" +
	"Select login method:\n > 1. Continue with Google\n   2. Use enterprise SSO\n↑/↓ Navigate · enter Select\n"

// On Agy 1.5.30 a Google sign-in is the highlighted first entry: Enter alone
// chooses it, no later step waits for a menu that never comes, and the code
// box opens under the link.
func testAgyGoogleLoginChoosesContinueWithGoogleOnTheSSOMenu(t *testing.T) {

	pty := &guidedTerminalFake{output: agySSOMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Continue with Google to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select"}) {
		t.Fatalf("keys = %v, want [select] for the highlighted Continue with Google entry", got)
	}
	pty.setOutput(agySSOMenuScreen + " ⣷  Signing in...Your browser should open automatically. If not:\n " + agyShortLink + "\n" +
		" → Click here to authenticate\n If you aren't automatically redirected, paste the authorization code below:\n authorization code...\n")
	var current LoginSnapshot
	waitFor(t, "the code box", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.AcceptsCode
	})
	if current.Status != "running" || current.LoginURL != agyShortLink {
		t.Fatalf("snapshot = %+v, want running with the link and the code box", current)
	}
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select"}) {
		t.Fatalf("keys = %v, want no key after Continue with Google", got)
	}
}

// Agy 1.5.30's menu has no Google Cloud entry; its second entry is enterprise
// SSO. A Google Cloud login must fail without pressing a key.
func testAgyCloudProjectLoginFailsOnTheSSOMenu(t *testing.T) {

	pty := &guidedTerminalFake{output: agySSOMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "cloud_project", "")
	if err != nil {
		t.Fatal(err)
	}
	var current LoginSnapshot
	waitFor(t, "the login to end", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "failed" {
		t.Fatalf("status = %q, want failed on the enterprise SSO menu", current.Status)
	}
	if got := pty.pressed(); len(got) != 0 {
		t.Fatalf("keys = %v, want none", got)
	}
}

// agyHelpAnswers makes svc's command runner answer as TestUILoginHelper's
// mode does, and returns the argv of every command it was asked to run.
func agyHelpAnswers(svc *Service, mode string) func() [][]string {
	var mu sync.Mutex
	var ran [][]string
	svc.commandContext = func(ctx context.Context, name string, args ...string) *exec.Cmd {
		mu.Lock()
		ran = append(ran, append([]string{name}, args...))
		mu.Unlock()
		cmd := process.CommandContext(ctx, os.Args[0], "-test.run=^TestUILoginHelper$")
		cmd.Env = append(os.Environ(), "AO_TEST_UI_LOGIN="+mode)
		return cmd
	}
	return func() [][]string {
		mu.Lock()
		defer mu.Unlock()
		return append([][]string(nil), ran...)
	}
}

// agyLoginCommandScreen is what `agy login --no-browser` prints, its link on
// one line.
const agyLoginCommandScreen = "Open this URL in a browser to sign in with Google:\n\n  " + agyShortLink + "\n\n" +
	"Paste the authorization code (or full callback URL) and press Enter:\n"

// An Agy with `agy login --no-browser` signs in through it: no menu keys, the
// panel opens the link and takes the code, and the login succeeds once Agy
// reports its sign-in and exits.
func testAgyLoginCommandSignsInWithoutTheMenu(t *testing.T) {

	pty := &guidedTerminalFake{output: agyLoginCommandScreen}
	prober := &switchableProberFake{state: domain.AgentAuthenticationUnknown}
	svc := NewWithAgentResolver(foundExecutable("agy"), prober, pty, "")
	t.Cleanup(svc.Close)
	ran := agyHelpAnswers(svc, "agy-login-help")

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	if got := ran(); !reflect.DeepEqual(got, [][]string{{"/test/bin/agy", "login", "--help"}}) {
		t.Fatalf("ran = %v, want only agy's login help", got)
	}
	if !reflect.DeepEqual(pty.input.Argv, []string{"/test/bin/agy", "login", "--no-browser"}) || !pty.input.HideFromList {
		t.Fatalf("terminal input = %+v, want hidden agy login --no-browser", pty.input)
	}
	if !started.PanelOpensLink || started.Method != "browser" {
		t.Fatalf("started = %+v, want a browser login the panel opens", started)
	}
	var current LoginSnapshot
	waitFor(t, "the link and the code box", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.AcceptsCode && current.LoginURL != ""
	})
	if current.LoginURL != agyShortLink || !current.PanelOpensLink {
		t.Fatalf("snapshot = %+v, want the printed link for the panel to open", current)
	}
	if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "4/0AbC_def-123"); err != nil {
		t.Fatal(err)
	}
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"code:4/0AbC_def-123", "select"}) {
		t.Fatalf("keys = %v, want only the code then Enter", got)
	}
	prober.set(domain.AgentAuthenticationAuthorized)
	pty.setOutput(agyLoginCommandScreen + "4/0AbC_def-123\nSigned in as someone@example.com (Google AI Pro).\n")
	pty.mu.Lock()
	pty.alive = false
	pty.mu.Unlock()
	waitFor(t, "the login to end", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "succeeded" {
		t.Fatalf("status = %q, want succeeded", current.Status)
	}
}

// A rejected code makes `agy login` exit with an error and leaves an earlier
// sign-in in place. The probe still finds that sign-in, but the login fails.
func testAgyLoginCommandFailsWhenItRejectsTheCode(t *testing.T) {

	pty := &guidedTerminalFake{output: agyLoginCommandScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationAuthorized}, pty, "")
	t.Cleanup(svc.Close)
	agyHelpAnswers(svc, "agy-login-help")

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the code box", 5*time.Second, func() bool {
		current, err := svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.AcceptsCode
	})
	if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "4/0wrong"); err != nil {
		t.Fatal(err)
	}
	pty.setOutput(agyLoginCommandScreen + "4/0wrong\nError: token exchange failed: oauth2: \"invalid_grant\" \"Bad Request\"\n")
	pty.mu.Lock()
	pty.alive = false
	pty.mu.Unlock()
	var current LoginSnapshot
	waitFor(t, "the login to end", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "failed" {
		t.Fatalf("status = %q, want failed after the rejected code", current.Status)
	}
}

// An account's login runs `agy login` in the account's folder: Agy takes its
// folder flag only before the subcommand.
func testAgyLoginCommandRunsInTheAccountFolder(t *testing.T) {

	pty := &guidedTerminalFake{output: agyLoginCommandScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)
	agyHelpAnswers(svc, "agy-login-help")

	started, err := svc.StartLoginWithOptions(t.Context(), "agy", "browser", "", LoginOptions{
		AccountEnv:      map[string]string{"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "true"},
		AccountArgs:     []string{"--gemini_dir=/accounts/work"},
		AccountSignedIn: func(context.Context) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"/test/bin/agy", "--gemini_dir=/accounts/work", "login", "--no-browser"}; !reflect.DeepEqual(pty.input.Argv, want) {
		t.Fatalf("argv = %v, want %v", pty.input.Argv, want)
	}
	if !started.PanelOpensLink {
		t.Fatalf("started = %+v, want a login the panel opens", started)
	}
}

// An Agy whose help has no `login --no-browser` keeps the menu steps, and
// opens the browser itself.
func testAgyWithoutLoginCommandKeepsTheMenu(t *testing.T) {

	pty := &guidedTerminalFake{output: agySSOMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)
	agyHelpAnswers(svc, "agy-old-help")

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(pty.input.Argv, []string{"/test/bin/agy"}) || started.PanelOpensLink {
		t.Fatalf("argv = %v, started = %+v, want bare agy that opens its own browser", pty.input.Argv, started)
	}
	waitFor(t, "Continue with Google to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select"}) {
		t.Fatalf("keys = %v, want [select]", got)
	}
}

func testAgyGoogleLoginDrivesMenuShowsLinkAndFinishesWhileAgyRuns(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	prober := &switchableProberFake{state: domain.AgentAuthenticationUnknown}
	svc := NewWithAgentResolver(foundExecutable("agy"), prober, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	if started.Method != "browser" || started.NativePrompt != "" {
		t.Fatalf("started = %+v, want a guided browser login without native prompts", started)
	}
	if !pty.input.HideFromList || !reflect.DeepEqual(pty.input.Argv, []string{"/test/bin/agy"}) {
		t.Fatalf("terminal input = %+v, want hidden bare agy", pty.input)
	}

	waitFor(t, "Enter on Agy's login menu", 5*time.Second, func() bool { return len(pty.pressed()) > 0 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select"}) {
		t.Fatalf("keys = %v, want [select] for the highlighted Google OAuth entry", got)
	}

	pty.setOutput(agyMenuScreen + "Your browser should open automatically. If not:\n" + strings.Join(agyWrappedLink, "\n") + "\n(1–20 of 29 lines)\n")
	var current LoginSnapshot
	waitFor(t, "the printed sign-in link", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.LoginURL != ""
	})
	if current.LoginURL != agyLink || current.Status != "running" {
		t.Fatalf("snapshot = %+v, want running with the stitched link", current)
	}

	// Agy stays open in its chat view after signing in: the probe finishes it.
	prober.set(domain.AgentAuthenticationAuthorized)
	pty.setOutput(agySignedInChat)
	waitFor(t, "the sign-in to finish", 10*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "succeeded" {
		t.Fatalf("status = %q, want succeeded", current.Status)
	}
	waitFor(t, "the hidden terminal to close", 5*time.Second, pty.isClosed)
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select"}) {
		t.Fatalf("keys after sign-in = %v, want no further input", got)
	}
}

func testAgyCloudProjectLoginWalksBothMenus(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "cloud_project", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the project entry to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 2 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"next", "select"}) {
		t.Fatalf("keys = %v, want [next select]", got)
	}

	pty.setOutput(agyMenuScreen + "Google Cloud sign-in method:\n> 1. Continue with Google Cloud\n  2. Use advanced SSO config\n· esc Back\n")
	waitFor(t, "the Google Cloud entry to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 3 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"next", "select", "select"}) {
		t.Fatalf("keys = %v, want [next select select]", got)
	}
	if _, err := svc.CancelLogin(t.Context(), "agy", started.ID); err != nil {
		t.Fatal(err)
	}
}

func testGuidedLoginFinishesOnlyAfterItsStepsAreSent(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	prober := &switchableProberFake{state: domain.AgentAuthenticationUnknown}
	svc := NewWithAgentResolver(foundExecutable("agy"), prober, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "cloud_project", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the project entry to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 2 })
	// A Google sign-in now passes the probe while the Cloud menu is pending.
	prober.set(domain.AgentAuthenticationAuthorized)
	// The Cloud menu never appears: past several probe rounds the login must
	// still be waiting on its last step instead of reporting success.
	time.Sleep(3 * time.Second)
	current, err := svc.Login(t.Context(), "agy", started.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Status != "running" || pty.isClosed() {
		t.Fatalf("status = %q closed = %v with a menu step unsent, want still running", current.Status, pty.isClosed())
	}

	pty.setOutput(agyMenuScreen + "Google Cloud sign-in method:\n> 1. Continue with Google Cloud\n  2. Use advanced SSO config\n")
	waitFor(t, "the Cloud entry to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 3 })
	pty.setOutput(agySignedInChat)
	waitFor(t, "the sign-in to finish", 10*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "succeeded" {
		t.Fatalf("status = %q, want succeeded", current.Status)
	}
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"next", "select", "select"}) {
		t.Fatalf("keys = %v, want every reviewed step sent before finishing", got)
	}
}

func testGuidedLoginThatExitsWithStepsUnsentFails(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	prober := &switchableProberFake{state: domain.AgentAuthenticationUnknown}
	svc := NewWithAgentResolver(foundExecutable("agy"), prober, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "cloud_project", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the project entry to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 2 })
	// A Google sign-in now passes the probe.
	prober.set(domain.AgentAuthenticationAuthorized)
	// Agy exits before its Cloud menu appears.
	pty.mu.Lock()
	pty.alive = false
	pty.mu.Unlock()
	var current LoginSnapshot
	waitFor(t, "the login to end", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "failed" {
		t.Fatalf("status = %q, want failed with a reviewed step unsent", current.Status)
	}
}

const agyTrustScreen = "Accessing workspace:\n/tmp/x\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit\n"

const agyChatScreen = "Antigravity CLI 1.5.18\n> \n? for shortcuts                auto · Gemini · high\n"

func testGuidedLoginReplacesAnExistingSignIn(t *testing.T) {

	// Signed in, Agy skips its menu and asks about the fresh folder.
	pty := &guidedTerminalFake{output: agyTrustScreen}
	prober := &switchableProberFake{state: domain.AgentAuthenticationAuthorized}
	svc := NewWithAgentResolver(foundExecutable("agy"), prober, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the folder to be trusted", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	pty.setOutput(agyChatScreen)
	waitFor(t, "the sign-out", 5*time.Second, func() bool { return len(pty.pressed()) >= 3 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select", "type:/logout", "select"}) {
		t.Fatalf("keys = %v, want [select type:/logout select]", got)
	}
	// Until the sign-out lands, Agy is not restarted and the old sign-in
	// does not finish the login.
	time.Sleep(2500 * time.Millisecond)
	current, err := svc.Login(t.Context(), "agy", started.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Status != "running" || pty.openCount() != 1 {
		t.Fatalf("status = %q opens = %d while signing out, want running in the first agy", current.Status, pty.openCount())
	}

	// Signed out, Agy returns to its chat; a fresh agy shows the menu.
	pty.setOutput(agyChatScreen)
	prober.set(domain.AgentAuthenticationUnknown)
	waitFor(t, "a fresh agy", 5*time.Second, func() bool { return pty.openCount() == 2 })
	pty.setOutput(agyMenuScreen)
	waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 4 })
	prober.set(domain.AgentAuthenticationAuthorized)
	pty.setOutput(agySignedInChat)
	waitFor(t, "the sign-in to finish", 10*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "succeeded" {
		t.Fatalf("status = %q, want succeeded", current.Status)
	}
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select", "type:/logout", "select", "select"}) {
		t.Fatalf("keys = %v, want trust, /logout, then Google OAuth", got)
	}
}

func testGuidedLoginFailsWhenAgyRestartsStillSignedIn(t *testing.T) {

	pty := &guidedTerminalFake{output: agyTrustScreen}
	prober := &switchableProberFake{state: domain.AgentAuthenticationAuthorized}
	svc := NewWithAgentResolver(foundExecutable("agy"), prober, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the folder to be trusted", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	pty.setOutput(agyChatScreen)
	waitFor(t, "the sign-out", 5*time.Second, func() bool { return len(pty.pressed()) >= 3 })
	// The probe stops finding the sign-in (it failed, say), so Agy is
	// restarted, but the fresh agy opens signed in and never shows its menu.
	prober.set(domain.AgentAuthenticationUnknown)
	waitFor(t, "a fresh agy", 5*time.Second, func() bool { return pty.openCount() == 2 })
	pty.setOutput(agyTrustScreen)
	var current LoginSnapshot
	waitFor(t, "the login to end", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "failed" {
		t.Fatalf("status = %q, want failed when agy restarts still signed in", current.Status)
	}
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select", "type:/logout", "select"}) {
		t.Fatalf("keys = %v, want no method step sent into a signed-in agy", got)
	}
}

func testGuidedLoginSkipsTrustWhenAgyOpensItsChat(t *testing.T) {

	pty := &guidedTerminalFake{output: agyChatScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "cloud_project", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the sign-out", 5*time.Second, func() bool { return len(pty.pressed()) >= 2 })
	waitFor(t, "a fresh agy", 5*time.Second, func() bool { return pty.openCount() == 2 })
	pty.setOutput(agyMenuScreen)
	waitFor(t, "the project entry", 5*time.Second, func() bool { return len(pty.pressed()) >= 4 })
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"type:/logout", "select", "next", "select"}) {
		t.Fatalf("keys = %v, want /logout then the project entry", got)
	}
	if _, err := svc.CancelLogin(t.Context(), "agy", started.ID); err != nil {
		t.Fatal(err)
	}
}

func testGuidedLoginDoesNotSignOutAfterAFreshSignIn(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	// After signing in Agy asks about the folder and opens its chat: that is
	// the new sign-in, not one to replace.
	pty.setOutput(agyTrustScreen)
	time.Sleep(1500 * time.Millisecond)
	pty.setOutput(agyChatScreen)
	time.Sleep(1500 * time.Millisecond)
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select"}) {
		t.Fatalf("keys = %v, want no sign-out after the new sign-in", got)
	}
	if _, err := svc.CancelLogin(t.Context(), "agy", started.ID); err != nil {
		t.Fatal(err)
	}
}

// agySignedInChat is the chat view Agy returns to once a sign-in lands.
const agySignedInChat = "Signed in with Google\n> \n? for shortcuts\n"

const agyCodePrompt = "Your browser should open automatically. If not:\nhttps://accounts.google.com/o/oauth2/auth?client_id=x\n" +
	"If you aren't automatically redirected, paste the authorization code below:\nauthorization code...\n"

func testAgyLoginTakesTheAuthorizationCodeFromThePanel(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	prober := &switchableProberFake{state: domain.AgentAuthenticationUnknown}
	svc := NewWithAgentResolver(foundExecutable("agy"), prober, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	pty.setOutput(agyCodePrompt)
	var current LoginSnapshot
	waitFor(t, "the code box", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.AcceptsCode
	})
	if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, " 4/0AbC_def-123 "); err != nil {
		t.Fatal(err)
	}
	if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select", "code:4/0AbC_def-123", "select"}) {
		t.Fatalf("keys = %v, want the code typed then Enter", got)
	}
	if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "4/0AbC_def-123"); err == nil {
		t.Fatal("accepted a second code")
	}
	prober.set(domain.AgentAuthenticationAuthorized)
	pty.setOutput(agySignedInChat)
	waitFor(t, "the sign-in to finish", 10*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "succeeded" || current.LoginURL != "" {
		t.Fatalf("snapshot = %+v, want succeeded without the link", current)
	}
}

func testAgyLoginFailsWhenAgyRejectsTheCode(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	pty.setOutput(agyCodePrompt)
	waitFor(t, "the code box", 5*time.Second, func() bool {
		current, err := svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.AcceptsCode
	})
	if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "4/0wrongcode"); err != nil {
		t.Fatal(err)
	}
	pty.setOutput("Got an error: token exchange failed: oauth2: \"invalid_grant\" \"Bad Request\"\nPress any key to go back.\n")
	var current LoginSnapshot
	waitFor(t, "the login to end", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "failed" {
		t.Fatalf("status = %q, want failed after a rejected code", current.Status)
	}
}

// Agy asks for a billing model after a Google Cloud sign-in; the hidden
// terminal cannot answer it, so the login fails instead of waiting it out.
func testAgyLoginFailsAtTheBillingModelMenu(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	pty.setOutput(agyCodePrompt)
	waitFor(t, "the code box", 5*time.Second, func() bool {
		current, err := svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.AcceptsCode
	})
	if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "4/0AbC_def-123"); err != nil {
		t.Fatal(err)
	}
	pty.setOutput("Select billing model:\n> 1. Gemini subscription\n  2. Pay As You Go\n")
	var current LoginSnapshot
	waitFor(t, "the login to end", 5*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "failed" {
		t.Fatalf("status = %q, want failed at the billing model menu", current.Status)
	}
}

func testAgyLoginIgnoresARejectionPrintedBeforeTheCode(t *testing.T) {

	pty := &guidedTerminalFake{output: agyMenuScreen}
	prober := &switchableProberFake{state: domain.AgentAuthenticationUnknown}
	svc := NewWithAgentResolver(foundExecutable("agy"), prober, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	pty.setOutput("Got an error: token exchange failed\n" + agyCodePrompt)
	waitFor(t, "the code box", 5*time.Second, func() bool {
		current, err := svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.AcceptsCode
	})
	if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "4/0AbC_def-123"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	current, err := svc.Login(t.Context(), "agy", started.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Status != "running" {
		t.Fatalf("status = %q, want running: the rejection was printed before the code", current.Status)
	}
	prober.set(domain.AgentAuthenticationAuthorized)
	pty.setOutput(agySignedInChat)
	waitFor(t, "the sign-in to finish", 10*time.Second, func() bool {
		current, err = svc.Login(t.Context(), "agy", started.ID)
		return err == nil && current.Status != "running"
	})
	if current.Status != "succeeded" {
		t.Fatalf("status = %q, want succeeded", current.Status)
	}
}

func (f *guidedTerminalFake) SendAuthTerminalCode(_ context.Context, _ string, code string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keys = append(f.keys, "code:"+code)
	return nil
}

// staleProberFake reports the last sign-in it saw as a stale observation,
// as the readiness coordinator does when a check is inconclusive.
type staleProberFake struct{ switchableProberFake }

func (f *staleProberFake) ProbeLoginAuthentication(context.Context, string) (domain.AgentAuthenticationObservation, error) {
	return domain.AgentAuthenticationObservation{State: domain.AgentAuthenticationAuthorized, Freshness: domain.AgentReadinessStale}, nil
}

func testGuidedLoginIgnoresAStaleSignIn(t *testing.T) {

	// After /logout Agy's probe is inconclusive, and readiness keeps the old
	// "authorized" state marked stale: that must not finish the login.
	pty := &guidedTerminalFake{output: agyMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &staleProberFake{}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
	time.Sleep(3 * time.Second)
	current, err := svc.Login(t.Context(), "agy", started.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Status != "running" {
		t.Fatalf("status = %q from a stale sign-in, want running", current.Status)
	}
	if _, err := svc.CancelLogin(t.Context(), "agy", started.ID); err != nil {
		t.Fatal(err)
	}
}

// fastGuidedDelays shortens the waits around typed commands and restarts.
// Tests using it must not run in parallel.
func fastGuidedDelays(t *testing.T) {
	t.Helper()
	command, restart := commandSettleDelay, restartCheckDelay
	commandSettleDelay, restartCheckDelay = 10*time.Millisecond, 50*time.Millisecond
	t.Cleanup(func() { commandSettleDelay, restartCheckDelay = command, restart })
}

func (f *guidedTerminalFake) SendAuthTerminalCommand(_ context.Context, _ string, command string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keys = append(f.keys, "type:"+command)
	return nil
}

func testGuidedLoginWaitsForItsMenu(t *testing.T) {

	pty := &guidedTerminalFake{output: "⣷  Signing in...\n"}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationUnknown}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	if got := pty.pressed(); len(got) != 0 {
		t.Fatalf("keys = %v before the menu appeared", got)
	}
	if _, err := svc.CancelLogin(t.Context(), "agy", started.ID); err != nil {
		t.Fatal(err)
	}
}

func testGuidedLoginRefusesCredentials(t *testing.T) {

	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{}, &guidedTerminalFake{}, "")
	t.Cleanup(svc.Close)
	if _, err := svc.StartLogin(t.Context(), "agy", "browser", "secret"); err == nil {
		t.Fatal("guided login accepted a credential")
	}
}

func TestAgyWithoutSignInProbeKeepsPlainNativeSignIn(t *testing.T) {
	synctest.Test(t, testAgyWithoutSignInProbeKeepsPlainNativeSignIn)
}

func testAgyWithoutSignInProbeKeepsPlainNativeSignIn(t *testing.T) {
	onPlatform(t, "linux")

	methods := loginMethods("agy")
	if len(methods) != 1 || methods[0].ID != "native" {
		t.Fatalf("agy methods on linux = %+v, want only native sign-in", methods)
	}
	pty := &guidedTerminalFake{output: agyMenuScreen}
	// Without a sign-in probe Agy reports an installed binary as authorized, so
	// a login that finished while Agy runs would succeed before any sign-in.
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationAuthorized}, pty, "")
	t.Cleanup(svc.Close)
	if _, err := svc.StartLogin(t.Context(), "agy", "browser", ""); err == nil {
		t.Fatal("started a guided row on linux")
	}
	started, err := svc.StartLogin(t.Context(), "agy", "native", "")
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2500 * time.Millisecond)
	current, err := svc.Login(t.Context(), "agy", started.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Status != "running" || len(pty.pressed()) != 0 {
		t.Fatalf("snapshot = %+v keys = %v, want native sign-in still running untouched", current, pty.pressed())
	}
	if _, err := svc.CancelLogin(t.Context(), "agy", started.ID); err != nil {
		t.Fatal(err)
	}
}

func TestGuidedLoginIgnoresAStoredSignInAgyNoLongerAccepts(t *testing.T) {
	for _, goos := range []string{"darwin", "windows"} {
		t.Run(goos, func(t *testing.T) {
			onPlatform(t, goos)

			// Agy's keyring entry is still stored, so the probe passes from
			// the start, yet Agy shows its login menu (a revoked token, say).
			pty := &guidedTerminalFake{output: agyMenuScreen}
			svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationAuthorized}, pty, "")
			t.Cleanup(svc.Close)

			started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
			if err != nil {
				t.Fatal(err)
			}
			waitFor(t, "Google OAuth to be chosen", 5*time.Second, func() bool { return len(pty.pressed()) >= 1 })
			pty.setOutput(agyMenuScreen + "Your browser should open automatically. If not:\n" + strings.Join(agyWrappedLink, "\n") + "\n")
			time.Sleep(3 * time.Second)
			current, err := svc.Login(t.Context(), "agy", started.ID)
			if err != nil {
				t.Fatal(err)
			}
			if current.Status != "running" || pty.isClosed() {
				t.Fatalf("status = %q closed = %v before Agy signed in, want still running", current.Status, pty.isClosed())
			}

			pty.setOutput(agySignedInChat)
			waitFor(t, "the sign-in to finish", 10*time.Second, func() bool {
				current, err = svc.Login(t.Context(), "agy", started.ID)
				return err == nil && current.Status != "running"
			})
			if current.Status != "succeeded" {
				t.Fatalf("status = %q, want succeeded once Agy shows its chat", current.Status)
			}
			if got := pty.pressed(); !reflect.DeepEqual(got, []string{"select"}) {
				t.Fatalf("keys = %v, want only the Google entry chosen", got)
			}
		})
	}
}

func testAgyNativeSignInIsNotEndedByAnExistingSignIn(t *testing.T) {

	// Agy is already signed in. "Other native sign-in" must stay open for the
	// user to use Agy's own menu (to switch accounts, say), not finish once
	// the probe passes.
	pty := &guidedTerminalFake{output: agyMenuScreen}
	svc := NewWithAgentResolver(foundExecutable("agy"), &switchableProberFake{state: domain.AgentAuthenticationAuthorized}, pty, "")
	t.Cleanup(svc.Close)

	started, err := svc.StartLogin(t.Context(), "agy", "native", "")
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(3 * time.Second)
	current, err := svc.Login(t.Context(), "agy", started.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Status != "running" || pty.isClosed() {
		t.Fatalf("status = %q closed = %v, want native sign-in still open", current.Status, pty.isClosed())
	}
	if _, err := svc.CancelLogin(t.Context(), "agy", started.ID); err != nil {
		t.Fatal(err)
	}
}

func TestPrintedLoginURL(t *testing.T) {
	t.Parallel()

	wrapped := strings.Join(agyWrappedLink, "\n")
	// A longer state wrapped mid-value: its last full-width line ends inside
	// state, and the tail holds the rest of it before trailing text.
	width := len(agyWrappedLink[0])
	stateFill := strings.Repeat("A", width-len(agyWrappedLink[3]))
	splitState := strings.Join(agyWrappedLink[:3], "\n") + "\n" + agyWrappedLink[3] + stateFill + "\nB9z  Copy\n"
	// `agy login --no-browser` indents its link by two columns and the
	// terminal wraps it at 80: the first row holds 78 link characters, the
	// rows it continues on hold 80.
	indented := "  " + agyLink[:78] + "\n" + agyLink[78:158] + "\n" + agyLink[158:238] + "\n" + agyLink[238:] + "\n"
	tests := []struct {
		name, output, want string
	}{
		{"stitches an indented link the terminal wrapped", "Open this URL in a browser to sign in with Google:\n\n" + indented + "\nPaste the authorization code (or full callback URL) and press Enter:\n", agyLink},
		{"hides an indented link whose last row was missed", "  " + agyLink[:78] + "\n" + agyLink[78:158] + "\n\nPaste\n", ""},
		// AO's hidden terminal is 220 columns wide: the same link wraps once,
		// a full-width first row then a shorter last one.
		{"stitches a link the terminal wrapped once", "Open this URL in a browser to sign in with Google:\n\n  " + agyLink[:218] + "\n" + agyLink[218:] + "\n\nPaste the authorization code (or full callback URL) and press Enter:\n", agyLink},
		// A TUI border of multibyte characters is as wide as the link's row
		// in columns, though three times as long in bytes.
		{"measures a multibyte border in columns", strings.Repeat("─", 220) + "\n  " + agyLink[:218] + "\n" + agyLink[218:] + "\n" + strings.Repeat("─", 220) + "\n", agyLink},
		{"leaves a complete widest link's next word alone", agyShortLink + "\nCopy\nshort\n", agyShortLink},
		{"keeps the rest of a state wrapped onto a tail line with trailing text", splitState, agyLink + stateFill + "B9z"},
		{"stitches a wrapped link", "If not:\n" + wrapped + "\n(1–20 of 29 lines)\n", agyLink},
		{"stops at a short last line", wrapped + "\nCopy\n", agyLink},
		{"keeps a complete link", agyShortLink + "\nCopy\n", agyShortLink},
		{"hides a link cut short after two full lines", agyWrappedLink[0] + "\n" + agyWrappedLink[1] + "\n(1–20 of 29 lines)\n", ""},
		{"keeps a tail line's link end before trailing text", agyWrappedLink[0] + "\n" + agyWrappedLink[1] + "\n" + agyWrappedLink[2] + "\n" + agyWrappedLink[3] + "  Copy\n", agyLink},
		{"keeps a tail line's link end before a box border", agyWrappedLink[0] + "\n" + agyWrappedLink[1] + "\n" + agyWrappedLink[2] + "\n" + agyWrappedLink[3] + " │\n", agyLink},
		{"leaves an unwrapped link's next line alone", agyShortLink + "\nCopy this link\n", agyShortLink},
		{"hides a link whose last line was missed", agyWrappedLink[0] + "\n" + agyWrappedLink[1] + "\n" + agyWrappedLink[2] + "\nCopy\n", ""},
		{"hides a link without its state", "https://accounts.google.com/o/oauth2/auth?client_id=x&redirect_uri=y&response_type=code\n", ""},
		{"single line", "Open " + agyShortLink + " in your browser\n", agyShortLink},
		{"rejects other hosts", "https://evil.example.com/o/oauth2/auth?x=1\n", ""},
		{"rejects other paths", "https://accounts.google.com/signin/v2?x=1\n", ""},
		{"no link", "Signing in...\n", ""},
	}
	for _, tt := range tests {
		if got := printedLoginURL("agy", tt.output); got != tt.want {
			t.Errorf("%s: printedLoginURL = %q, want %q", tt.name, got, tt.want)
		}
	}
	if got := printedLoginURL("goose", "https://accounts.google.com/o/oauth2/auth?x=1\n"); got != "" {
		t.Errorf("a harness without link rules got %q", got)
	}
}

// TestHasLoginCommandAsksEachAgyBuildOnce: the help check runs once per
// binary file, again once the binary is updated, and a missing binary file is
// not cached.
func TestHasLoginCommandAsksEachAgyBuildOnce(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(binary, []byte("v1"), 0o700); err != nil {
		t.Fatal(err)
	}
	svc := NewWithAgentResolver(executableFinderFunc(func(string) (string, error) { return binary, nil }), nil, nil, "")
	t.Cleanup(svc.Close)
	ran := agyHelpAnswers(svc, "agy-login-help")
	plan := planByAgentID["agy"]

	for range 3 {
		if !svc.hasLoginCommand(t.Context(), plan) {
			t.Fatal("agy login --no-browser not found in 1.5.30's help")
		}
	}
	if got := len(ran()); got != 1 {
		t.Fatalf("help ran %d times for one build, want 1", got)
	}

	if err := os.WriteFile(binary, []byte("v2, a longer build"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !svc.hasLoginCommand(t.Context(), plan) || len(ran()) != 2 {
		t.Fatalf("help ran %d times after an update, want 2", len(ran()))
	}

	// A help process that never starts is asked again, not cached.
	calls := 0
	svc.commandContext = func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
		calls++
		return process.CommandContext(ctx, filepath.Join(t.TempDir(), "missing"))
	}
	if err := os.WriteFile(binary, []byte("v3, a build whose help cannot start"), 0o700); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if svc.hasLoginCommand(t.Context(), plan) {
			t.Fatal("a help that cannot start found the login command")
		}
	}
	if calls != 2 {
		t.Fatalf("help that cannot start ran %d times, want 2 uncached failures", calls)
	}
	ran = agyHelpAnswers(svc, "agy-login-help")

	if err := os.Remove(binary); err != nil {
		t.Fatal(err)
	}
	svc.hasLoginCommand(t.Context(), plan)
	svc.hasLoginCommand(t.Context(), plan)
	if got := len(ran()); got != 2 {
		t.Fatalf("help ran %d times for a binary that cannot be read, want 2", got)
	}
}

func TestGuidedLoginFailedKeyStopsAndAllowsRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		onPlatform(t, "darwin")
		pty := &guidedTerminalFake{output: agyCloudFirstMenuScreen, keyErr: os.ErrClosed}
		svc := New(foundExecutable("agy"), pty)
		defer svc.Close()
		svc.commandContext = nil
		started, err := svc.StartLogin(t.Context(), "agy", "browser", "")
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Second)
		result, err := svc.Login(t.Context(), "agy", started.ID)
		if err != nil || result.Status != "failed" || !pty.isClosed() || !reflect.DeepEqual(pty.pressed(), []string{"next"}) {
			t.Fatalf("failed menu input: result=%+v err=%v keys=%v", result, err, pty.pressed())
		}
		if _, err := svc.StartLogin(t.Context(), "agy", "browser", ""); err != nil {
			t.Fatal(err)
		}
	})
}

func TestGuidedLoginTimeoutClearsCodePrompt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		onPlatform(t, "darwin")
		pty := &guidedTerminalFake{output: agyLoginCommandScreen}
		svc := New(foundExecutable("agy"), pty)
		defer svc.Close()
		svc.loginTimeout = 2 * time.Second
		started, err := svc.startHiddenLogin(t.Context(), "agy", "browser", nil, LoginOptions{}, "login", "--no-browser")
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Second)
		prompt, err := svc.Login(t.Context(), "agy", started.ID)
		if err != nil || !prompt.AcceptsCode || prompt.LoginURL != agyShortLink {
			t.Fatalf("prompt=%+v err=%v", prompt, err)
		}
		time.Sleep(2 * time.Second)
		result, err := svc.Login(t.Context(), "agy", started.ID)
		if err != nil || result.Status != "timed_out" || result.LoginURL != "" || result.AcceptsCode || result.PanelOpensLink || !pty.isClosed() {
			t.Fatalf("expired prompt=%+v err=%v", result, err)
		}
	})
}

func TestGuidedLoginCancelledBeforeEnter(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		onPlatform(t, "darwin")
		pty := &guidedTerminalFake{output: agyLoginCommandScreen}
		svc := New(foundExecutable("agy"), pty)
		defer svc.Close()
		started, err := svc.startHiddenLogin(t.Context(), "agy", "browser", nil, LoginOptions{}, "login", "--no-browser")
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Second)
		submitted := make(chan error, 1)
		go func() {
			_, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "fake-code")
			submitted <- err
		}()
		synctest.Wait()
		if _, err := svc.CancelLogin(t.Context(), "agy", started.ID); err != nil {
			t.Fatal(err)
		}
		native, err := svc.StartLogin(t.Context(), "agy", "native", "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.CancelLogin(t.Context(), "agy", native.ID); err != nil {
			t.Fatal(err)
		}
		retry, err := svc.startHiddenLogin(t.Context(), "agy", "browser", nil, LoginOptions{}, "login", "--no-browser")
		if err != nil {
			t.Fatal(err)
		}
		pty.setOutput(agyLoginCommandScreen)
		time.Sleep(time.Second)
		if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "old-code"); err == nil {
			t.Fatal("the old login accepted a code")
		}
		if _, err := svc.CancelLogin(t.Context(), "agy", native.ID); err == nil {
			t.Fatal("the old login was still current")
		}
		if current, err := svc.Login(t.Context(), "agy", retry.ID); err != nil || current.Status != "running" || !current.AcceptsCode {
			t.Fatalf("retry=%+v err=%v", current, err)
		}
		if err := <-submitted; err == nil || !reflect.DeepEqual(pty.pressed(), []string{"code:fake-code"}) {
			t.Fatalf("cancelled submission: err=%v keys=%v", err, pty.pressed())
		}
	})
}

type slowClosingLoginTerminal struct{ guidedTerminalFake }

func (f *slowClosingLoginTerminal) CloseShellTerminal(ctx context.Context, id string) error {
	time.Sleep(time.Second)
	return f.guidedTerminalFake.CloseShellTerminal(ctx, id)
}

func TestGuidedLoginTimeoutDuringCodeEntry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		onPlatform(t, "darwin")
		pty := &slowClosingLoginTerminal{}
		pty.setOutput(agyLoginCommandScreen)
		svc := New(foundExecutable("agy"), pty)
		defer svc.Close()
		svc.loginTimeout = 1500 * time.Millisecond
		started, err := svc.startHiddenLogin(t.Context(), "agy", "browser", nil, LoginOptions{}, "login", "--no-browser")
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(750 * time.Millisecond)
		if _, err := svc.SubmitLoginCode(t.Context(), "agy", started.ID, "fake-code"); err == nil {
			t.Fatal("sent code after expiry")
		}
		<-svc.operations[started.ID].done
		result, err := svc.Login(t.Context(), "agy", started.ID)
		if err != nil || result.Status != "timed_out" || !reflect.DeepEqual(pty.pressed(), []string{"code:fake-code"}) {
			t.Fatalf("expired submission: result=%+v err=%v keys=%v", result, err, pty.pressed())
		}
	})
}

func TestGuidedLoginExitAfterLastStepNeedsNewSignIn(t *testing.T) {
	for _, tc := range []struct{ output, want string }{{agyMenuScreen, "failed"}, {agySignedInChat, "succeeded"}} {
		synctest.Test(t, func(t *testing.T) {
			onPlatform(t, "darwin")
			pty := &guidedTerminalFake{output: agyMenuScreen}
			probe := &switchableProberFake{state: domain.AgentAuthenticationAuthorized}
			svc := NewWithAgentResolver(nil, probe, pty, "")
			defer svc.Close()
			svc.commandContext = nil
			start, err := svc.StartLogin(t.Context(), "agy", "browser", "")
			if err != nil {
				t.Fatal(err)
			}
			time.Sleep(1250 * time.Millisecond)
			if keys := pty.pressed(); len(keys) != 1 || keys[0] != "select" {
				t.Fatalf("menu keys=%v", keys)
			}
			pty.mu.Lock()
			pty.output, pty.alive = tc.output, false
			pty.mu.Unlock()
			<-svc.operations[start.ID].done
			if result, err := svc.Login(t.Context(), "agy", start.ID); err != nil || result.Status != tc.want {
				t.Fatalf("exit status=%q err=%v want %q", result.Status, err, tc.want)
			}
		})
	}
}

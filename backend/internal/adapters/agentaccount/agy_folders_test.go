package agentaccount

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TestAgyPrepareSharesHistoryNotLogin pins what lets a conversation
// resume under another agy account without one account's sign-in reaching
// another: conversations, settings and MCP config are links, while the sign-in,
// the Google account list, caches and SQLite indexes stay in the account.
func TestAgyPrepareSharesHistoryNotLogin(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	cli := filepath.Join(device, "antigravity-cli")
	write(t, filepath.Join(cli, "antigravity-oauth-token"), `{"token":{"refresh_token":"device"}}`)
	write(t, filepath.Join(cli, "conversations", "c1.db"), "db")
	write(t, filepath.Join(cli, "settings.json"), `{"theme":"dark"}`)
	write(t, filepath.Join(cli, "conversation_summaries.db"), "")
	write(t, filepath.Join(cli, "jetski_state.pbtxt"), "")
	write(t, filepath.Join(cli, "log", "cli.log"), "")
	write(t, filepath.Join(cli, "cache", "onboarding.json"), `{"onboardingComplete":true}`)
	write(t, filepath.Join(device, "config", "mcp.json"), "{}")
	write(t, filepath.Join(device, "projects.json"), "{}")
	write(t, filepath.Join(device, "projects.json.1234.tmp"), "{}")
	write(t, filepath.Join(device, "google_accounts.json"), `{"active":"me@example.com"}`)
	write(t, filepath.Join(device, "antigravity-unified-session"), "")
	write(t, filepath.Join(device, "mcp-oauth-tokens.json"), "{}")

	a := &Agy{DeviceHome: device}
	for range 2 {
		if err := a.Prepare(home); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"conversations", "settings.json", "brain", "annotations", "knowledge", "skills"} {
		linksTo(t, filepath.Join(home, "antigravity-cli", name), filepath.Join(cli, name))
		absentLink(t, filepath.Join(home, "antigravity-acp", name), filepath.Join(device, "antigravity-acp", name), name != "settings.json")
	}
	for _, name := range []string{"config", "projects.json"} {
		linksTo(t, filepath.Join(home, name), filepath.Join(device, name))
	}
	for _, name := range []string{"antigravity-oauth-token", "conversation_summaries.db", "jetski_state.pbtxt", "log"} {
		absent(t, filepath.Join(home, "antigravity-cli", name))
	}
	for _, name := range []string{"google_accounts.json", "antigravity-unified-session", "mcp-oauth-tokens.json", "projects.json.1234.tmp"} {
		absent(t, filepath.Join(home, name))
	}
	for _, dir := range []string{"antigravity-cli", "antigravity-acp"} {
		if info, err := os.Lstat(filepath.Join(home, dir)); err != nil || !info.IsDir() {
			t.Fatalf("%s is not a real folder of the account: %v", dir, err)
		}
	}
	// The first-run screens done on the computer are done on the account.
	if data, err := os.ReadFile(filepath.Join(home, "antigravity-cli", "cache", "onboarding.json")); err != nil || !strings.Contains(string(data), "true") {
		t.Fatalf("onboarding not carried: %q %v", data, err)
	}

	// Any leftover symlink at the unified-session marker (including one
	// pointing to an earlier GEMINI_HOME) is removed without touching its
	// target, while a real account-owned marker is kept.
	markerLink := filepath.Join(home, "antigravity-unified-session")
	if err := os.Symlink(filepath.Join(device, "antigravity-unified-session"), markerLink); err != nil {
		t.Fatal(err)
	}
	if err := a.Prepare(home); err != nil {
		t.Fatal(err)
	}
	absent(t, markerLink)
	if _, err := os.Stat(filepath.Join(device, "antigravity-unified-session")); err != nil {
		t.Fatalf("Prepare removed device marker: %v", err)
	}
	oldMarker := filepath.Join(t.TempDir(), "antigravity-unified-session")
	write(t, oldMarker, "old")
	if err := os.Symlink(oldMarker, markerLink); err != nil {
		t.Fatal(err)
	}
	if err := a.Prepare(home); err != nil {
		t.Fatal(err)
	}
	absent(t, markerLink)
	if _, err := os.Stat(oldMarker); err != nil {
		t.Fatalf("Prepare removed old device marker target: %v", err)
	}
	write(t, markerLink, "acct")
	if err := a.Prepare(home); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(markerLink); err != nil || string(data) != "acct" {
		t.Fatalf("account-owned marker = %q, %v; want preserved", data, err)
	}
}

// absentLink checks that a known shared name links into device, and that an
// entry the computer does not have is not shared.
func absentLink(t *testing.T, link, target string, known bool) {
	t.Helper()
	if known {
		linksTo(t, link, target)
		return
	}
	absent(t, link)
}

// TestAgyPrepareLetsACPFindTheSignIn: a sign-in agy made in its
// terminal is found by the account's ACP server too.
func TestAgyPrepareLetsACPFindTheSignIn(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	token := filepath.Join(home, "antigravity-cli", "antigravity-oauth-token")
	write(t, token, `{"token":{"refresh_token":"r"}}`)
	if err := (&Agy{DeviceHome: device}).Prepare(home); err != nil {
		t.Fatal(err)
	}
	linksTo(t, filepath.Join(home, "antigravity-acp", "antigravity-oauth-token"), token)
	absent(t, filepath.Join(device, "antigravity-cli", "antigravity-oauth-token"))
}

func TestAgyPrepareNeedsTheComputersFolder(t *testing.T) {
	err := (&Agy{}).Prepare(filepath.Join(t.TempDir(), "acct"))
	if !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("Prepare without a device folder = %v, want ErrAgentAccountUnshared", err)
	}
}

// TestAgyPrepareRefusesAFolderItCannotSetUp: a folder Prepare could
// not finish would keep history of its own, so any failure is unshared and no
// launch runs there.
func TestAgyPrepareRefusesAFolderItCannotSetUp(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	// A file where agy's storage folder belongs: the folder cannot be made.
	write(t, filepath.Join(home, "antigravity-cli"), "")
	err := (&Agy{DeviceHome: device}).Prepare(home)
	if !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("Prepare = %v, want ErrAgentAccountUnshared", err)
	}
}

func jwt(t *testing.T, claims string) string {
	t.Helper()
	return "h." + base64.RawURLEncoding.EncodeToString([]byte(claims)) + ".s"
}

// TestAgyIdentityReadsTheFolderSignIn: a saved account is who its own
// sign-in file names, by the email agy records, or by an older agy's ID token.
// A folder without a sign-in never runs agy, which would wait for a browser
// sign-in; a signed-in folder whose /usage fails stays signed in, with only its
// limits unknown.
func TestAgyIdentityReadsTheFolderSignIn(t *testing.T) {
	runs := 0
	noUsage := errors.New("no agy here")
	a := &Agy{DeviceHome: t.TempDir(), Binary: func(context.Context) (string, error) {
		runs++
		return "", noUsage
	}}
	for _, tc := range []struct {
		name, file, email string
		signedIn          bool
	}{
		{"email", `{"token":{"access_token":"a","refresh_token":"r"},"id_token_email":"me@example.com"}`, "me@example.com", true},
		{"id token", `{"token":{"refresh_token":"r"},"id_token":"` + jwt(t, `{"email":"old@example.com","sub":"1"}`) + `"}`, "old@example.com", true},
		{"no token", `{"token":{},"id_token_email":"me@example.com"}`, "me@example.com", false},
	} {
		home := t.TempDir()
		write(t, filepath.Join(home, "antigravity-cli", "antigravity-oauth-token"), tc.file)
		runs = 0
		probe := a.ReadAccount(context.Background(), home)
		got := probe.Identity
		if probe.IdentityErr != nil || got.SignedIn != tc.signedIn || got.LoggedIn != tc.signedIn || got.Email != tc.email {
			t.Fatalf("%s: identity = %+v, %v", tc.name, got, probe.IdentityErr)
		}
		if want := map[bool]int{true: 1, false: 0}[tc.signedIn]; runs != want {
			t.Fatalf("%s: agy ran %d times, want %d", tc.name, runs, want)
		}
		if tc.signedIn && (!errors.Is(probe.LimitsErr, noUsage) || probe.Limits != nil) {
			t.Fatalf("%s: limits = %+v, %v, want the /usage failure", tc.name, probe.Limits, probe.LimitsErr)
		}
	}

	runs = 0
	got, err := a.Identity(context.Background(), t.TempDir())
	if err != nil || got.SignedIn || got.LoggedIn || runs != 0 {
		t.Fatalf("a folder with no sign-in = %+v, %v after %d agy runs, want signed out without agy", got, err, runs)
	}

	home := t.TempDir()
	write(t, filepath.Join(home, "antigravity-cli", "antigravity-oauth-token"), `not json SECRET`)
	if _, err := a.Identity(context.Background(), home); err == nil || strings.Contains(err.Error(), "SECRET") {
		t.Fatalf("an unreadable sign-in = %v, want an error that does not quote the file", err)
	}
}

// TestAgyFolderUsageRunsInTheFolder: a signed-in folder's limits come from
// /usage run with the folder as --gemini_dir and its file sign-in, and its
// email stays the one its sign-in file names.
func TestAgyFolderUsageRunsInTheFolder(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as the CLI")
	}
	home := t.TempDir()
	write(t, filepath.Join(home, "antigravity-cli", "antigravity-oauth-token"), `{"token":{"refresh_token":"r"},"id_token_email":"b@example.com"}`)
	bin := filepath.Join(t.TempDir(), "agy")
	write(t, bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.22"; exit 0; fi
[ "$1" = "--gemini_dir=`+home+`" ] || { echo "not run in the folder: $1" >&2; exit 9; }
[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "true" ] || { echo "no file sign-in" >&2; exit 9; }
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.75,"reset_time":"2026-12-01T00:00:00Z"}]}]}}}'
`)
	if err := os.Chmod(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
	probe := a.ReadAccount(context.Background(), home)
	if probe.IdentityErr != nil || probe.LimitsErr != nil || !probe.Identity.SignedIn || probe.Identity.Email != "b@example.com" {
		t.Fatalf("probe = %+v", probe)
	}
	if probe.Limits == nil || len(probe.Limits.Windows) != 1 || probe.Limits.Windows[0].UsedPercent != 25 {
		t.Fatalf("limits = %+v, want the folder's 5h window at 25%%", probe.Limits)
	}
}

// TestAgyFolderSignInRejectedByAgy: when agy asks for a sign-in in a folder
// whose file sign-in it was given, the folder is signed out and keeps its
// email, so it is offered for sign-in again. Failures that say nothing about
// the login keep it signed in with only its limits unknown (#10322).
func TestAgyFolderSignInRejectedByAgy(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as the CLI")
	}
	const signInRequired = `echo "Error: authentication required. Run 'agy' to log in." >&2
printf '%s\n' '{"status":"ERROR","error":"authentication failed or timed out"}'
exit 1`
	for _, tc := range []struct {
		name, script string
		signedIn     bool
		limitsErr    string
	}{
		{"agy asks for a sign-in", signInRequired, false, ports.ErrAgentAccountSignedOut.Error()},
		{"renewal cannot reach Google", `if [ "$2" = "--log-file" ] && [ -n "$3" ]; then
  echo 'W1205 13:49:38.100000 84 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host' > "$3"
fi
` + signInRequired, true, "no such host"},
		{"api key usage refusal", `echo "Usage quota is unavailable when using GEMINI_API_KEY." >&2
exit 2`, true, ports.ErrAgentAccountSignedOut.Error()},
		{"usage failure", `echo "Error: quota service unavailable" >&2
exit 1`, true, "quota service unavailable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			write(t, filepath.Join(home, "antigravity-cli", "antigravity-oauth-token"), `{"token":{"refresh_token":"r"},"id_token_email":"b@example.com"}`)
			bin := filepath.Join(t.TempDir(), "agy")
			write(t, bin, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"1.5.24\"; exit 0; fi\n"+tc.script+"\n")
			if err := os.Chmod(bin, 0o700); err != nil {
				t.Fatal(err)
			}
			a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
			probe := a.ReadAccount(context.Background(), home)
			got := probe.Identity
			if probe.IdentityErr != nil || got.SignedIn != tc.signedIn || got.LoggedIn != tc.signedIn || got.Email != "b@example.com" {
				t.Fatalf("identity = %+v, %v, want signed in %v as b@example.com", got, probe.IdentityErr, tc.signedIn)
			}
			if probe.Limits != nil || probe.LimitsErr == nil || !strings.Contains(probe.LimitsErr.Error(), tc.limitsErr) {
				t.Fatalf("limits = %+v, %v, want an error naming %q", probe.Limits, probe.LimitsErr, tc.limitsErr)
			}
			limits, err := a.Limits(context.Background(), home)
			if err == nil || len(limits.Windows) != 0 {
				t.Fatalf("Limits = %+v, %v, want a failure", limits, err)
			}
		})
	}
}

// TestAgyDeviceIdentityIgnoresAFileSignIn: a sign-in file in the
// computer's own folder is not the computer's login, which agy keeps in the
// keyring; only agy answers for it.
func TestAgyDeviceIdentityIgnoresAFileSignIn(t *testing.T) {
	device := t.TempDir()
	write(t, filepath.Join(device, "antigravity-cli", "antigravity-oauth-token"), `{"token":{"refresh_token":"r"},"id_token_email":"stray@example.com"}`)
	asked := errors.New("agy asked")
	a := &Agy{DeviceHome: device, Binary: func(context.Context) (string, error) { return "", asked }}
	if got, err := a.Identity(context.Background(), ""); !errors.Is(err, asked) || got.SignedIn || got.Email != "" {
		t.Fatalf("device identity = %+v, %v, want agy asked and the file ignored", got, err)
	}
}

func TestAgyLogoutRemovesOnlyTheFolderSignIn(t *testing.T) {
	home := t.TempDir()
	for _, dir := range []string{"antigravity-cli", "antigravity-acp"} {
		write(t, filepath.Join(home, dir, "antigravity-oauth-token"), "{}")
	}
	write(t, filepath.Join(home, "antigravity-cli", "settings.json"), "{}")
	a := &Agy{}
	if err := a.Logout(context.Background(), home); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"antigravity-cli", "antigravity-acp"} {
		absent(t, filepath.Join(home, dir, "antigravity-oauth-token"))
	}
	if _, err := os.Stat(filepath.Join(home, "antigravity-cli", "settings.json")); err != nil {
		t.Fatalf("logout removed more than the sign-in: %v", err)
	}
	if err := a.Logout(context.Background(), ""); err == nil {
		t.Fatal("signing out the computer's own login succeeded")
	}

	// Logout refuses to follow a symlinked account home into another directory.
	target := t.TempDir()
	write(t, filepath.Join(target, "antigravity-unified-session"), "")
	write(t, filepath.Join(target, "antigravity-cli", "antigravity-oauth-token-unified"), "{}")
	linkedHome := filepath.Join(t.TempDir(), "linked-acct")
	if err := os.Symlink(target, linkedHome); err != nil {
		t.Fatal(err)
	}
	if err := a.Logout(context.Background(), linkedHome); err == nil {
		t.Fatal("Logout followed a symlinked account home")
	}
	if _, err := os.Stat(filepath.Join(target, "antigravity-unified-session")); err != nil {
		t.Fatalf("Logout removed marker outside account home: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "antigravity-cli", "antigravity-oauth-token-unified")); err != nil {
		t.Fatalf("Logout removed token outside account home: %v", err)
	}
}

// TestAgyIdentityReadsTheUnifiedSignIn: agy 1.5.30 keeps a folder's sign-in
// in antigravity-oauth-token-unified, whose format is not documented. A
// non-empty file is a sign-in; its email is read when it is the older JSON.
func TestAgyIdentityReadsTheUnifiedSignIn(t *testing.T) {
	a := &Agy{DeviceHome: t.TempDir(), Binary: func(context.Context) (string, error) { return "", errors.New("no agy here") }}
	for _, tc := range []struct {
		name, file, email string
		signedIn          bool
	}{
		{"opaque", "\x00\x01opaque SECRET", "", true},
		{"json email", `{"token":{"refresh_token":"r"},"id_token_email":"new@example.com"}`, "new@example.com", true},
		{"empty", "  \n", "", false},
	} {
		home := t.TempDir()
		write(t, filepath.Join(home, "antigravity-cli", "antigravity-oauth-token-unified"), tc.file)
		got, err := a.Identity(context.Background(), home)
		if err != nil || got.SignedIn != tc.signedIn || got.LoggedIn != tc.signedIn || got.Email != tc.email {
			t.Fatalf("%s: identity = %+v, %v", tc.name, got, err)
		}
	}

	// The unified file wins over an older build's leftover file.
	home := t.TempDir()
	write(t, filepath.Join(home, "antigravity-cli", "antigravity-oauth-token"), `{"token":{},"id_token_email":"old@example.com"}`)
	write(t, filepath.Join(home, "antigravity-acp", "antigravity-oauth-token-unified"), `{"id_token_email":"new@example.com"}`)
	if got, err := a.Identity(context.Background(), home); err != nil || !got.SignedIn || got.Email != "new@example.com" {
		t.Fatalf("unified and old files = %+v, %v, want the unified sign-in", got, err)
	}
}

// TestAgyUnifiedSignInIsSharedWithACPAndSignedOut: the 1.5.30 sign-in files
// reach the account's ACP server, and Logout removes them.
func TestAgyUnifiedSignInIsSharedWithACPAndSignedOut(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	names := []string{"antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"}
	for _, name := range names {
		write(t, filepath.Join(home, "antigravity-cli", name), "x")
	}
	write(t, filepath.Join(home, "antigravity-unified-session"), "")
	if err := (&Agy{DeviceHome: device}).Prepare(home); err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		linksTo(t, filepath.Join(home, "antigravity-acp", name), filepath.Join(home, "antigravity-cli", name))
		absent(t, filepath.Join(device, "antigravity-cli", name))
	}
	if err := (&Agy{}).Logout(context.Background(), home); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"antigravity-cli", "antigravity-acp"} {
		for _, name := range names {
			absent(t, filepath.Join(home, dir, name))
		}
	}
	absent(t, filepath.Join(home, "antigravity-unified-session"))
}

func TestAgyLaunchAndSignInNameTheFolder(t *testing.T) {
	a := &Agy{Binary: func(context.Context) (string, error) { return "/bin/agy", nil }}
	if env := a.LaunchEnv(""); env != nil {
		t.Fatalf("device launch env = %v, want none", env)
	}
	want := map[string]string{"GEMINI_HOME": "/acct", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "true"}
	if env := a.LaunchEnv("/acct"); !reflect.DeepEqual(env, want) {
		t.Fatalf("launch env = %v, want %v", env, want)
	}
	if args := a.HomeArgs("/acct"); !reflect.DeepEqual(args, []string{"--gemini_dir=/acct"}) {
		t.Fatalf("folder args = %v", args)
	}
	if args := a.HomeArgs(""); args != nil {
		t.Fatalf("device folder args = %v, want none", args)
	}
	if !a.HarnessScoped() {
		t.Fatal("agy's environment reaches other harnesses")
	}
	if argv, err := a.LoginArgv(context.Background()); err != nil || !reflect.DeepEqual(argv, []string{"/bin/agy"}) {
		t.Fatalf("sign-in argv = %v, %v", argv, err)
	}
	if !a.OptionalCLI() {
		t.Fatal("agy's computer login is listed without agy installed")
	}
}

// TestAgyShareSignInWithACPReturnsALinkItCannotMake: a sign-in the ACP server
// cannot be linked to is an error, so Prepare does not report the folder
// ready; a sign-in file the terminal has not written is skipped.
func TestAgyShareSignInWithACPReturnsALinkItCannotMake(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a folder this user cannot write to")
	}
	home := t.TempDir()
	if err := shareSignInWithACP(home); err != nil {
		t.Fatalf("a folder with no sign-in = %v, want nothing to link", err)
	}
	write(t, filepath.Join(home, "antigravity-cli", "antigravity-oauth-token-unified"), "x")
	acp := filepath.Join(home, "antigravity-acp")
	if err := os.MkdirAll(acp, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(acp, 0o700) })
	if err := shareSignInWithACP(home); err == nil {
		t.Fatal("a link into a read-only ACP folder succeeded")
	}
	if err := os.Chmod(acp, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := shareSignInWithACP(home); err != nil {
		t.Fatalf("retry after the folder was fixed = %v", err)
	}
	linksTo(t, filepath.Join(acp, "antigravity-oauth-token-unified"), filepath.Join(home, "antigravity-cli", "antigravity-oauth-token-unified"))
}

func TestAgyFolderUsageRejectsAnotherLogin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell CLI")
	}
	for _, tc := range []struct {
		name, reported, after string
		reject                bool
	}{
		{"same login", "A@example.com", "a@example.com", false},
		{"legacy without log email", "", "a@example.com", false},
		{"other login reported during round trip", "b@example.com", "a@example.com", true},
		{"folder changed while reading", "c@example.com", "b@example.com", true},
		{"signed out while reading", "", "", true},
		{"malformed sign-in while reading", "", "invalid", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			path := filepath.Join(home, "antigravity-cli", agyTokenFile)
			write(t, path, `{"token":{"access_token":"fake"},"id_token_email":"a@example.com"}`)
			bin := filepath.Join(t.TempDir(), "agy")
			next := `{"token":{"access_token":"fake-new"},"id_token_email":"` + tc.after + `"}`
			switch tc.after {
			case "":
				next = "{}"
			case "invalid":
				next = "{"
			}
			write(t, bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.22"; exit 0; fi
echo 'applyAuthResult: email=`+tc.reported+`, authMethod=consumer' > "$3"
echo '`+next+`' > "`+path+`"
echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini","buckets":[{"id":"test","window":"5h","remaining_fraction":0.5}]}]}}}'
`)
			if err := os.Chmod(bin, 0o700); err != nil {
				t.Fatal(err)
			}
			agy := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
			got := agy.ReadAccount(t.Context(), home)
			if tc.after == "invalid" {
				if got.IdentityErr == nil || got.Identity.SignedIn || got.Limits != nil {
					t.Fatalf("malformed identity = %+v", got)
				}
				return
			}
			if got.IdentityErr != nil || got.Identity.SignedIn != (tc.after != "") || got.Identity.Email != tc.after {
				t.Fatalf("saved identity = %+v", got)
			}
			if tc.reject {
				if !errors.Is(got.LimitsErr, ports.ErrAgentAccountChanged) || got.Limits != nil || got.Identity.Plan != "" {
					t.Fatalf("misattributed usage: %+v", got)
				}
				if errors.Is(got.LimitsErr, ports.ErrAgentAccountLimitsUnverified) != (tc.after == "a@example.com") {
					t.Fatalf("wrong conflict type: %v", got.LimitsErr)
				}
			} else if got.LimitsErr != nil || got.Limits == nil || len(got.Limits.Windows) != 1 {
				t.Fatalf("valid reading lost: %+v", got)
			}
		})
	}
}

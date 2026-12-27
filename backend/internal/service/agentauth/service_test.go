package agentauth

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/primeagent"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

func TestStartPrimeAgentLoginUsesTheSessionProfile(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	opener := &recordingTerminalOpener{terminal: shellterm.ShellTerminal{HandleID: "shellterm-123", Title: "Log in to Prime Agent"}}
	svc := NewWithAgentResolver(foundExecutable("prime-agent"), nil, opener, dataDir)

	if _, err := svc.Start(context.Background(), "prime-agent"); err != nil {
		t.Fatalf("Start(prime-agent): %v", err)
	}
	if got, want := opener.input.Env["PRIME_AGENT_CODING_AGENT_DIR"], filepath.Join(dataDir, "agent-runtime", "prime-agent"); got != want {
		t.Fatalf("login profile = %q, want %q", got, want)
	}
	session := map[string]string{}
	primeagent.New().AugmentRuntimeEnv(session, dataDir)
	if !reflect.DeepEqual(opener.input.Env, session) {
		t.Fatalf("login env = %#v, want the session env %#v", opener.input.Env, session)
	}
}

func TestStartRejectsUnstartablePlans(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	svc := New(foundExecutables(nil), opener)

	cases := []struct {
		name    string
		agentID string
		code    string
	}{
		{name: "unknown target", agentID: "not-a-harness", code: "AGENT_AUTH_TARGET_UNKNOWN"},
		{name: "unavailable command", agentID: "codex", code: "AGENT_AUTH_UNAVAILABLE"},
		{name: "documentation setup", agentID: "aider", code: "AGENT_AUTH_DOCUMENTATION_ONLY"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.Start(context.Background(), tc.agentID)
			var apiErr *apierr.Error
			if !errors.As(err, &apiErr) || apiErr.Kind != apierr.KindInvalid || apiErr.Code != tc.code {
				t.Fatalf("Start(%q) error = %#v, want invalid %s", tc.agentID, err, tc.code)
			}
		})
	}
	if opener.calls != 0 {
		t.Fatalf("OpenCommandTerminal calls = %d, want 0", opener.calls)
	}
}

func TestStartOpensFXNativeLogin(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	svc := New(foundExecutable("fx"), opener)

	_, err := svc.Start(context.Background(), "fx")
	if err != nil {
		t.Fatalf("Start(fx): %v", err)
	}
	want := shellterm.OpenCommandTerminalInput{
		Owner: "agentauth:fx",
		Argv:  []string{"/test/bin/fx", "login"},
		Title: "Log in to fx",
	}
	if !reflect.DeepEqual(opener.input, want) {
		t.Fatalf("OpenCommandTerminal input = %#v, want %#v", opener.input, want)
	}
}

func TestStartOpensDevinNativeLogin(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	svc := New(foundExecutable("devin"), opener)

	_, err := svc.Start(context.Background(), "devin")
	if err != nil {
		t.Fatalf("Start(devin): %v", err)
	}
	want := shellterm.OpenCommandTerminalInput{
		Owner: "agentauth:devin",
		Argv:  []string{"/test/bin/devin", "auth", "login"},
		Title: "Log in to Devin",
	}
	if !reflect.DeepEqual(opener.input, want) {
		t.Fatalf("OpenCommandTerminal input = %#v, want %#v", opener.input, want)
	}
}

func TestStartOpensResolvedPlanAndReturnsSafeTerminal(t *testing.T) {
	t.Parallel()

	terminal := shellterm.ShellTerminal{HandleID: "shellterm-123", Title: "Log in to Droid"}
	opener := &recordingTerminalOpener{terminal: terminal}
	svc := New(foundExecutable("droid"), opener)

	got, err := svc.Start(context.Background(), "droid")
	if err != nil {
		t.Fatalf("Start(droid): %v", err)
	}
	if opener.calls != 1 {
		t.Fatalf("OpenCommandTerminal calls = %d, want 1", opener.calls)
	}
	wantInput := shellterm.OpenCommandTerminalInput{
		Owner: "agentauth:droid",
		Argv:  []string{"/test/bin/droid"},
		Title: "Log in to Droid",
	}
	if !reflect.DeepEqual(opener.input, wantInput) {
		t.Fatalf("OpenCommandTerminal input = %#v, want %#v", opener.input, wantInput)
	}
	if got.AgentID != "droid" || got.Action != ActionLogin || got.Guidance != "Select Open login after Droid finishes starting" || got.TerminalInput != "/login\r" || got.Terminal != terminal {
		t.Fatalf("Start(droid) = %#v, want display-safe Droid result with terminal %#v", got, terminal)
	}
	data, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "argv") || strings.Contains(string(data), "initialInput") {
		t.Fatalf("Start(droid) serialized trusted terminal input: %s", data)
	}
}

func TestStartPiInjectsLoginAutomatically(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	svc := New(foundExecutable("pi"), opener)

	got, err := svc.Start(context.Background(), "pi")
	if err != nil {
		t.Fatalf("Start(pi): %v", err)
	}
	wantInput := shellterm.OpenCommandTerminalInput{
		Owner:        "agentauth:pi",
		Argv:         []string{"/test/bin/pi"},
		Title:        "Log in to Pi",
		InitialInput: "/login",
		InitialInputReadyStates: []shellterm.InitialInputReadyState{
			{Text: "0.0%/"},
			{Text: "Pi can explain its own features"},
		},
		SendInitialInputOnReadyTimeout: true,
	}
	if !reflect.DeepEqual(opener.input, wantInput) {
		t.Fatalf("OpenCommandTerminal input = %#v, want %#v", opener.input, wantInput)
	}
	if got.TerminalInput != "" {
		t.Fatalf("Start(pi) terminal input = %q, want none so the login is not held behind a button", got.TerminalInput)
	}
}

func TestStartGeminiInjectsAuthWhenEditorIsReady(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	svc := New(foundExecutable("gemini"), opener)

	got, err := svc.Start(context.Background(), "gemini")
	if err != nil {
		t.Fatalf("Start(gemini): %v", err)
	}
	wantInput := shellterm.OpenCommandTerminalInput{
		Owner: "agentauth:gemini",
		Argv:  []string{"/test/bin/gemini"},
		Title: "Set up Gemini CLI",
		InitialInputReadyStates: []shellterm.InitialInputReadyState{
			{Text: "How would you like to authenticate for this project?", SkipInput: true},
			{
				Text:            "Type your message or @path/to/file",
				RawPrefix:       "/auth",
				SubmitReadyText: "Manage authentication",
			},
		},
	}
	if !reflect.DeepEqual(opener.input, wantInput) {
		t.Fatalf("OpenCommandTerminal input = %#v, want %#v", opener.input, wantInput)
	}
	if got.TerminalInput != "" {
		t.Fatalf("Start(gemini) terminal input = %q, want none so setup is not held behind a button", got.TerminalInput)
	}
}

func TestGeminiReadyStateMatchesRenderedEditor(t *testing.T) {
	t.Parallel()

	readyStates := planByAgentID["gemini"].initialInputReadyStates
	if got := shellterm.MatchInitialInputReadyState("Gemini CLI v0.63.0\nAuthenticated with gemini-api-key /auth", readyStates); got != nil {
		t.Fatalf("startup banner matched before editor was ready: %#v", got)
	}
	if got := shellterm.MatchInitialInputReadyState("Type your message or @path/to/file", readyStates); got == nil || got.SkipInput {
		t.Fatal("rendered Gemini editor did not match its ready state")
	}
}

func TestGeminiReadyStateSkipsOpenAuthDialog(t *testing.T) {
	t.Parallel()

	// The picker wins even when scrollback still contains the editor marker.
	output := "Type your message or @path/to/file\nGet started\nHow would you like to authenticate for this project?"
	got := shellterm.MatchInitialInputReadyState(output, planByAgentID["gemini"].initialInputReadyStates)
	if got == nil || !got.SkipInput {
		t.Fatalf("open Gemini auth dialog = %#v, want skip input", got)
	}
}

func TestStartOMPOpensNativeProviderSetupWithoutInjectingInput(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	svc := New(foundExecutable("omp"), opener)

	got, err := svc.Start(context.Background(), "omp")
	if err != nil {
		t.Fatalf("Start(omp): %v", err)
	}
	wantInput := shellterm.OpenCommandTerminalInput{
		Owner: "agentauth:omp",
		Argv:  []string{"/test/bin/omp", "setup"},
		// OMP's provider picker includes Antigravity CLI, whose sign-in would
		// otherwise write the user's own agy login in the keychain.
		Env:   map[string]string{"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1"},
		Title: "Log in to OMP",
	}
	if !reflect.DeepEqual(opener.input, wantInput) {
		t.Fatalf("OpenCommandTerminal input = %#v, want %#v", opener.input, wantInput)
	}
	if got.TerminalInput != "" {
		t.Fatalf("Start(omp) terminal input = %q, want none because OMP owns provider sign-in", got.TerminalInput)
	}
}

// Screens captured from Pi 0.85.1 in an AO auth terminal (120 columns), so the
// reviewed markers are checked against what Pi actually renders.
const (
	piDefaultStartupScreen = ` pi v0.85.1
 escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more
 Press ctrl+o to show full startup help and loaded resources.

 Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.

────────────────────────────────────────────────────────────────────────────────
~\.ao\data\auth-workspace\shellterm-a15141f25c4872b3
0.0%/262k (auto)                                         (moonshotai) kimi-k2.6 • medium`
	piQuietStartupWithModelScreen = `────────────────────────────────────────────────────────────────────────────────
~\.ao\data\auth-workspace\shellterm-a86fe63f7a8f957d
0.0%/1.0M (auto)                                       (zai-coding-cn) glm-5.3 • high`
	piQuietStartupWithoutModelScreen = `────────────────────────────────────────────────────────────────────────────────
~\.ao\data\auth-workspace\shellterm-0c1d2e3f4a5b6c7d
0.0%/0 (auto)                                                                   no-model`
	piStillLoadingScreen = ` pi v0.85.1
 escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more`
)

func TestPiReadyStatesMatchRenderedPiScreens(t *testing.T) {
	t.Parallel()

	readyStates := planByAgentID["pi"].initialInputReadyStates
	for _, tc := range []struct {
		name   string
		screen string
		ready  bool
	}{
		{name: "default startup", screen: piDefaultStartupScreen, ready: true},
		{name: "quietStartup with a selected model", screen: piQuietStartupWithModelScreen, ready: true},
		{name: "quietStartup without a model", screen: piQuietStartupWithoutModelScreen, ready: true},
		{name: "before the footer renders", screen: piStillLoadingScreen, ready: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := shellterm.MatchInitialInputReadyState(tc.screen, readyStates)
			if (got != nil) != tc.ready {
				t.Fatalf("MatchInitialInputReadyState = %#v, want ready %v", got, tc.ready)
			}
		})
	}
}

func TestStartOpensKimchiPTYAndAutomaticallyRunsLogin(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	svc := New(foundExecutable("kimchi"), opener)

	got, err := svc.Start(context.Background(), "kimchi")
	if err != nil {
		t.Fatalf("Start(kimchi): %v", err)
	}
	wantStates := []shellterm.InitialInputReadyState{
		{Text: "Select authentication method:", SkipInput: true},
		{Text: "/ for commands"},
	}
	wantInput := shellterm.OpenCommandTerminalInput{
		Owner:                   "agentauth:kimchi",
		Argv:                    []string{"/test/bin/kimchi"},
		Title:                   "Log in to Kimchi",
		InitialInput:            "/login",
		InitialInputReadyStates: wantStates,
	}
	if !reflect.DeepEqual(opener.input, wantInput) {
		t.Fatalf("OpenCommandTerminal input = %#v, want %#v", opener.input, wantInput)
	}
	if got.TerminalInput != "" {
		t.Fatalf("TerminalInput = %q, want empty because Kimchi login is automatic inside the PTY", got.TerminalInput)
	}
}

func TestStartFallsBackToAgentResolvedBinaryOutsidePATH(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	resolver := managedExecutableResolver{agentID: "claude-code", path: "/Users/test/.claude/local/claude"}
	svc := NewWithAgentResolver(resolver, resolver, opener, "")
	svc.selfExecutable = func() (string, error) { return "/Applications/AO.app/Contents/MacOS/ao", nil }

	_, err := svc.Start(context.Background(), "claude-code")
	if err != nil {
		t.Fatalf("Start(claude-code): %v", err)
	}
	if got := opener.input.Argv; !reflect.DeepEqual(got, []string{"/Applications/AO.app/Contents/MacOS/ao", "claude-login", "--executable", "/Users/test/.claude/local/claude"}) {
		t.Fatalf("terminal argv = %#v, want trusted Claude login menu with adapter-resolved binary", got)
	}
}

func TestStartOpensCodexLoginMethodMenu(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	resolver := managedExecutableResolver{agentID: "codex", path: "/managed/bin/codex"}
	svc := NewWithAgentResolver(resolver, resolver, opener, "")
	svc.selfExecutable = func() (string, error) { return "/Applications/AO.app/Contents/MacOS/ao", nil }

	_, err := svc.Start(context.Background(), "codex")
	if err != nil {
		t.Fatalf("Start(codex): %v", err)
	}
	want := []string{"/Applications/AO.app/Contents/MacOS/ao", "codex-login", "--executable", "/managed/bin/codex", "--use-default-credential-store"}
	if got := opener.input.Argv; !reflect.DeepEqual(got, want) {
		t.Fatalf("terminal argv = %#v, want trusted Codex login menu", got)
	}
}

func TestStartPinsClaudeDataDirectoryAcrossAuthWorkspaceChange(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("AO_DATA_DIR", "data")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	opener := &recordingTerminalOpener{}
	svc := NewWithAgentResolver(foundExecutable("claude"), nil, opener, cfg.DataDir)
	svc.selfExecutable = func() (string, error) { return "/managed/bin/ao", nil }
	if _, err := svc.Start(context.Background(), "claude-code"); err != nil {
		t.Fatal(err)
	}
	if got := opener.input.Env["AO_DATA_DIR"]; got != cfg.DataDir || !filepath.IsAbs(got) {
		t.Fatalf("launcher data directory = %q, want absolute %q", got, cfg.DataDir)
	}
	// Reproduce the launcher's cwd and inherited environment without starting
	// a process. The login command uses config.Load to find its token file.
	authWorkspace := filepath.Join(cfg.DataDir, "auth-workspace", "shellterm-test")
	if err := os.MkdirAll(authWorkspace, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Chdir(authWorkspace)
	t.Setenv("AO_DATA_DIR", opener.input.Env["AO_DATA_DIR"])
	launcherConfig, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if launcherConfig.DataDir != cfg.DataDir {
		t.Fatalf("launcher resolved %q, want daemon root %q", launcherConfig.DataDir, cfg.DataDir)
	}
}

func TestStartPrefersAdapterResolvedBinaryOverGenericPATHMatch(t *testing.T) {
	t.Parallel()

	opener := &recordingTerminalOpener{}
	resolver := managedExecutableResolver{agentID: "muse", path: "/validated/meta/muse"}
	svc := NewWithAgentResolver(foundExecutable("muse"), resolver, opener, "")

	_, err := svc.Start(context.Background(), "muse")
	if err != nil {
		t.Fatalf("Start(muse): %v", err)
	}
	if got := opener.input.Argv; !reflect.DeepEqual(got, []string{"/validated/meta/muse", "login"}) {
		t.Fatalf("terminal argv = %#v, want adapter-validated Muse binary", got)
	}
}

func TestStartPreparesKimiAuthWorkspaceWithSeededTrust(t *testing.T) {
	// Not parallel: isolates HOME/KIMI_CODE_HOME so the kimi adapter's trust
	// seed lands in a throwaway home instead of the developer's real one.
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("KIMI_CODE_HOME", "")

	dataDir := t.TempDir()
	opener := &recordingTerminalOpener{}
	svc := NewWithAgentResolver(foundExecutable("kimi"), nil, opener, dataDir)

	if _, err := svc.Start(context.Background(), "kimi"); err != nil {
		t.Fatalf("Start(kimi): %v", err)
	}
	wantDir := filepath.Join(dataDir, "auth-workspace", "kimi")
	if opener.input.WorkingDir != wantDir {
		t.Fatalf("terminal working dir = %q, want %q", opener.input.WorkingDir, wantDir)
	}
	if got := opener.input.Argv; !reflect.DeepEqual(got, []string{"/test/bin/kimi"}) {
		t.Fatalf("terminal argv = %#v, want kimi TUI launch", got)
	}
	if opener.input.InitialInput != "/login" {
		t.Fatalf("initial input = %q, want automatic /login injection", opener.input.InitialInput)
	}
	if got := opener.input.InitialInputReadyStates; !reflect.DeepEqual(got, []shellterm.InitialInputReadyState{{Text: "Run /login or /provider to get started."}}) {
		t.Fatalf("initial input ready states = %#v, want Kimi unauthenticated ready message", got)
	}
	matches, err := filepath.Glob(filepath.Join(home, ".kimi-code", "workspace-trust", "wd_*"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("seeded trust records = %v (err %v), want exactly one", matches, err)
	}
	data, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatalf("read trust record: %v", err)
	}
	var trust struct {
		Root string `json:"root"`
	}
	if err := json.Unmarshal(data, &trust); err != nil || filepath.Clean(trust.Root) != filepath.Clean(wantDir) {
		t.Fatalf("trust record = %s, want root %q", data, wantDir)
	}
}

func TestStartPreparesCopilotAuthWorkspaceWithSeededTrust(t *testing.T) {
	// Not parallel: isolates HOME/COPILOT_HOME so the copilot adapter's trust
	// seed lands in a throwaway home instead of the developer's real one.
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("COPILOT_HOME", "")

	dataDir := t.TempDir()
	opener := &recordingTerminalOpener{}
	svc := NewWithAgentResolver(foundExecutable("copilot"), nil, opener, dataDir)

	if _, err := svc.Start(context.Background(), "copilot"); err != nil {
		t.Fatalf("Start(copilot): %v", err)
	}
	wantDir := filepath.Join(dataDir, "auth-workspace", "copilot")
	if opener.input.WorkingDir != wantDir {
		t.Fatalf("terminal working dir = %q, want %q", opener.input.WorkingDir, wantDir)
	}
	if got := opener.input.Argv; !reflect.DeepEqual(got, []string{"/test/bin/copilot"}) {
		t.Fatalf("terminal argv = %#v, want copilot TUI launch", got)
	}
	if opener.input.InitialInput != "/login" {
		t.Fatalf("initial input = %q, want automatic /login injection", opener.input.InitialInput)
	}
	if got := opener.input.InitialInputReadyStates; !reflect.DeepEqual(got, []shellterm.InitialInputReadyState{{Text: "/ commands"}}) {
		t.Fatalf("initial input ready states = %#v, want Copilot composer footer", got)
	}
	if !opener.input.SendInitialInputOnReadyTimeout {
		t.Fatal("Copilot login does not fall back to /login after a slow startup")
	}
	data, err := os.ReadFile(filepath.Join(home, ".copilot", "config.json"))
	if err != nil {
		t.Fatalf("read copilot config: %v", err)
	}
	realDir := wantDir
	if resolved, err := filepath.EvalSymlinks(wantDir); err == nil {
		realDir = resolved
	}
	encodedDir, err := json.Marshal(realDir)
	if err != nil || !strings.Contains(string(data), string(encodedDir)) {
		t.Fatalf("copilot config = %s, want trusted folder %q", data, realDir)
	}
}

type recordingTerminalOpener struct {
	calls    int
	input    shellterm.OpenCommandTerminalInput
	terminal shellterm.ShellTerminal
	alive    bool
	probeErr error
	listErr  error
}

type managedExecutableResolver struct {
	agentID string
	path    string
}

func (m managedExecutableResolver) LookPath(string) (string, error) {
	return "", errors.New("not found on PATH")
}

func (m managedExecutableResolver) ResolveAgentBinary(_ context.Context, agentID string) (string, error) {
	if agentID != m.agentID {
		return "", errors.New("unknown agent")
	}
	return m.path, nil
}

func foundExecutable(executable string) ExecutableFinder {
	return executableFinderFunc(func(name string) (string, error) {
		if name != executable {
			return "", errors.New("not found")
		}
		return "/test/bin/" + executable, nil
	})
}

func (o *recordingTerminalOpener) OpenCommandTerminal(_ context.Context, in shellterm.OpenCommandTerminalInput) (shellterm.ShellTerminal, error) {
	o.calls++
	o.input = in
	return o.terminal, nil
}

func (o *recordingTerminalOpener) IsShellTerminalChildAlive(context.Context, string) (bool, error) {
	return o.alive, o.probeErr
}

func (o *recordingTerminalOpener) CommandTerminalHandles(_ context.Context, owner string) ([]string, error) {
	if o.listErr != nil {
		return nil, o.listErr
	}
	if o.calls > 0 && o.input.Owner == owner && o.terminal.HandleID != "" {
		return []string{o.terminal.HandleID}, nil
	}
	return nil, nil
}

func TestLogoutUsesAdapterExecutableAndNeverLoginLauncher(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("OPENCODE_DB", filepath.Join(t.TempDir(), "external.db"))
	for _, tc := range []struct {
		agent string
		args  []string
	}{
		{"claude-code", []string{"auth", "logout"}},
		{"codex", []string{"logout"}},
		{"cursor", []string{"logout"}},
		{"opencode", []string{"auth", "logout"}},
		{"opencode-v2", []string{"opencode-v2-auth", "--executable", "/managed/agent", "logout"}},
	} {
		t.Run(tc.agent, func(t *testing.T) {
			opener := &recordingTerminalOpener{terminal: shellterm.ShellTerminal{HandleID: "logout-terminal"}}
			resolver := managedExecutableResolver{agentID: tc.agent, path: "/managed/agent"}
			svc := NewWithAgentResolver(nil, resolver, opener, "")
			svc.selfExecutable = func() (string, error) { return "/managed/ao", nil }
			result, err := svc.Logout(context.Background(), tc.agent)
			if err != nil {
				t.Fatal(err)
			}
			want := append([]string{"/managed/agent"}, tc.args...)
			if tc.agent == "opencode-v2" {
				want[0] = "/managed/ao"
			}
			if !reflect.DeepEqual(opener.input.Argv, want) {
				t.Fatalf("argv = %v, want %v", opener.input.Argv, want)
			}
			if _, overridesXDG := opener.input.Env["XDG_DATA_HOME"]; tc.agent == "opencode-v2" && (overridesXDG ||
				opener.input.Env["OPENCODE_DB"] != filepath.Join(os.Getenv("XDG_DATA_HOME"), "opencode-v2-home", "opencode", "opencode.db")) {
				t.Fatal("native logout would not affect the isolated accounts")
			}
			if result.Action != "logout" || result.Terminal.HandleID != "logout-terminal" || result.TerminalInput != "" || opener.input.InitialInput != "" {
				t.Fatalf("unexpected logout: %+v, input %+v", result, opener.input)
			}
		})
	}
}

// Connecting gives the account's web sessions access to this computer, so only
// the reviewed command may run, and never from the deleted auth workspace.
func TestConnectRunsOnlyTheReviewedCommandFromHome(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	opener := &recordingTerminalOpener{terminal: shellterm.ShellTerminal{HandleID: "connect-terminal"}}
	svc := NewWithAgentResolver(nil, managedExecutableResolver{agentID: "perplexity", path: "/managed/perplexity"}, opener, "")
	result, err := svc.Connect(context.Background(), "perplexity")
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"/managed/perplexity", "connect", "--cwd", home}; !reflect.DeepEqual(opener.input.Argv, want) || result.Action != ActionConnect {
		t.Fatalf("argv = %v, want %v; action %q", opener.input.Argv, want, result.Action)
	}
	var apiErr *apierr.Error
	if _, err := svc.Connect(context.Background(), "codex"); !errors.As(err, &apiErr) || apiErr.Code != "AGENT_CONNECT_UNSUPPORTED" || opener.calls != 1 {
		t.Fatalf("codex connect error = %v, terminals opened = %d", err, opener.calls)
	}
}

// MiniMax's bare logout targets the China account, so a saved Global login
// must reach the CLI as --region global.
func TestMiniMaxLogoutTargetsSavedRegion(t *testing.T) {
	for _, tc := range []struct {
		name, preference string
		args             []string
	}{
		{"global", `{"version":1,"regions":{"prod":"en"}}`, []string{"logout", "--region", "global"}},
		{"no preference", "", []string{"logout"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profile := t.TempDir()
			t.Setenv("MINIMAX_DATA_DIR", profile)
			if tc.preference != "" {
				path := filepath.Join(profile, "preferences", "mcode-region.json")
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(tc.preference), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			opener := &recordingTerminalOpener{terminal: shellterm.ShellTerminal{HandleID: "logout-terminal"}}
			svc := NewWithAgentResolver(nil, managedExecutableResolver{agentID: "minimax-code", path: "/managed/mcode"}, opener, "")
			if _, err := svc.Logout(context.Background(), "minimax-code"); err != nil {
				t.Fatal(err)
			}
			if want := append([]string{"/managed/mcode"}, tc.args...); !reflect.DeepEqual(opener.input.Argv, want) {
				t.Fatalf("argv = %v, want %v", opener.input.Argv, want)
			}
		})
	}
}

func TestLogoutRejectsUnknownUnsupportedAndMissingExecutable(t *testing.T) {
	for _, tc := range []struct{ agent, code string }{
		{"not-a-harness", "AGENT_AUTH_TARGET_UNKNOWN"},
		{"aider", "AGENT_LOGOUT_UNSUPPORTED"},
		{"codex", "AGENT_AUTH_UNAVAILABLE"},
	} {
		t.Run(tc.agent, func(t *testing.T) {
			opener := &recordingTerminalOpener{}
			_, err := New(foundExecutables(nil), opener).Logout(context.Background(), tc.agent)
			var apiErr *apierr.Error
			if !errors.As(err, &apiErr) || apiErr.Code != tc.code {
				t.Fatalf("error = %v, want %s", err, tc.code)
			}
			if opener.calls != 0 {
				t.Fatal("rejected logout opened a terminal")
			}
		})
	}
}

func TestPoolSetupAndLogoutUseResolvedNativeBinary(t *testing.T) {
	t.Parallel()
	for _, logout := range []bool{false, true} {
		opener := &recordingTerminalOpener{}
		svc := New(foundExecutable("pool"), opener)
		var result StartResult
		var err error
		wantAction, wantCommand, wantTitle := ActionSetup, "login", "Log in to Poolside Pool"
		if logout {
			wantAction, wantCommand, wantTitle = ActionLogout, "logout", "Log out of Poolside Pool"
			result, err = svc.Logout(context.Background(), "pool")
		} else {
			result, err = svc.Start(context.Background(), "pool")
		}
		if err != nil {
			t.Fatal(err)
		}
		if result.Action != wantAction || opener.calls != 1 || opener.input.Title != wantTitle || !reflect.DeepEqual(opener.input.Argv, []string{"/test/bin/pool", wantCommand}) {
			t.Fatalf("Pool action = %+v, terminal = %+v", result, opener.input)
		}
	}
}

func TestStartMastraUsesNativeProviderChooserAndSessionProfile(t *testing.T) {
	for _, override := range []string{"", filepath.Join(t.TempDir(), "native-profile")} {
		t.Run(override, func(t *testing.T) {
			t.Setenv("MASTRA_APP_DATA_DIR", override)
			dir := t.TempDir()
			opener := &recordingTerminalOpener{}
			svc := NewWithAgentResolver(foundExecutable("mastracode"), nil, opener, dir)
			result, err := svc.Start(context.Background(), "mastra-code")
			if err != nil {
				t.Fatalf("Start(mastra-code): %v", err)
			}
			if !reflect.DeepEqual(opener.input.Argv, []string{"/test/bin/mastracode", "login"}) {
				t.Fatalf("native provider chooser = %q", opener.input.Argv)
			}
			expected := override
			if expected == "" {
				expected = filepath.Join(dir, "mastra-code", "profile")
			}
			if opener.input.Env["MASTRA_APP_DATA_DIR"] != expected {
				t.Fatalf("profile = %q, want %q", opener.input.Env, expected)
			}
			if result.Action != ActionLogin {
				t.Fatalf("action = %s", result.Action)
			}
		})
	}
}

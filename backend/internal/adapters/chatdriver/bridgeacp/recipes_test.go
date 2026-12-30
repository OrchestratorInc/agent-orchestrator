package bridgeacp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The argv each recipe builds was checked against the real CLI, with the prompt
// on stdin: every flag parsed, and each run stopped only at the provider's own
// login or API-key check (amp 0.0.x, crush 0.105.0, cn 1.5.47, codewhale
// 0.10.4, mastracode 0.45.0, tau-ai 0.4.13, perplexity 2026.12.23).
func TestRecipeArgv(t *testing.T) {
	state := t.TempDir()
	for _, tt := range []struct {
		harness domain.AgentHarness
		turn    Turn
		want    []string
	}{
		{domain.HarnessAmp, Turn{Prompt: "hi"}, []string{"--no-notifications", "--no-ide", "--stream-json", "--no-archive-after-execute", "-x"}},
		{domain.HarnessAmp, Turn{Prompt: "hi", Env: map[string]string{"AO_BROWSER_RUN_COMMAND": "/test path/ao", "AO_BROWSER_CAPABILITY": "private"}},
			[]string{"--mcp-config", `{"ao":{"command":"/test path/ao","args":["mcp","--browser-run-only"]}}`, "--no-notifications", "--no-ide", "--stream-json", "--no-archive-after-execute", "-x"}},
		{domain.HarnessAmp, Turn{Prompt: "hi", NativeID: "T-1", Mode: ports.PermissionModeBypassPermissions, Model: "m"},
			[]string{"threads", "continue", "T-1", "--no-notifications", "--no-ide", "--stream-json", "--no-archive-after-execute", "--dangerously-allow-all", "--model", "m", "-x"}},
		{domain.HarnessCrush, Turn{Prompt: "hi", Cwd: "/w", StateDir: state},
			[]string{"run", "--quiet", "--cwd", "/w", "--data-dir", filepath.Join(state, "crush")}},
		{domain.HarnessCrush, Turn{Prompt: "hi", Cwd: "/w", StateDir: state, NativeID: "x", Mode: ports.PermissionModeBypassPermissions},
			[]string{"run", "--quiet", "--cwd", "/w", "--data-dir", filepath.Join(state, "crush"), "--continue"}},
		{domain.HarnessContinue, Turn{Prompt: "hi", NativeID: "s1", Mode: ports.PermissionModeAuto, Model: "m"},
			[]string{"-p", "--silent", "--fork=s1", "--auto", "--model=m"}},
		{domain.HarnessMemcode, Turn{Prompt: "hi", Mode: ports.PermissionModeBypassPermissions},
			[]string{"run", "--protocol", "stream-json", "--allow-all"}},
		{domain.HarnessCodewhale, Turn{Prompt: "hi", NativeID: "c1", Mode: ports.PermissionModeBypassPermissions},
			[]string{"exec", "--output-format", "stream-json", "--permission-mode", "full-access", "--resume", "c1"}},
		{domain.HarnessMastraCode, Turn{Prompt: "hi", NativeID: "th"},
			[]string{"--output", "json", "--thread", "th", "--permission-mode", "deny", "--prompt", "-"}},
		{domain.HarnessTau, Turn{Prompt: "hi", Cwd: "/w", NativeID: "s"},
			[]string{"--print", "--mode", "json", "--cwd", "/w", "--session", "s", "--no-approve"}},
		{domain.HarnessPerplexity, Turn{Prompt: "hi", Cwd: "/w", Model: "light"},
			[]string{"computer", "exec", "--json", "--verbose=3", "--on-interaction", "deny", "--device", "here", "--no-project", "--cwd", "/w", "--model", "light", "-"}},
		{domain.HarnessPerplexity, Turn{Prompt: "hi", Cwd: "/w", Model: "light", NativeID: "p1", NativeModel: "light"},
			[]string{"computer", "exec", "--json", "--verbose=3", "--on-interaction", "deny", "--resume", "p1", "-"}},
		{domain.HarnessPerplexity, Turn{Prompt: "hi", Cwd: "/w", Model: "glm", Effort: "high", NativeID: "p1", NativeModel: "glm"},
			[]string{"computer", "exec", "--json", "--verbose=3", "--on-interaction", "deny", "--fork", "p1", "--model", "glm", "--effort", "high", "-"}},
		{domain.HarnessPerplexity, Turn{Prompt: "hi", Cwd: "/w", Model: "high", NativeID: "p1", NativeModel: "light"},
			[]string{"computer", "exec", "--json", "--verbose=3", "--on-interaction", "deny", "--fork", "p1", "--model", "high", "-"}},
		{domain.HarnessPerplexity, Turn{Prompt: "hi", Cwd: "/w", Model: "glm", Effort: "high", NativeID: "p1", NativeModel: "glm", NativeEffort: "low"},
			[]string{"computer", "exec", "--json", "--verbose=3", "--on-interaction", "deny", "--fork", "p1", "--model", "glm", "--effort", "high", "-"}},
	} {
		recipe, err := RecipeFor(tt.harness)
		if err != nil {
			t.Fatal(err)
		}
		got, err := recipe.Build(tt.turn)
		if err != nil {
			t.Fatalf("%s: %v", tt.harness, err)
		}
		if !reflect.DeepEqual(got.Args, tt.want) {
			t.Errorf("%s argv = %#v\nwant %#v", tt.harness, got.Args, tt.want)
		}
		if wantStdin := tt.turn.Prompt; tt.harness == domain.HarnessMemcode {
			if got.Stdin != "" {
				t.Errorf("memcode turns travel over its protocol, not stdin: %q", got.Stdin)
			}
		} else if got.Stdin != wantStdin {
			t.Errorf("%s stdin = %q, want the prompt", tt.harness, got.Stdin)
		}
	}
}

func TestAiderKeepsPrivateHistory(t *testing.T) {
	state := t.TempDir()
	got, err := aiderRecipe.Build(Turn{Prompt: "hi", PromptFile: "/p.md", StateDir: state, NativeID: "aider-chat-history", Mode: ports.PermissionModeAuto})
	if err != nil {
		t.Fatal(err)
	}
	args := got.Args
	for _, want := range []string{"--restore-chat-history", "--yes-always", "--no-gitignore", "--no-analytics", filepath.Join(state, "aider.chat.history.md")} {
		if !contains(args, want) {
			t.Errorf("aider argv %#v lacks %q", args, want)
		}
	}
	if args[len(args)-2] != "--message-file" || args[len(args)-1] != "/p.md" {
		t.Errorf("aider argv must end with --message-file <prompt file>: %#v", args)
	}
}

func TestTauMintsSessionID(t *testing.T) {
	dir := t.TempDir()
	got, err := tauRecipe.Build(Turn{Prompt: "hi", Cwd: "/w", StateDir: dir, Env: map[string]string{
		"AO_BROWSER_RUN_COMMAND": filepath.Join(dir, "bin", "ao"), "AO_BROWSER_CAPABILITY": "keep-out",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if got.NativeID == "" || !contains(got.Args, "--session-id") || !contains(got.Args, got.NativeID) {
		t.Fatalf("tau first turn = %#v", got)
	}
	path := filepath.Join(dir, "browser_run.py")
	source, err := os.ReadFile(path)
	if err != nil || !contains(got.Args, path) || strings.Contains(string(source)+strings.Join(got.Args, " "), "keep-out") {
		t.Fatal("Tau must load a private extension without serializing the credential")
	}
}

func writeContinueSession(t *testing.T, dir, id, workspace string) {
	t.Helper()
	data, err := json.Marshal(map[string]any{"sessionId": id, "workspaceDirectory": workspace, "history": []any{}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestContinueDiscoversOnlyThisTurnsSession(t *testing.T) {
	home, workspace, other := t.TempDir(), t.TempDir(), t.TempDir()
	sessions := filepath.Join(home, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	turn := Turn{Cwd: workspace, Env: map[string]string{"CONTINUE_GLOBAL_DIR": home}}
	writeContinueSession(t, sessions, "older", workspace)
	before := continueRecipe.Snapshot(turn)

	writeContinueSession(t, sessions, "foreign", other)
	if got := continueRecipe.Discover(turn, before); got != "" {
		t.Fatalf("adopted %q, a session from another workspace", got)
	}
	writeContinueSession(t, sessions, "mine", workspace)
	if got := continueRecipe.Discover(turn, before); got != "mine" {
		t.Fatalf("discovered %q, want mine", got)
	}
	writeContinueSession(t, sessions, "also-here", workspace)
	if got := continueRecipe.Discover(turn, before); got != "" {
		t.Fatalf("adopted %q from an ambiguous match", got)
	}
}

func TestEveryRecipeIsAKnownHarness(t *testing.T) {
	for harness, recipe := range Recipes() {
		if !harness.IsKnown() || recipe.Harness != harness || recipe.Build == nil {
			t.Errorf("recipe %s is malformed", harness)
		}
	}
	if _, err := RecipeFor(domain.HarnessCodex); err == nil {
		t.Fatal("codex must not resolve a bridge recipe")
	}
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func TestAiderReplyKeepsAQuoteInsideTheReply(t *testing.T) {
	path := filepath.Join(t.TempDir(), "history.md")
	history := "\n# aider chat started at now\n\n> Repo-map: 3 files  \n\n#### quote it  \n\nHe said:\n\n> Quote  \n\nThat is all.\n\n> Tokens: 1k sent  \n"
	if err := os.WriteFile(path, []byte(history), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := aiderReply(path, 0); got != "He said:\n\n> Quote  \n\nThat is all." {
		t.Fatalf("reply = %q", got)
	}
}

func TestUserTurnLineFitsMemcodesLineLimit(t *testing.T) {
	big := strings.Repeat("x", 300<<10)
	history := []transcriptRow{{Role: "user", Text: "standing rules"}}
	for i := 0; i < 8; i++ {
		history = append(history, transcriptRow{Role: "agent", Text: big + strconv.Itoa(i)})
	}
	line, err := userTurnLine(history, "next")
	if err != nil {
		t.Fatal(err)
	}
	text := string(line)
	if len(line) > liveLineLimit || !strings.Contains(text, "standing rules") || !strings.Contains(text, big+"7") ||
		strings.Contains(text, big+"0") || !strings.Contains(text, "earlier turns omitted") || !strings.HasSuffix(text, `next"}}`+"\n") {
		t.Fatalf("line of %d bytes kept the wrong turns", len(line))
	}
	if _, err := userTurnLine(nil, strings.Repeat("y", 2<<20)); err == nil {
		t.Fatal("a prompt over the limit must be refused")
	}
}

func TestCheckVersionRefusesAnOlderProvider(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake provider is a POSIX shell script")
	}
	dir := t.TempDir()
	provider := filepath.Join(dir, "codewhale")
	if err := os.WriteFile(provider, []byte("#!/bin/sh\necho 'codewhale 0.10.1 (abc)'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	plugin := fakePlugin{binary: provider, auth: ports.AgentAuthStatusAuthorized}
	if err := checkVersion(context.Background(), codewhaleRecipe, plugin); err == nil || !strings.Contains(err.Error(), "0.10.4 or newer") {
		t.Fatalf("0.10.1: %v", err)
	}
	if err := os.WriteFile(provider, []byte("#!/bin/sh\necho 'codewhale 0.10.4 (abc)'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := checkVersion(context.Background(), codewhaleRecipe, plugin); err != nil {
		t.Fatalf("0.10.4: %v", err)
	}
}

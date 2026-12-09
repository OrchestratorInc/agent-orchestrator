package bridgeacp

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The argv each recipe builds was checked against the real CLI: every flag
// parsed, and each run stopped only at the provider's own login or API-key
// check (amp 0.0.x, crush, cn, codewhale 0.10.4, mastracode 0.45.0, tau-ai,
// memcode 0.56.24).
func TestRecipeArgv(t *testing.T) {
	state := t.TempDir()
	for _, tt := range []struct {
		harness domain.AgentHarness
		turn    Turn
		want    []string
	}{
		{domain.HarnessAmp, Turn{Prompt: "hi"}, []string{"--no-notifications", "--no-ide", "--stream-json", "-x", "hi"}},
		{domain.HarnessAmp, Turn{Prompt: "hi", NativeID: "T-1", Mode: ports.PermissionModeBypassPermissions, Model: "m"},
			[]string{"threads", "continue", "T-1", "--no-notifications", "--no-ide", "--stream-json", "--dangerously-allow-all", "--model", "m", "-x", "hi"}},
		{domain.HarnessCrush, Turn{Prompt: "hi", Cwd: "/w", StateDir: state, Mode: ports.PermissionModeAuto},
			[]string{"run", "--quiet", "--cwd", "/w", "--data-dir", filepath.Join(state, "crush"), "-y", "--", "hi"}},
		{domain.HarnessCrush, Turn{Prompt: "hi", Cwd: "/w", StateDir: state, NativeID: "x", Mode: ports.PermissionModeBypassPermissions},
			[]string{"run", "--quiet", "--cwd", "/w", "--data-dir", filepath.Join(state, "crush"), "--continue", "-yy", "--", "hi"}},
		{domain.HarnessContinue, Turn{Prompt: "hi", NativeID: "s1", Mode: ports.PermissionModeAuto},
			[]string{"-p", "--format", "json", "--fork", "s1", "--auto", "--", "hi"}},
		{domain.HarnessMemcode, Turn{Prompt: "hi", NativeID: "m1", Mode: ports.PermissionModeBypassPermissions},
			[]string{"run", "--protocol", "stream-json", "--resume", "m1", "--allow-all", "--", "hi"}},
		{domain.HarnessCodewhale, Turn{Prompt: "hi", Mode: ports.PermissionModeAcceptEdits},
			[]string{"exec", "--output-format", "stream-json", "--permission-mode", "accept-edits", "--", "hi"}},
		{domain.HarnessMastraCode, Turn{Prompt: "hi", NativeID: "th"},
			[]string{"--output", "json", "--thread", "th", "--permission-mode", "deny", "--prompt", "hi"}},
		{domain.HarnessTau, Turn{Prompt: "hi", Cwd: "/w", NativeID: "s"},
			[]string{"--print", "--mode", "json", "--cwd", "/w", "--session", "s", "--no-approve", "--", "hi"}},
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
	}
}

func TestAiderKeepsPrivateHistory(t *testing.T) {
	state := t.TempDir()
	got, err := aiderRecipe.Build(Turn{Prompt: "hi", StateDir: state, NativeID: "aider-chat-history", Mode: ports.PermissionModeAuto})
	if err != nil {
		t.Fatal(err)
	}
	args := got.Args
	for _, want := range []string{"--restore-chat-history", "--yes-always", filepath.Join(state, "aider.chat.history.md")} {
		if !contains(args, want) {
			t.Errorf("aider argv %#v lacks %q", args, want)
		}
	}
	if args[len(args)-2] != "--message" || args[len(args)-1] != "hi" {
		t.Errorf("aider argv must end with --message <prompt>: %#v", args)
	}
}

func TestTauMintsSessionID(t *testing.T) {
	got, err := tauRecipe.Build(Turn{Prompt: "hi", Cwd: "/w"})
	if err != nil {
		t.Fatal(err)
	}
	if got.NativeID == "" || !contains(got.Args, "--session-id") || !contains(got.Args, got.NativeID) {
		t.Fatalf("tau first turn = %#v", got)
	}
}

func writeContinueSession(t *testing.T, dir, id, workspace string) {
	t.Helper()
	data := `{"sessionId":"` + id + `","workspaceDirectory":"` + workspace + `","history":[]}`
	if err := os.WriteFile(filepath.Join(dir, id+".json"), []byte(data), 0o600); err != nil {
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

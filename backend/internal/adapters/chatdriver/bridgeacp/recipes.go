package bridgeacp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Turn is everything a recipe needs to run one headless provider turn.
type Turn struct {
	// Prompt is the user's message, with AO's standing instructions already leading the first prompt of a session.
	Prompt string
	// NativeID is the provider session/thread the previous turn reported, or empty on the first turn.
	NativeID string
	// Model is AO's durable model choice; empty keeps the provider default.
	Model string
	// Mode is AO's permission mode for this turn.
	Mode ports.PermissionMode
	// Cwd is the session workspace.
	Cwd string
	// StateDir is a private directory the bridge owns for this AO session.
	StateDir string
	// Env is the provider process environment.
	Env map[string]string
}

// Invocation is one provider process.
type Invocation struct {
	Args []string
	// Env is merged over the session environment.
	Env map[string]string
	// NativeID is an id the bridge minted for the provider; it is kept only once a turn succeeds.
	NativeID string
}

// Recipe describes how one headless CLI runs a Chat turn.
type Recipe struct {
	Harness domain.AgentHarness
	Format  Format
	// Build returns the argv after the provider binary for one turn.
	Build func(Turn) (Invocation, error)
	// Snapshot records provider state before a turn so Discover can tell what the turn wrote.
	Snapshot func(Turn) any
	// Discover finds the provider session id after a successful turn, for CLIs that never print it.
	Discover func(turn Turn, before any) string
}

// Recipes lists every harness the bridge serves.
func Recipes() map[domain.AgentHarness]Recipe {
	return map[domain.AgentHarness]Recipe{
		domain.HarnessAider:      aiderRecipe,
		domain.HarnessAmp:        ampRecipe,
		domain.HarnessCrush:      crushRecipe,
		domain.HarnessContinue:   continueRecipe,
		domain.HarnessMemcode:    memcodeRecipe,
		domain.HarnessCodewhale:  codewhaleRecipe,
		domain.HarnessMastraCode: mastraRecipe,
		domain.HarnessTau:        tauRecipe,
	}
}

// RecipeFor resolves a harness's recipe.
func RecipeFor(harness domain.AgentHarness) (Recipe, error) {
	recipe, ok := Recipes()[harness]
	if !ok {
		return Recipe{}, errors.Errorf("%w: no headless Chat bridge for %s", ports.ErrChatUnsupported, harness)
	}
	return recipe, nil
}

func autonomous(mode ports.PermissionMode) bool {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
		return true
	}
	return false
}

func appendModel(args []string, model string) []string {
	if model = strings.TrimSpace(model); model != "" {
		return append(args, "--model", model)
	}
	return args
}

// Amp: `amp -x <prompt> --stream-json` prints Claude Code-compatible stream-json whose session_id is the Amp thread id; later turns continue it with `amp threads continue <id>`.
var ampRecipe = Recipe{
	Harness: domain.HarnessAmp,
	Format:  FormatJSONLines,
	Build: func(t Turn) (Invocation, error) {
		var args []string
		if t.NativeID != "" {
			args = append(args, "threads", "continue", t.NativeID)
		}
		args = append(args, "--no-notifications", "--no-ide", "--stream-json")
		if autonomous(t.Mode) {
			args = append(args, "--dangerously-allow-all")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "-x", t.Prompt)}, nil
	},
}

// Crush: `crush run` prints plain prose and never the session id, so the bridge gives every AO session a private Crush data directory and continues its most recent session.
var crushRecipe = Recipe{
	Harness: domain.HarnessCrush,
	Format:  FormatText,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"run", "--quiet", "--cwd", t.Cwd, "--data-dir", filepath.Join(t.StateDir, "crush")}
		if t.NativeID != "" {
			args = append(args, "--continue")
		}
		switch ports.NormalizePermissionMode(t.Mode) {
		case ports.PermissionModeAuto:
			args = append(args, "-y")
		case ports.PermissionModeBypassPermissions:
			args = append(args, "-yy")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "--", t.Prompt)}, nil
	},
	Discover: func(Turn, any) string { return "crush-private-data-dir" },
}

// Continue: `cn -p --format json` prints one JSON document.
var continueRecipe = Recipe{
	Harness: domain.HarnessContinue,
	Format:  FormatJSONDocument,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"-p", "--format", "json"}
		if t.NativeID != "" {
			args = append(args, "--fork", t.NativeID)
		}
		if autonomous(t.Mode) {
			args = append(args, "--auto")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "--", t.Prompt)}, nil
	},
	Snapshot: func(t Turn) any { return sessionFileNames(continueSessionDir(t)) },
	Discover: func(t Turn, before any) string {
		seen, _ := before.(map[string]bool)
		return newContinueSession(continueSessionDir(t), seen, t.Cwd)
	},
}

func continueSessionDir(t Turn) string {
	home := strings.TrimSpace(t.Env["CONTINUE_GLOBAL_DIR"])
	if home == "" {
		if userHome, err := os.UserHomeDir(); err == nil {
			home = filepath.Join(userHome, ".continue")
		}
	}
	return filepath.Join(home, "sessions")
}

func sessionFileNames(dir string) map[string]bool {
	names := map[string]bool{}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return names
	}
	for _, entry := range entries {
		names[entry.Name()] = true
	}
	return names
}

// newContinueSession returns the one session this turn created in cwd, or "" when none or several qualify.
func newContinueSession(dir string, before map[string]bool, cwd string) string {
	if before == nil || strings.TrimSpace(cwd) == "" {
		return ""
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	match := ""
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || before[name] || !strings.HasSuffix(name, ".json") || name == "sessions.json" {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		var session struct {
			SessionID          string `json:"sessionId"`
			WorkspaceDirectory string `json:"workspaceDirectory"`
		}
		if json.Unmarshal(data, &session) != nil || session.SessionID != strings.TrimSuffix(name, ".json") ||
			!samePath(session.WorkspaceDirectory, cwd) {
			continue
		}
		if match != "" {
			return ""
		}
		match = session.SessionID
	}
	return match
}

func samePath(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	if errA == nil && errB == nil {
		return ra == rb
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

// Aider has no session id.
var aiderRecipe = Recipe{
	Harness: domain.HarnessAider,
	Format:  FormatText,
	Build: func(t Turn) (Invocation, error) {
		args := []string{
			"--no-pretty", "--no-stream", "--no-fancy-input", "--no-check-update",
			"--no-show-release-notes", "--analytics-disable",
			"--chat-history-file", filepath.Join(t.StateDir, "aider.chat.history.md"),
			"--input-history-file", filepath.Join(t.StateDir, "aider.input.history"),
		}
		if t.NativeID != "" {
			args = append(args, "--restore-chat-history")
		}
		if autonomous(t.Mode) {
			args = append(args, "--yes-always")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "--message", t.Prompt)}, nil
	},
	Discover: func(Turn, any) string { return "aider-chat-history" },
}

// memcode: `memcode run --protocol stream-json` streams JSON events and resumes by session id.
var memcodeRecipe = Recipe{
	Harness: domain.HarnessMemcode,
	Format:  FormatJSONLines,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"run", "--protocol", "stream-json"}
		if t.NativeID != "" {
			args = append(args, "--resume", t.NativeID)
		}
		switch ports.NormalizePermissionMode(t.Mode) {
		case ports.PermissionModeAuto:
			args = append(args, "--auto")
		case ports.PermissionModeBypassPermissions:
			args = append(args, "--allow-all")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "--", t.Prompt)}, nil
	},
}

// Codewhale: `codewhale exec --output-format stream-json` streams JSON events and resumes by session id.
var codewhaleRecipe = Recipe{
	Harness: domain.HarnessCodewhale,
	Format:  FormatJSONLines,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"exec", "--output-format", "stream-json", "--permission-mode", codewhaleMode(t.Mode)}
		if t.NativeID != "" {
			args = append(args, "--resume", t.NativeID)
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "--", t.Prompt)}, nil
	},
}

func codewhaleMode(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAcceptEdits:
		return "accept-edits"
	case ports.PermissionModeAuto:
		return "auto-review"
	case ports.PermissionModeBypassPermissions:
		return "full-access"
	default:
		return "ask"
	}
}

// Mastra Code: headless `--output json` prints one document with the final text and the thread id, which `--thread` resumes.
var mastraRecipe = Recipe{
	Harness: domain.HarnessMastraCode,
	Format:  FormatJSONDocument,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"--output", "json"}
		if t.NativeID != "" {
			args = append(args, "--thread", t.NativeID)
		}
		policy := "deny"
		if autonomous(t.Mode) {
			policy = "auto"
		}
		args = append(args, "--permission-mode", policy)
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "--prompt", t.Prompt)}, nil
	},
}

// Tau: print mode takes an exact session id, so the bridge mints it on the first turn and resumes it afterwards.
var tauRecipe = Recipe{
	Harness: domain.HarnessTau,
	Format:  FormatJSONLines,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"--print", "--mode", "json", "--cwd", t.Cwd}
		id := t.NativeID
		if id == "" {
			id = uuid.NewString()
			args = append(args, "--session-id", id)
		} else {
			args = append(args, "--session", id)
		}
		if autonomous(t.Mode) {
			args = append(args, "--approve")
		} else {
			args = append(args, "--no-approve")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "--", t.Prompt), NativeID: id}, nil
	},
}

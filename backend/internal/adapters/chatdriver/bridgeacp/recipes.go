package bridgeacp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/perplexity"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Turn is everything a recipe needs to run one headless provider turn.
type Turn struct {
	// Prompt is the user's message, with AO's standing instructions already leading the first prompt of a session.
	Prompt string
	// NativeID is the provider session/thread the previous turn reported, or empty on the first turn.
	NativeID string
	// NativeModel is the model NativeID was started with.
	NativeModel string
	// Effort is the reasoning effort for this turn, and NativeEffort the one the provider session was started with.
	Effort, NativeEffort string
	// Device is this computer's current id with the provider, and NativeDevice the one it had when NativeID was last seen on a working device. Empty is unknown.
	Device, NativeDevice string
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
	// PromptFile holds Prompt for CLIs that read it from a file; the bridge removes it after the turn.
	PromptFile string
}

// Invocation is one provider process.
type Invocation struct {
	Args []string
	// Env is merged over the session environment.
	Env map[string]string
	// NativeID is an id the bridge minted for the provider; it is kept once a turn succeeds or Recipe.Exists finds it.
	NativeID string
	// Stdin is written to the provider's stdin. Prompts go here rather than argv, which Windows caps at 8,191 characters for npm shims.
	Stdin string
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
	// Reply returns the assistant's reply from provider state after a successful turn, in place of stdout; "" falls back to stdout.
	Reply func(turn Turn, before any) string
	// Exists reports whether a minted session id was created by a turn that then failed or was cancelled.
	Exists func(turn Turn, id string) bool
	// Live keeps one provider process per Chat session and runs each turn over memcode's stream-json control protocol.
	Live bool
	// MinVersion is the oldest `<provider> --version` the recipe works with; empty accepts any.
	MinVersion string
	// AutoApproves is true when the CLI acts without asking in auto mode as well as bypass.
	AutoApproves bool
	// QuestionExitCode is the exit code of a turn that ended by asking the user something; 0 means none.
	QuestionExitCode int
	// Stop ends provider work that outlives the per-turn process, after a cancelled turn was interrupted.
	Stop func(ctx context.Context, provider, nativeID, cwd string) error
	// Models lists the models and efforts a running Chat can switch to, for recipes whose Build can move a conversation to them.
	Models func(ctx context.Context, provider string) ([]ports.AgentModelInfo, error)
	// Device returns this computer's id with a provider that sends commands to a registered device; "" is unknown,
	// or leaves this turn's prompt alone.
	Device func(ctx context.Context, provider string, turn Turn) string
	// RestateError returns what to show for a provider error the user can fix; "" shows the error as it is.
	RestateError func(providerError string) string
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
		domain.HarnessPerplexity: perplexityRecipe,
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

// Amp: `amp -x --stream-json` reads the prompt from stdin and prints Claude Code-compatible stream-json whose session_id is the Amp thread id; later turns continue it with `amp threads continue <id>`.
var ampRecipe = Recipe{
	Harness:      domain.HarnessAmp,
	Format:       FormatJSONLines,
	AutoApproves: true,
	Build: func(t Turn) (Invocation, error) {
		var args []string
		if t.NativeID != "" {
			args = append(args, "threads", "continue", t.NativeID)
		}
		// `-x` archives the thread it ran on, and an archived thread cannot be
		// continued, so every turn keeps it unarchived for the next one.
		args = append(args, "--no-notifications", "--no-ide", "--stream-json", "--no-archive-after-execute")
		if autonomous(t.Mode) {
			args = append(args, "--dangerously-allow-all")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "-x"), Stdin: t.Prompt}, nil
	},
}

// Crush: `crush run` reads the prompt from stdin, prints plain prose and never the session id, so the bridge gives every AO session a private Crush data directory and continues its most recent session.
// `crush run` approves its own permission requests (nothing can answer them), and 0.98 rejects `-y` beside `run`, so no approval flag is passed.
var crushRecipe = Recipe{
	Harness: domain.HarnessCrush,
	Format:  FormatText,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"run", "--quiet", "--cwd", t.Cwd, "--data-dir", filepath.Join(t.StateDir, "crush")}
		if t.NativeID != "" {
			args = append(args, "--continue")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: args, Stdin: t.Prompt}, nil
	},
	Discover: func(Turn, any) string { return "crush-private-data-dir" },
}

// Continue: `cn -p --silent` reads the prompt from stdin and prints the reply as text; failures go to stderr with a
// non-zero exit. `--format json` is not an output envelope: it tells the model to answer with a JSON object.
// Values use `--flag=value` because cn ignores stdin when a bare word follows -p, and it reads a separate flag value as one.
var continueRecipe = Recipe{
	Harness: domain.HarnessContinue,
	Format:  FormatText,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"-p", "--silent"}
		if t.NativeID != "" {
			args = append(args, "--fork="+t.NativeID)
		}
		if autonomous(t.Mode) {
			args = append(args, "--auto")
		}
		if model := strings.TrimSpace(t.Model); model != "" {
			args = append(args, "--model="+model)
		}
		return Invocation{Args: args, Stdin: t.Prompt}, nil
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

// Aider has no session id: each AO session keeps a private chat-history file, which also holds the reply without Aider's banner and cost lines.
var aiderRecipe = Recipe{
	Harness: domain.HarnessAider,
	Format:  FormatText,
	Build: func(t Turn) (Invocation, error) {
		args := []string{
			"--no-pretty", "--no-stream", "--no-fancy-input", "--no-check-update",
			"--no-show-release-notes", "--no-analytics", "--no-gitignore",
			"--chat-history-file", aiderHistory(t),
			"--input-history-file", filepath.Join(t.StateDir, "aider.input.history"),
		}
		if t.NativeID != "" {
			args = append(args, "--restore-chat-history")
		}
		if autonomous(t.Mode) {
			args = append(args, "--yes-always")
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: append(args, "--message-file", t.PromptFile)}, nil
	},
	Snapshot: func(t Turn) any { return fileSize(aiderHistory(t)) },
	Discover: func(Turn, any) string { return "aider-chat-history" },
	Reply: func(t Turn, before any) string {
		offset, _ := before.(int64)
		return aiderReply(aiderHistory(t), offset)
	},
}

func aiderHistory(t Turn) string { return filepath.Join(t.StateDir, "aider.chat.history.md") }

func fileSize(path string) int64 {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return info.Size()
}

// aiderReply returns the assistant's words from what this turn appended to Aider's chat history. Aider writes the
// user's message as `####` lines before the reply and its notices (repo map, edits, commits, token costs) as `>`
// quotes before or after it, each ending in a two-space Markdown line break. The reply is the span between the
// first and last other lines, so a quote inside the reply is kept.
func aiderReply(path string, offset int64) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = file.Close() }()
	if _, err := file.Seek(offset, io.SeekStart); err != nil {
		return ""
	}
	data, err := io.ReadAll(file)
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	first, last := -1, -1
	for i, line := range lines {
		if strings.TrimSpace(line) == "" || aiderNotice(line) {
			continue
		}
		if first < 0 {
			first = i
		}
		last = i
	}
	if first < 0 {
		return ""
	}
	return strings.TrimSpace(strings.Join(lines[first:last+1], "\n"))
}

func aiderNotice(line string) bool {
	if strings.HasPrefix(line, "# aider chat started at ") {
		return true
	}
	return (strings.HasPrefix(line, ">") || strings.HasPrefix(line, "####")) && strings.HasSuffix(line, "  ")
}

// memcode: `memcode run --protocol stream-json` is a multi-turn control protocol on stdin and stdout that ignores argv prompts and --resume, so the bridge keeps one process per Chat session (see live.go).
var memcodeRecipe = Recipe{
	Harness: domain.HarnessMemcode,
	Live:    true,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"run", "--protocol", "stream-json"}
		switch ports.NormalizePermissionMode(t.Mode) {
		case ports.PermissionModeAuto:
			args = append(args, "--auto")
		case ports.PermissionModeBypassPermissions:
			args = append(args, "--allow-all")
		}
		return Invocation{Args: args}, nil
	},
}

// Codewhale: `codewhale exec --output-format stream-json` reads the prompt from stdin, streams JSON events and resumes the id its session_capture event saved.
// Releases before 0.10.4 have neither stdin prompts nor --permission-mode.
var codewhaleRecipe = Recipe{
	Harness:    domain.HarnessCodewhale,
	Format:     FormatJSONLines,
	MinVersion: "0.10.4",
	Build: func(t Turn) (Invocation, error) {
		args := []string{"exec", "--output-format", "stream-json", "--permission-mode", codewhaleMode(t.Mode)}
		if t.NativeID != "" {
			args = append(args, "--resume", t.NativeID)
		}
		args = appendModel(args, t.Model)
		return Invocation{Args: args, Stdin: t.Prompt}, nil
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

// Mastra Code: headless `--output json --prompt -` reads the prompt from stdin and prints one document with the final text and the thread id, which `--thread` resumes.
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
		return Invocation{Args: append(args, "--prompt", "-"), Stdin: t.Prompt}, nil
	},
}

// Tau: print mode reads the prompt from stdin, prints Pi's JSON events and takes an exact session id, so the bridge mints it on the first turn and resumes it afterwards.
var tauRecipe = Recipe{
	Harness: domain.HarnessTau,
	Format:  FormatPiEvents,
	Exists:  tauSessionExists,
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
		return Invocation{Args: args, NativeID: id, Stdin: t.Prompt}, nil
	},
}

// Perplexity: `computer exec --json` runs a turn on this device. `--resume` keeps the session's model, so another model continues in a fork.
var perplexityRecipe = Recipe{
	Harness:      domain.HarnessPerplexity,
	Format:       FormatPerplexityEvents,
	AutoApproves: true,
	// `perplexity` documents 5 as interaction_required.
	QuestionExitCode: 5,
	Build: func(t Turn) (Invocation, error) {
		args := []string{"computer", "exec", "--json", "--verbose=3", "--on-interaction", "deny"}
		switch {
		case t.NativeID == "":
			args = append(args, "--device", "here", "--no-project", "--cwd", t.Cwd)
			args = appendPerplexityModel(args, t)
		case t.Model != "" && (t.Model != t.NativeModel || t.Effort != t.NativeEffort):
			args = appendPerplexityModel(append(args, "--fork", t.NativeID), t)
		default:
			args = append(args, "--resume", t.NativeID)
		}
		return Invocation{
			Args: append(args, "-"), Stdin: perplexityDeviceNote(t) + t.Prompt,
			// PWD lets StopSession see a run in progress in the same folder.
			Env: map[string]string{"PERPLEXITY_CLI_DISABLE": "update-check,opener", "PWD": t.Cwd},
		}, nil
	},
	Stop:         perplexity.StopSession,
	Models:       perplexity.ListModels,
	Device:       perplexityDevice,
	RestateError: restatePerplexityError,
}

// perplexityDevice skips the turn when the note is due but this message may answer a question, which can be a secret.
func perplexityDevice(ctx context.Context, provider string, turn Turn) string {
	device := perplexity.ConnectedDeviceID(ctx, provider)
	if perplexityNoteDue(turn, device) && !perplexity.NothingPending(ctx, provider, turn.NativeID) {
		return ""
	}
	return device
}

func perplexityNoteDue(t Turn, device string) bool {
	return t.NativeID != "" && device != "" && device != t.NativeDevice
}

// perplexityDeviceNote moves a continued session off a retired device id. A session keeps sending commands to the id
// it started on, which signing out retires; --resume refuses --device, and --fork --device here still used the old
// id when tested on 2026.12.26. Only the agent's own device switch moves it.
func perplexityDeviceNote(t Turn) string {
	if !perplexityNoteDue(t, t.Device) {
		return ""
	}
	return "[Agent Orchestrator] This computer is connected to Perplexity as " + t.Device + ". " +
		"If this session runs in Cloud, or on a device that is still connected, stay there and ignore this note. " +
		"If its device is no longer connected, switch to " + t.Device + " with the folder " + t.Cwd + " before running anything. " +
		"If that switch is not allowed, tell the user that `perplexity device edit --switch-mode automatic` allows it.\n\n"
}

// restatePerplexityError matches the text because this failure has no documented code of its own.
func restatePerplexityError(providerError string) string {
	if !strings.Contains(providerError, "no running connection for this account") {
		return ""
	}
	return "Perplexity is not connected to the computer this session runs on. Signing in is not enough: run perplexity connect in a terminal on that computer, then send your message again."
}

// appendPerplexityModel never sends an effort alone: a fork without --model moves to another mode.
func appendPerplexityModel(args []string, t Turn) []string {
	args = appendModel(args, t.Model)
	if t.Model != "" && t.Effort != "" {
		args = append(args, "--effort", t.Effort)
	}
	return args
}

// tauSessionExists looks the id up in Tau's session indexes: `$TAU_HOME/sessions/index.jsonl` and one per project.
func tauSessionExists(t Turn, id string) bool {
	home := strings.TrimSpace(t.Env["TAU_HOME"])
	if home == "" {
		userHome, err := os.UserHomeDir()
		if err != nil {
			return false
		}
		home = filepath.Join(userHome, ".tau")
	}
	sessions := filepath.Join(home, "sessions")
	indexes, _ := filepath.Glob(filepath.Join(sessions, "*", "index.jsonl"))
	needle := []byte(`"` + id + `"`)
	for _, index := range append([]string{filepath.Join(sessions, "index.jsonl")}, indexes...) {
		if data, err := os.ReadFile(index); err == nil && bytes.Contains(data, needle) {
			return true
		}
	}
	return false
}

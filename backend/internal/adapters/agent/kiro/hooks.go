package kiro

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	// Kiro reads hooks from a workspace-local agent configuration file at
	// .kiro/agents/<name>.json. AO installs its hooks into a dedicated agent
	// file so it never clobbers a user's own agents.
	// See https://kiro.dev/docs/cli/hooks/ and
	// https://kiro.dev/docs/cli/custom-agents/configuration-reference#hooks-field
	kiroHooksDirName  = ".kiro"
	kiroAgentsDirName = "agents"
	kiroAgentFileName = "ao.json"

	// kiroHookCommandPrefix identifies the hook commands AO owns, so install
	// skips duplicates and uninstall recognizes AO entries by prefix without an
	// embedded template to diff against.
	kiroHookCommandPrefix = "ao hooks kiro "

	kiroAgentName        = "ao"
	kiroAgentDescription = "Agent Orchestrator session instructions"
)

// AgentName is the workspace-local custom agent AO installs for Kiro sessions.
// TUI launches select it with `chat --agent`; Chat launches select the same
// agent with `acp --agent`, so both surfaces share AO's standing instructions.
const AgentName = kiroAgentName

// kiroHookFile is the on-disk shape of .kiro/agents/ao.json. It is used by
// tests to decode the written file. Kiro hooks are a map of camelCase event
// name to a flat array of {matcher?, command} entries.
type kiroHookFile struct {
	Name   string                     `json:"name"`
	Prompt *string                    `json:"prompt"`
	Hooks  map[string][]kiroHookEntry `json:"hooks"`
}

type kiroHookEntry struct {
	Matcher string `json:"matcher,omitempty"`
	Command string `json:"command"`
}

// kiroHookSpec describes one hook AO installs, defined in code rather than read
// from an embedded hooks file.
type kiroHookSpec struct {
	// Event is the native Kiro hook event name (camelCase).
	Event string
	// Command is the AO hook command line.
	Command string
}

// kiroManagedHooks is the source of truth for the hooks AO installs. The native
// Kiro events are mapped onto AO hook sub-command names (the trailing word) so
// the CLI hook dispatcher routes them to DeriveActivityState:
//
//	agentSpawn       -> session-start       (ActivityActive)
//	userPromptSubmit -> user-prompt-submit  (ActivityActive)
//	preToolUse       -> pre-tool-use        (ActivityActive: tool traffic is work)
//	stop             -> stop                (ActivityIdle)
//
// PreToolUse maps to pre-tool-use (active), NOT permission-request: it fires
// for every tool invocation including auto-approved/trusted tools, so treating
// it as waiting_input pins ordinary tool use to sticky Input needed. Genuine
// approval dialogs carry no hook of their own and are observed via
// DetectTerminalActivity instead (see activity.go).
var kiroManagedHooks = []kiroHookSpec{
	{Event: "agentSpawn", Command: kiroHookCommandPrefix + "session-start"},
	{Event: "userPromptSubmit", Command: kiroHookCommandPrefix + "user-prompt-submit"},
	{Event: "preToolUse", Command: kiroHookCommandPrefix + "pre-tool-use"},
	{Event: "stop", Command: kiroHookCommandPrefix + "stop"},
}

// kiroLegacyPreToolUseCommand is the pre-fix sub-command installed for the
// preToolUse event. Install strips it so upgraded workspaces stop emitting
// sticky waiting_input; DeriveActivityState also maps it to active as a
// safety net for workspaces that have not been reinstalled yet.
const kiroLegacyPreToolUseCommand = kiroHookCommandPrefix + "permission-request"

// GetAgentHooks installs AO's Kiro hooks into the worktree-local
// .kiro/agents/ao.json file. Existing hook entries are preserved and duplicate
// AO commands are not appended.
func (p *Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.WorkspacePath) == "" {
		return errors.New("kiro.GetAgentHooks: WorkspacePath is required")
	}

	hooksPath := kiroAgentPath(cfg.WorkspacePath)
	topLevel, rawHooks, err := readKiroHooks(hooksPath)
	if err != nil {
		return errors.Errorf("kiro.GetAgentHooks: %w", err)
	}

	for event, specs := range groupKiroHooksByEvent() {
		var existing []kiroHookEntry
		if err := parseKiroHookEvent(rawHooks, event, &existing); err != nil {
			return errors.Errorf("kiro.GetAgentHooks: %w", err)
		}
		existing = removeKiroLegacyPreToolUse(existing, event)
		for _, spec := range specs {
			if !kiroHookCommandExists(existing, spec.Command) {
				existing = append(existing, kiroHookEntry{Command: spec.Command})
			}
		}
		if err := marshalKiroHookEvent(rawHooks, event, existing); err != nil {
			return errors.Errorf("kiro.GetAgentHooks: %w", err)
		}
	}

	prompt, err := kiroInlinePrompt(ctx, cfg.SystemPrompt, cfg.SystemPromptFile)
	if err != nil {
		return errors.Errorf("kiro.GetAgentHooks: %w", err)
	}
	if err := installKiroAgent(ctx, hooksPath, topLevel, rawHooks, prompt, cfg.Config); err != nil {
		return errors.Errorf("kiro.GetAgentHooks: %w", err)
	}
	return nil
}

// PrepareACPAgent installs the workspace-local custom agent selected by
// `kiro-cli acp --agent ao`. Chat sessions call this immediately before launch;
// unlike TUI sessions, they do not run GetAgentHooks during workspace setup.
func PrepareACPAgent(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.WorkspacePath) == "" {
		return errors.New("kiro: workspace path is required for ACP agent")
	}

	agentPath := kiroAgentPath(cfg.WorkspacePath)
	topLevel, rawHooks, err := readKiroHooks(agentPath)
	if err != nil {
		return errors.Errorf("kiro: prepare ACP agent: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// The Terminal UI path writes this same file. Chat picks its model through
	// session/set_model, so keep a model the file already names.
	systemPrompt := cfg.SystemPrompt
	var promptFile string
	if strings.TrimSpace(systemPrompt) == "" {
		systemPrompt = kiroStringField(topLevel, "prompt")
		if strings.HasPrefix(strings.TrimSpace(systemPrompt), "file://") {
			if filepath.IsLocal(cfg.SessionID) && filepath.Base(cfg.SessionID) == cfg.SessionID && filepath.IsAbs(cfg.DataDir) {
				managedPath := filepath.Join(cfg.DataDir, "prompts", cfg.SessionID, "system.md")
				if systemPrompt == "file://"+filepath.ToSlash(managedPath) {
					promptFile = managedPath
				}
			}
			systemPrompt = ""
		}
	}
	prompt, err := kiroInlinePrompt(ctx, systemPrompt, promptFile)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("kiro: prepare ACP agent: %w", err)
	}
	keep := ports.AgentConfig{Model: kiroStringField(topLevel, "model")}
	if err := installKiroAgent(ctx, agentPath, topLevel, rawHooks, prompt, keep); err != nil {
		return errors.Errorf("kiro: prepare ACP agent: %w", err)
	}
	return ctx.Err()
}

// kiroStringField returns a string value from the agent file, or "" when the
// key is absent or not a string.
func kiroStringField(topLevel map[string]json.RawMessage, key string) string {
	var value string
	if raw, ok := topLevel[key]; ok && json.Unmarshal(raw, &value) == nil {
		return value
	}
	return ""
}

// UninstallHooks removes AO's Kiro hooks from the workspace-local
// .kiro/agents/ao.json file, leaving user-defined hooks untouched. A missing
// file is a no-op.
func (p *Plugin) UninstallHooks(ctx context.Context, workspacePath string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(workspacePath) == "" {
		return errors.New("kiro.UninstallHooks: workspacePath is required")
	}

	hooksPath := kiroAgentPath(workspacePath)
	if _, err := os.Stat(hooksPath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	topLevel, rawHooks, err := readKiroHooks(hooksPath)
	if err != nil {
		return errors.Errorf("kiro.UninstallHooks: %w", err)
	}

	for _, event := range kiroManagedEvents() {
		var entries []kiroHookEntry
		if err := parseKiroHookEvent(rawHooks, event, &entries); err != nil {
			return errors.Errorf("kiro.UninstallHooks: %w", err)
		}
		entries = removeKiroManagedHooks(entries)
		if err := marshalKiroHookEvent(rawHooks, event, entries); err != nil {
			return errors.Errorf("kiro.UninstallHooks: %w", err)
		}
	}

	if err := writeKiroHooks(hooksPath, topLevel, rawHooks, "", ports.AgentConfig{}); err != nil {
		return errors.Errorf("kiro.UninstallHooks: %w", err)
	}
	return nil
}

// AreHooksInstalled reports whether any AO Kiro hook is present in the
// workspace-local agent file. A missing file means none are installed.
func (p *Plugin) AreHooksInstalled(ctx context.Context, workspacePath string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if strings.TrimSpace(workspacePath) == "" {
		return false, errors.New("kiro.AreHooksInstalled: workspacePath is required")
	}

	hooksPath := kiroAgentPath(workspacePath)
	if _, err := os.Stat(hooksPath); errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	_, rawHooks, err := readKiroHooks(hooksPath)
	if err != nil {
		return false, errors.Errorf("kiro.AreHooksInstalled: %w", err)
	}

	for _, event := range kiroManagedEvents() {
		var entries []kiroHookEntry
		if err := parseKiroHookEvent(rawHooks, event, &entries); err != nil {
			return false, errors.Errorf("kiro.AreHooksInstalled: %w", err)
		}
		for _, entry := range entries {
			if isKiroManagedHook(entry.Command) {
				return true, nil
			}
		}
	}
	return false, nil
}

func kiroAgentPath(workspacePath string) string {
	return filepath.Join(workspacePath, kiroHooksDirName, kiroAgentsDirName, kiroAgentFileName)
}

// readKiroHooks loads the agent file into a top-level raw map plus the decoded
// "hooks" sub-map, preserving keys AO doesn't manage. A missing or empty file
// yields empty maps.
func readKiroHooks(hooksPath string) (topLevel, rawHooks map[string]json.RawMessage, err error) {
	topLevel = map[string]json.RawMessage{}
	rawHooks = map[string]json.RawMessage{}

	data, err := os.ReadFile(hooksPath) //nolint:gosec // path built from caller-owned workspace dir
	if errors.Is(err, os.ErrNotExist) {
		return topLevel, rawHooks, nil
	}
	if err != nil {
		return nil, nil, errors.Errorf("read %s: %w", hooksPath, err)
	}
	if strings.TrimSpace(string(data)) == "" {
		return topLevel, rawHooks, nil
	}
	if err := json.Unmarshal(data, &topLevel); err != nil {
		return nil, nil, errors.Errorf("parse %s: %w", hooksPath, err)
	}
	if hooksRaw, ok := topLevel["hooks"]; ok {
		if err := json.Unmarshal(hooksRaw, &rawHooks); err != nil {
			return nil, nil, errors.Errorf("parse hooks in %s: %w", hooksPath, err)
		}
	}
	return topLevel, rawHooks, nil
}

// Kiro's V3 engine rejects absolute prompt URIs and confines relative paths to the workspace.
func kiroInlinePrompt(ctx context.Context, prompt, promptFile string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if strings.TrimSpace(prompt) == "" {
		if path := strings.TrimSpace(promptFile); path != "" {
			data, err := os.ReadFile(path) //nolint:gosec // AO-owned system prompt from the workspace hook config
			if err != nil {
				return "", errors.Errorf("read system prompt file: %w", err)
			}
			prompt = string(data)
		}
	}
	if !utf8.ValidString(prompt) {
		return "", errors.New("system prompt must be valid UTF-8")
	}
	return prompt, nil
}

func installKiroAgent(ctx context.Context, path string, topLevel, rawHooks map[string]json.RawMessage, prompt string, cfg ports.AgentConfig) error {
	dir := filepath.Dir(path)
	if err := hookutil.EnsureWorkspaceGitignore(dir, kiroAgentFileName); err != nil {
		return errors.Errorf("gitignore: %w", err)
	}
	if strings.TrimSpace(prompt) != "" {
		worktree, err := isGitWorktree(ctx, dir)
		if err != nil {
			return err
		}
		if worktree {
			cmd := process.CommandContext(ctx, "git", "check-ignore", "--quiet", "--", kiroAgentFileName)
			cmd.Dir = dir
			cmd.Env = workspaceGitEnv()
			if output, err := cmd.CombinedOutput(); err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return errors.Errorf("%s must be untracked and ignored by Git before writing standing instructions", path)
				}
				return errors.Errorf("check Git exclusion for %s: %w: %s", path, err, strings.TrimSpace(string(output)))
			}
		}
	}
	return writeKiroHooks(path, topLevel, rawHooks, prompt, cfg)
}

func isGitWorktree(ctx context.Context, dir string) (bool, error) {
	for current := filepath.Clean(dir); ; current = filepath.Dir(current) {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if info, err := os.Stat(filepath.Join(current, ".git")); err == nil {
			if info.IsDir() {
				return true, nil
			}
			data, err := os.ReadFile(filepath.Join(current, ".git"))
			if err != nil {
				return false, err
			}
			text, found := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir:")
			return found && strings.TrimSpace(text) != "", nil
		}
		if filepath.Dir(current) == current {
			return false, nil
		}
	}
}

func workspaceGitEnv() []string {
	return slices.DeleteFunc(os.Environ(), func(kv string) bool {
		name, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(name) {
		case "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
			"GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
			"GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_NAMESPACE":
			return true
		}
		return false
	})
}

// writeKiroHooks folds rawHooks back into topLevel and writes the file. An
// empty hooks map drops the "hooks" key entirely.
func writeKiroHooks(hooksPath string, topLevel, rawHooks map[string]json.RawMessage, systemPrompt string, agentConfig ports.AgentConfig) error {
	if err := setKiroAgentDefaults(topLevel, systemPrompt, agentConfig); err != nil {
		return err
	}

	if len(rawHooks) == 0 {
		delete(topLevel, "hooks")
	} else {
		hooksJSON, err := json.Marshal(rawHooks)
		if err != nil {
			return errors.Errorf("encode hooks: %w", err)
		}
		topLevel["hooks"] = hooksJSON
	}

	if err := os.MkdirAll(filepath.Dir(hooksPath), 0o750); err != nil {
		return errors.Errorf("create hook dir: %w", err)
	}
	data, err := json.MarshalIndent(topLevel, "", "  ")
	if err != nil {
		return errors.Errorf("encode %s: %w", hooksPath, err)
	}
	data = append(data, '\n')
	if err := hookutil.AtomicWriteFile(hooksPath, data, 0o600); err != nil {
		return errors.Errorf("write %s: %w", hooksPath, err)
	}
	return nil
}

func setKiroAgentDefaults(topLevel map[string]json.RawMessage, systemPrompt string, agentConfig ports.AgentConfig) error {
	defaults := map[string]any{
		"name":           kiroAgentName,
		"description":    kiroAgentDescription,
		"prompt":         nil,
		"mcpServers":     map[string]any{},
		"tools":          []string{"*"},
		"toolAliases":    map[string]any{},
		"allowedTools":   []any{},
		"resources":      []any{},
		"toolsSettings":  map[string]any{},
		"includeMcpJson": true,
	}
	if strings.TrimSpace(systemPrompt) != "" {
		defaults["prompt"] = systemPrompt
	}
	if model := strings.TrimSpace(agentConfig.Model); model != "" {
		defaults["model"] = model
	} else {
		delete(topLevel, "model")
	}

	for key, value := range defaults {
		managedKey := key == "name" || key == "prompt" || key == "model"
		if !managedKey {
			if _, ok := topLevel[key]; ok {
				continue
			}
		}
		data, err := json.Marshal(value)
		if err != nil {
			return errors.Errorf("encode agent %s: %w", key, err)
		}
		topLevel[key] = data
	}
	return nil
}

// groupKiroHooksByEvent groups the managed hook specs by their Kiro event so
// each event's array is rewritten once.
func groupKiroHooksByEvent() map[string][]kiroHookSpec {
	byEvent := map[string][]kiroHookSpec{}
	for _, spec := range kiroManagedHooks {
		byEvent[spec.Event] = append(byEvent[spec.Event], spec)
	}
	return byEvent
}

// kiroManagedEvents returns the distinct Kiro events AO manages, in the order
// they first appear in kiroManagedHooks.
func kiroManagedEvents() []string {
	seen := map[string]bool{}
	events := make([]string, 0, len(kiroManagedHooks))
	for _, spec := range kiroManagedHooks {
		if !seen[spec.Event] {
			seen[spec.Event] = true
			events = append(events, spec.Event)
		}
	}
	return events
}

func isKiroManagedHook(command string) bool {
	return strings.HasPrefix(command, kiroHookCommandPrefix)
}

// removeKiroLegacyPreToolUse drops the pre-fix permission-request entry from
// the preToolUse event so upgraded workspaces stop emitting sticky
// waiting_input. Other events are untouched, and user-authored entries are
// never touched (the legacy command carries the AO prefix by construction).
func removeKiroLegacyPreToolUse(entries []kiroHookEntry, event string) []kiroHookEntry {
	if event != "preToolUse" {
		return entries
	}
	kept := make([]kiroHookEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.Command == kiroLegacyPreToolUseCommand {
			continue
		}
		kept = append(kept, entry)
	}
	return kept
}

// removeKiroManagedHooks strips AO hook entries from an event's array.
func removeKiroManagedHooks(entries []kiroHookEntry) []kiroHookEntry {
	kept := make([]kiroHookEntry, 0, len(entries))
	for _, entry := range entries {
		if !isKiroManagedHook(entry.Command) {
			kept = append(kept, entry)
		}
	}
	return kept
}

func parseKiroHookEvent(rawHooks map[string]json.RawMessage, event string, target *[]kiroHookEntry) error {
	data, ok := rawHooks[event]
	if !ok {
		return nil
	}
	if err := json.Unmarshal(data, target); err != nil {
		return errors.Errorf("parse %s hooks: %w", event, err)
	}
	return nil
}

func marshalKiroHookEvent(rawHooks map[string]json.RawMessage, event string, entries []kiroHookEntry) error {
	if len(entries) == 0 {
		delete(rawHooks, event)
		return nil
	}
	data, err := json.Marshal(entries)
	if err != nil {
		return errors.Errorf("encode %s hooks: %w", event, err)
	}
	rawHooks[event] = data
	return nil
}

func kiroHookCommandExists(entries []kiroHookEntry, command string) bool {
	for _, entry := range entries {
		if entry.Command == command {
			return true
		}
	}
	return false
}

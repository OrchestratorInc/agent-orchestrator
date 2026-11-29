package kiro

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
	topLevel, rawHooks, kept, err := readKiroHooks(hooksPath)
	if err != nil {
		return fmt.Errorf("kiro.GetAgentHooks: %w", err)
	}
	engine := p.workspaceEngine(ctx)

	for event, specs := range groupKiroHooksByEvent() {
		var existing []kiroHookEntry
		if err := parseKiroHookEvent(rawHooks, event, &existing); err != nil {
			return fmt.Errorf("kiro.GetAgentHooks: %w", err)
		}
		existing = removeKiroLegacyPreToolUse(existing, event)
		for _, spec := range specs {
			if !kiroHookCommandExists(existing, spec.Command) {
				existing = append(existing, kiroHookEntry{Command: spec.Command})
			}
		}
		if err := marshalKiroHookEvent(rawHooks, event, existing); err != nil {
			return fmt.Errorf("kiro.GetAgentHooks: %w", err)
		}
	}

	if strings.TrimSpace(cfg.SystemPrompt) != "" && strings.TrimSpace(cfg.SystemPromptFile) == "" {
		return fmt.Errorf("kiro.GetAgentHooks: %w", errors.New("kiro: system prompt file required to build agent config"))
	}
	if err := writeKiroHooks(hooksPath, topLevel, rawHooks, kept, "", cfg.SystemPromptFile, cfg.Config, &engine); err != nil {
		return fmt.Errorf("kiro.GetAgentHooks: %w", err)
	}
	// Kiro V3 backs a V2-format agent up to ao.json.bak before rewriting it.
	if err := hookutil.EnsureWorkspaceGitignore(filepath.Dir(hooksPath), kiroAgentFileName, kiroAgentFileName+".bak*"); err != nil {
		return fmt.Errorf("kiro.GetAgentHooks: gitignore: %w", err)
	}
	return nil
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
	topLevel, rawHooks, kept, err := readKiroHooks(hooksPath)
	if err != nil {
		return fmt.Errorf("kiro.UninstallHooks: %w", err)
	}

	for _, event := range kiroManagedEvents() {
		var entries []kiroHookEntry
		if err := parseKiroHookEvent(rawHooks, event, &entries); err != nil {
			return fmt.Errorf("kiro.UninstallHooks: %w", err)
		}
		entries = removeKiroManagedHooks(entries)
		if err := marshalKiroHookEvent(rawHooks, event, entries); err != nil {
			return fmt.Errorf("kiro.UninstallHooks: %w", err)
		}
	}

	if err := writeKiroHooks(hooksPath, topLevel, rawHooks, kept, "", "", ports.AgentConfig{}, nil); err != nil {
		return fmt.Errorf("kiro.UninstallHooks: %w", err)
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
	_, rawHooks, _, err := readKiroHooks(hooksPath)
	if err != nil {
		return false, fmt.Errorf("kiro.AreHooksInstalled: %w", err)
	}

	for _, event := range kiroManagedEvents() {
		var entries []kiroHookEntry
		if err := parseKiroHookEvent(rawHooks, event, &entries); err != nil {
			return false, fmt.Errorf("kiro.AreHooksInstalled: %w", err)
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

// kiroKeptHooks are the entries of an array-form hooks list that AO does not
// own, kept verbatim: another tool's or the user's hooks, including kinds the
// object form cannot hold, such as agent actions.
type kiroKeptHooks struct {
	// Array reports that the file's hooks were in Kiro V3's array form.
	Array   bool
	Entries []json.RawMessage
}

// readKiroHooks loads the agent file into a top-level raw map plus the decoded
// "hooks" sub-map, preserving keys AO doesn't manage. A missing or empty file
// yields empty maps. Hooks may be in Kiro V3's array form, which V3 writes when
// it upgrades a V2-format file in place: AO's own command hooks are read into
// the object map, and every other entry is returned in kept, unchanged.
func readKiroHooks(hooksPath string) (topLevel, rawHooks map[string]json.RawMessage, kept kiroKeptHooks, err error) {
	topLevel = map[string]json.RawMessage{}
	rawHooks = map[string]json.RawMessage{}

	data, err := os.ReadFile(hooksPath) //nolint:gosec // path built from caller-owned workspace dir
	if errors.Is(err, os.ErrNotExist) {
		return topLevel, rawHooks, kept, nil
	}
	if err != nil {
		return nil, nil, kept, fmt.Errorf("read %s: %w", hooksPath, err)
	}
	if strings.TrimSpace(string(data)) == "" {
		return topLevel, rawHooks, kept, nil
	}
	if err := json.Unmarshal(data, &topLevel); err != nil {
		return nil, nil, kept, fmt.Errorf("parse %s: %w", hooksPath, err)
	}
	if hooksRaw, ok := topLevel["hooks"]; ok {
		if trimmed := strings.TrimSpace(string(hooksRaw)); strings.HasPrefix(trimmed, "[") {
			kept.Array = true
			rawHooks, kept.Entries, err = splitKiroArrayHooks(hooksRaw)
		} else if trimmed != "null" {
			err = json.Unmarshal(hooksRaw, &rawHooks)
		}
		if err != nil {
			return nil, nil, kept, fmt.Errorf("parse hooks in %s: %w", hooksPath, err)
		}
	}
	return topLevel, rawHooks, kept, nil
}

// kiroV3Hook is one entry of Kiro V3's array-form hooks.
type kiroV3Hook struct {
	Name    string `json:"name,omitempty"`
	Trigger string `json:"trigger"`
	Matcher string `json:"matcher,omitempty"`
	Action  struct {
		Type    string `json:"type"`
		Command string `json:"command,omitempty"`
	} `json:"action"`
}

// kiroV2HookEvents maps V3 trigger names and their accepted aliases onto the
// camelCase events of the object form.
var kiroV2HookEvents = map[string]string{
	"sessionstart": "agentSpawn", "agentspawn": "agentSpawn",
	"userpromptsubmit": "userPromptSubmit",
	"pretooluse":       "preToolUse",
	"posttooluse":      "postToolUse",
	"stop":             "stop",
}

// kiroObjectHook returns the object-form event and entry for a V3 command
// hook, or ok=false when the object form cannot hold it.
func kiroObjectHook(hook kiroV3Hook) (event string, entry kiroHookEntry, ok bool) {
	event, ok = kiroV2HookEvents[strings.ToLower(strings.TrimSpace(hook.Trigger))]
	command := strings.TrimSpace(hook.Action.Command)
	if !ok || command == "" || (hook.Action.Type != "" && hook.Action.Type != "command") {
		return "", kiroHookEntry{}, false
	}
	return event, kiroHookEntry{Matcher: hook.Matcher, Command: command}, true
}

// splitKiroArrayHooks reads AO's own command hooks out of array-form hooks
// into the object map and returns every other entry verbatim.
func splitKiroArrayHooks(raw json.RawMessage) (map[string]json.RawMessage, []json.RawMessage, error) {
	var entries []json.RawMessage
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, nil, err
	}
	byEvent := map[string][]kiroHookEntry{}
	var kept []json.RawMessage
	for _, rawEntry := range entries {
		var hook kiroV3Hook
		if err := json.Unmarshal(rawEntry, &hook); err != nil {
			return nil, nil, err
		}
		if event, entry, ok := kiroObjectHook(hook); ok && isKiroManagedHook(entry.Command) {
			byEvent[event] = append(byEvent[event], entry)
			continue
		}
		kept = append(kept, rawEntry)
	}
	out := make(map[string]json.RawMessage, len(byEvent))
	for event, list := range byEvent {
		data, err := json.Marshal(list)
		if err != nil {
			return nil, nil, err
		}
		out[event] = data
	}
	return out, kept, nil
}

// kiroHooksJSON encodes the hooks in the form the engine runs. V3 gets the
// array form, with kept entries written back unchanged. V2 only reads the
// object form, so kept command hooks join their events there, and entries
// the object form cannot hold (agent actions, V3-only triggers) are left
// out: V2 cannot run them. A nil engine keeps the form the file had.
func kiroHooksJSON(rawHooks map[string]json.RawMessage, kept kiroKeptHooks, engine *kiroEngineInfo) (json.RawMessage, error) {
	array := kept.Array
	if engine != nil {
		array = engine.Engine == kiroEngineV3
	}
	events := make([]string, 0, len(rawHooks))
	for event := range rawHooks {
		events = append(events, event)
	}
	sort.Strings(events)
	if !array {
		merged := make(map[string][]kiroHookEntry, len(rawHooks))
		for _, event := range events {
			var entries []kiroHookEntry
			if err := json.Unmarshal(rawHooks[event], &entries); err != nil {
				return nil, fmt.Errorf("parse %s hooks: %w", event, err)
			}
			merged[event] = entries
		}
		for _, rawEntry := range kept.Entries {
			var hook kiroV3Hook
			if json.Unmarshal(rawEntry, &hook) != nil {
				continue
			}
			if event, entry, ok := kiroObjectHook(hook); ok && !kiroHookCommandExists(merged[event], entry.Command) {
				merged[event] = append(merged[event], entry)
			}
		}
		if len(merged) == 0 {
			return nil, nil
		}
		return json.Marshal(merged)
	}
	var out []json.RawMessage
	for _, event := range events {
		var entries []kiroHookEntry
		if err := json.Unmarshal(rawHooks[event], &entries); err != nil {
			return nil, fmt.Errorf("parse %s hooks: %w", event, err)
		}
		for i, entry := range entries {
			hook := kiroV3Hook{Name: fmt.Sprintf("%s-%d", event, i), Trigger: event, Matcher: entry.Matcher}
			if isKiroManagedHook(entry.Command) {
				hook.Name = "ao-" + strings.TrimPrefix(entry.Command, kiroHookCommandPrefix)
			}
			hook.Action.Type, hook.Action.Command = "command", entry.Command
			data, err := json.Marshal(hook)
			if err != nil {
				return nil, err
			}
			out = append(out, data)
		}
	}
	out = append(out, kept.Entries...)
	if len(out) == 0 {
		return nil, nil
	}
	return json.Marshal(out)
}

// writeKiroHooks folds rawHooks and kept back into topLevel, in the form the
// engine runs, and writes the file. No hooks drops the "hooks" key entirely.
// A nil engine leaves the engine-specific keys and the hooks form as they are.
func writeKiroHooks(hooksPath string, topLevel, rawHooks map[string]json.RawMessage, kept kiroKeptHooks, systemPrompt, systemPromptFile string, agentConfig ports.AgentConfig, engine *kiroEngineInfo) error {
	if err := setKiroAgentDefaults(topLevel, systemPrompt, systemPromptFile, agentConfig, engine); err != nil {
		return err
	}

	hooksJSON, err := kiroHooksJSON(rawHooks, kept, engine)
	if err != nil {
		return fmt.Errorf("encode hooks: %w", err)
	}
	if hooksJSON == nil {
		delete(topLevel, "hooks")
	} else {
		topLevel["hooks"] = hooksJSON
	}

	if err := os.MkdirAll(filepath.Dir(hooksPath), 0o750); err != nil {
		return fmt.Errorf("create hook dir: %w", err)
	}
	data, err := json.MarshalIndent(topLevel, "", "  ")
	if err != nil {
		return fmt.Errorf("encode %s: %w", hooksPath, err)
	}
	data = append(data, '\n')
	if err := hookutil.AtomicWriteFile(hooksPath, data, 0o600); err != nil {
		return fmt.Errorf("write %s: %w", hooksPath, err)
	}
	return nil
}

func setKiroAgentDefaults(topLevel map[string]json.RawMessage, systemPrompt, systemPromptFile string, agentConfig ports.AgentConfig, engine *kiroEngineInfo) error {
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
	} else if promptFile := strings.TrimSpace(systemPromptFile); promptFile != "" {
		// The agent file carries the prompt text. Current Kiro CLIs (2.37.1 at
		// least) refuse an absolute file:// prompt ("Absolute file:// URIs are
		// not allowed in agent prompts") and a relative one that leaves the
		// workspace ("file:// URI escapes containment boundary"), and then
		// refuse the whole agent. AO's prompt file lives in its data directory,
		// outside the workspace, so no file:// reference can reach it.
		body, err := os.ReadFile(promptFile) //nolint:gosec // AO-owned prompt path
		if err != nil {
			return fmt.Errorf("read system prompt file: %w", err)
		}
		defaults["prompt"] = string(body)
	}
	if model := strings.TrimSpace(agentConfig.Model); model != "" {
		defaults["model"] = model
	} else {
		delete(topLevel, "model")
	}

	if engine != nil {
		// Kiro writes this marker when it upgrades a V2 file. AO owns the file
		// and writes the format the engine reads, so the marker goes.
		delete(topLevel, "kiroUpgrade")
		if engine.Engine == kiroEngineV3 {
			defaults["permissions"] = map[string]any{"rules": kiroPermissions(agentConfig.Permissions)}
			// V3 skips a file with allowedTools until it is upgraded unless
			// permissions are present, and ignores toolsSettings and toolAliases.
			// allowedTools is AO's own (V2 auto and bypass write ["*"]), so a
			// value left by a V2 launch must not outlive a switch to V3. AO's
			// empty defaults for the other two are not written either.
			delete(defaults, "allowedTools")
			delete(topLevel, "allowedTools")
			for _, key := range []string{"toolsSettings", "toolAliases"} {
				delete(defaults, key)
				if value, ok := topLevel[key]; ok && isEmptyJSONValue(value) {
					delete(topLevel, key)
				}
			}
		} else {
			// V2 refuses an agent file with a permissions block at all.
			delete(topLevel, "permissions")
			// Auto and bypass approve every tool through the file rather than
			// --trust-all-tools, which opens a confirmation whose default exits.
			defaults["allowedTools"] = kiroV2AllowedTools(agentConfig.Permissions)
		}
	}

	for key, value := range defaults {
		managedKey := key == "name" || key == "prompt" || key == "model" || key == "permissions" ||
			(key == "allowedTools" && engine != nil && engine.Engine == kiroEngineV2)
		if !managedKey {
			if _, ok := topLevel[key]; ok {
				continue
			}
		}
		data, err := json.Marshal(value)
		if err != nil {
			return fmt.Errorf("encode agent %s: %w", key, err)
		}
		topLevel[key] = data
	}
	return nil
}

// kiroPermissions maps AO's approval mode onto Kiro V3 permission rules, the
// counterpart of V2's trust flags. An empty list leaves every decision to
// Kiro's own rules and prompts. Kiro's built-in asks (for example writes under
// .git or .kiro/agents) and any deny rule still win over an allow here.
func kiroPermissions(mode ports.PermissionMode) []map[string]string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAcceptEdits:
		return []map[string]string{
			{"capability": "fs_read", "effect": "allow"},
			{"capability": "fs_write", "effect": "allow"},
		}
	case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
		return []map[string]string{{"capability": "all", "effect": "allow"}}
	default:
		return []map[string]string{}
	}
}

// kiroV2AllowedTools is the V2 agent file's allowedTools for AO's approval
// mode: every tool for auto and bypass, none otherwise. V2 accept-edits uses
// --trust-tools=fs_read,fs_write at launch.
func kiroV2AllowedTools(mode ports.PermissionMode) []string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
		return []string{"*"}
	default:
		return []string{}
	}
}

func isEmptyJSONValue(raw json.RawMessage) bool {
	switch strings.TrimSpace(string(raw)) {
	case "[]", "{}", "null", `""`:
		return true
	}
	return false
}

// workspaceEngine reports the chat engine the installed Kiro starts. Without
// a resolvable binary the launch fails anyway; V2 keeps the file as it was.
func (p *Plugin) workspaceEngine(ctx context.Context) kiroEngineInfo {
	binary, err := p.kiroBinary(ctx)
	if err != nil {
		return kiroEngineInfo{}
	}
	return p.engine(ctx, binary)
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
		return fmt.Errorf("parse %s hooks: %w", event, err)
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
		return fmt.Errorf("encode %s hooks: %w", event, err)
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

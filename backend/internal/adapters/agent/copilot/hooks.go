package copilot

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	// copilotHooksDir is the repository-scope hooks directory Copilot CLI reads
	// (.github/hooks/*.json). AO writes a single dedicated file there so it never
	// disturbs other hook files the user or repo may ship.
	copilotHooksDir      = ".github/hooks"
	copilotHooksFileName = "ao.json"

	copilotAgentsDir          = ".github/agents"
	copilotAgentExcludeHeader = "# agent-orchestrator Copilot session files"
	// copilotAgentExcludePattern is one stable glob covering every per-session
	// profile (copilotAgentName always yields "ao-<name>"), so .git/info/exclude
	// stays a single line instead of growing by one entry per session.
	// Trade-off: it also hides any user-authored, untracked
	// .github/agents/ao-*.agent.md from `git status` and `git add .`. The "ao-"
	// prefix is treated as reserved for AO; users who want their own profile
	// tracked should pick a different name or `git add -f` it.
	copilotAgentExcludePattern = "/.github/agents/ao-*.agent.md"
	copilotAgentExcludePrefix  = "/.github/agents/ao-"
	copilotAgentExcludeSuffix  = ".agent.md"

	// copilotHooksVersion is the schema version of the hooks file (Copilot uses 1).
	copilotHooksVersion = 1

	// copilotHookCommandPrefix identifies the hook commands AO owns, so install
	// skips duplicates and uninstall recognizes AO entries by prefix without an
	// embedded template to diff against. The CLI dispatcher routes
	// `ao hooks copilot <event>` to DeriveActivityState.
	copilotHookCommandPrefix = "ao hooks copilot "
	copilotHookTimeoutSec    = 30
)

// copilotHookFile is the on-disk shape of .github/hooks/ao.json. AO owns this
// dedicated file outright, so it only models the keys it manages (version,
// disableAllHooks, hooks); user-defined hooks live in their own .github/hooks/*
// files and are never touched.
type copilotHookFile struct {
	Version         int                           `json:"version"`
	DisableAllHooks *bool                         `json:"disableAllHooks,omitempty"`
	Hooks           map[string][]copilotHookEntry `json:"hooks"`
}

// copilotHookEntry is one hook command. Copilot entries carry separate bash and
// powershell command strings (both required for cross-platform), a type, an
// optional working dir, and a timeout in seconds.
type copilotHookEntry struct {
	Type       string `json:"type"`
	Bash       string `json:"bash,omitempty"`
	Powershell string `json:"powershell,omitempty"`
	Cwd        string `json:"cwd,omitempty"`
	TimeoutSec int    `json:"timeoutSec,omitempty"`
}

// copilotHookSpec describes one hook AO installs, defined in code rather than
// read from an embedded settings file.
type copilotHookSpec struct {
	// Event is the native Copilot camelCase event name (sessionStart, ...).
	Event string
	// Command is the AO sub-command suffix (session-start, ...). It is appended
	// to copilotHookCommandPrefix to form both the bash and powershell command,
	// and is the value DeriveActivityState switches on.
	Command string
}

// copilotManagedHooks is the source of truth for the hooks AO installs. The AO
// sub-command names are what DeriveActivityState (activity.go) switches on.
//
// Native event names use Copilot's camelCase form, from
// https://docs.github.com/en/copilot/reference/hooks-reference. preToolUse
// fires before every tool call, approved or not, so it is tool traffic
// (active). A call that needs the user's decision is reported twice:
//   - permissionRequest (1.0.16+) names the tool but fires before Copilot's
//     rules engine, so also for calls that are then approved without a prompt.
//     It is installed as permission-pending, which changes no state and lets
//     lifecycle remember the tool's name.
//   - notification (1.0.18+) with notification_type permission_prompt fires
//     only when the prompt is shown, but names no tool. It reads blocked, and
//     lifecycle attributes the block to the pending tool, so that tool's
//     postToolUse or postToolUseFailure lifts it.
//
// Older versions ignore events they do not know; their dialogs are read from
// the rendered screen (DetectTerminalActivity). agentStop ends the turn (idle).
//
// permissionRequest hooks can approve or deny by printing a decision, so no
// `ao hooks copilot` command may write to stdout.
var copilotManagedHooks = []copilotHookSpec{
	{Event: "sessionStart", Command: "session-start"},
	{Event: "userPromptSubmitted", Command: "user-prompt-submit"},
	{Event: "preToolUse", Command: "pre-tool-use"},
	{Event: "permissionRequest", Command: "permission-pending"},
	{Event: "notification", Command: "notification"},
	{Event: "postToolUse", Command: "post-tool-use"},
	{Event: "postToolUseFailure", Command: "post-tool-use-failure"},
	{Event: "agentStop", Command: "stop"},
}

// InstallAgentProfile installs only AO's per-session Copilot custom-agent
// profile. Reviewers use this directly because their lifecycle is owned by the
// review launcher, not the worker activity hooks.
func (p *Plugin) InstallAgentProfile(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.WorkspacePath) == "" {
		return errors.New("copilot.InstallAgentProfile: WorkspacePath is required")
	}
	if err := installCopilotAgent(cfg.WorkspacePath, cfg.SessionID, cfg.SystemPrompt, cfg.SystemPromptFile); err != nil {
		return errors.Errorf("copilot.InstallAgentProfile: %w", err)
	}
	return nil
}

// GetAgentHooks installs AO's Copilot workspace integration:
//   - .github/agents/ao-<session>.agent.md for an explicit per-session role.
//   - .github/hooks/ao.json for normalized activity-state signals.
//
// The launch command selects that profile with --agent=ao-<session>. Avoid
// writing a repository-root AGENTS.md here so AO does not compete with
// project-owned instructions.
func (p *Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := p.InstallAgentProfile(ctx, cfg); err != nil {
		return errors.Errorf("copilot.GetAgentHooks: %w", err)
	}
	if err := installCopilotHooks(cfg.WorkspacePath); err != nil {
		return errors.Errorf("copilot.GetAgentHooks: %w", err)
	}
	return nil
}

// PrepareSwitchTarget trusts the workspace before a terminal switch hands
// Copilot its note: nobody is at the terminal to answer the "Confirm folder
// trust" dialog that would otherwise hold it. A new task leaves that question
// to the user, so the user's config is written only here. It is best-effort: a
// config AO cannot write leaves Copilot to ask.
func (p *Plugin) PrepareSwitchTarget(ctx context.Context, workspacePath string) {
	_ = EnsureWorkspaceTrusted(ctx, workspacePath)
}

func installCopilotHooks(workspacePath string) error {
	hooksPath := copilotHooksPath(workspacePath)
	file, err := readCopilotHooks(hooksPath)
	if err != nil {
		return err
	}

	if file.Hooks == nil {
		file.Hooks = map[string][]copilotHookEntry{}
	}
	pruneRetiredCopilotHooks(file.Hooks)
	for _, spec := range copilotManagedHooks {
		command := copilotHookCommandPrefix + spec.Command
		if copilotHookCommandExists(file.Hooks[spec.Event], command) {
			continue
		}
		file.Hooks[spec.Event] = append(file.Hooks[spec.Event], copilotHookEntry{
			Type:       "command",
			Bash:       command,
			Powershell: command,
			TimeoutSec: copilotHookTimeoutSec,
		})
	}

	if err := writeCopilotHooks(hooksPath, file); err != nil {
		return err
	}
	if err := hookutil.EnsureWorkspaceGitignore(filepath.Dir(hooksPath), copilotHooksFileName); err != nil {
		return errors.Errorf("gitignore: %w", err)
	}
	return nil
}

func installCopilotAgent(workspacePath, sessionID, inlinePrompt, promptFile string) error {
	systemPrompt, err := copilotSystemPromptText(inlinePrompt, promptFile)
	if err != nil {
		return err
	}
	agentName := copilotAgentName(workspacePath, sessionID, inlinePrompt, promptFile)
	if systemPrompt == "" || agentName == "" {
		return nil
	}
	agentPath := copilotAgentPath(workspacePath, agentName)
	existing, err := os.ReadFile(agentPath) //nolint:gosec // path built from caller-owned workspace dir
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("read %s: %w", agentPath, err)
	}
	if err == nil && !strings.Contains(string(existing), hookutil.CopilotAgentProfileSentinel) {
		return errors.Errorf("refusing to overwrite non-AO agent profile at %s", agentPath)
	}
	if err := os.MkdirAll(filepath.Dir(agentPath), 0o750); err != nil {
		return errors.Errorf("create %s: %w", filepath.Dir(agentPath), err)
	}
	body := copilotAgentProfile(agentName, sessionID, systemPrompt)
	if err := hookutil.AtomicWriteFile(agentPath, []byte(body), 0o600); err != nil {
		return errors.Errorf("write %s: %w", agentPath, err)
	}
	if err := ignoreCopilotPath(workspacePath, copilotAgentExcludePattern); err != nil {
		return errors.Errorf("git exclude: %w", err)
	}
	return nil
}

func copilotAgentProfile(agentName, sessionID, systemPrompt string) string {
	return "---\n" +
		"name: " + agentName + "\n" +
		"description: Orchestrator role profile for session " + strings.TrimSpace(sessionID) + ". Use for all work in this session.\n" +
		"target: github-copilot\n" +
		"---\n\n" +
		hookutil.CopilotAgentProfileSentinel + "\n\n" +
		strings.TrimRight(systemPrompt, "\n") + "\n"
}

func ignoreCopilotPath(workspacePath, pattern string) error {
	gitDir, err := workspaceGitCommonDir(workspacePath)
	if err != nil {
		return err
	}
	if strings.TrimSpace(gitDir) == "" {
		return nil
	}
	excludePath := filepath.Join(gitDir, "info", "exclude")
	data, err := os.ReadFile(excludePath) //nolint:gosec // path derived from the workspace .git metadata
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("read %s: %w", excludePath, err)
	}
	pattern = strings.TrimSpace(pattern)
	if pattern == "" {
		return nil
	}
	body := normalizeCopilotExcludes(string(data), pattern)
	if body == string(data) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(excludePath), 0o750); err != nil {
		return errors.Errorf("create %s: %w", filepath.Dir(excludePath), err)
	}
	if err := hookutil.AtomicWriteFile(excludePath, []byte(body), 0o600); err != nil {
		return errors.Errorf("write %s: %w", excludePath, err)
	}
	return nil
}

// normalizeCopilotExcludes collapses AO's Copilot exclude entries (legacy
// per-session pairs and duplicate glob copies) into one header+glob block.
//
// Git applies the last matching exclude rule, so the consolidated block takes
// the position of the last AO entry: any file an AO entry ignored before stays
// ignored, even when a user negation (e.g. "!/.github/agents/*.agent.md") sits
// between AO entries.
//
// Lines are compared without their terminator so CRLF files match too; every
// kept line, including a reused AO block, retains its original line ending so
// an already-normalized file round-trips byte-for-byte.
func normalizeCopilotExcludes(data, pattern string) string {
	lines := strings.SplitAfter(data, "\n")
	newline := "\n"
	if strings.Contains(data, "\r\n") {
		newline = "\r\n"
	}

	last := -1
	for i := 0; i < len(lines); {
		if n := copilotExcludeBlockLen(lines, i, pattern); n > 0 {
			last = i
			i += n
			continue
		}
		i++
	}
	if last < 0 {
		body := data
		if body != "" && !strings.HasSuffix(body, "\n") {
			body += newline
		}
		return body + copilotAgentExcludeHeader + newline + pattern + newline
	}

	kept := make([]string, 0, len(lines)+1)
	for i := 0; i < len(lines); {
		n := copilotExcludeBlockLen(lines, i, pattern)
		if n == 0 {
			kept = append(kept, lines[i])
			i++
			continue
		}
		if i == last {
			if n == 2 {
				_, eol := splitExcludeLine(lines[i+1])
				kept = append(kept, lines[i], pattern+eol)
			} else {
				_, eol := splitExcludeLine(lines[i])
				kept = append(kept, copilotAgentExcludeHeader+newline, pattern+eol)
			}
		}
		i += n
	}
	return strings.Join(kept, "")
}

// copilotExcludeBlockLen reports how many lines starting at lines[i] form an AO
// exclude entry: 2 for a header followed by the glob or a legacy per-session
// path, 1 for a bare glob line, 0 otherwise.
func copilotExcludeBlockLen(lines []string, i int, pattern string) int {
	line, _ := splitExcludeLine(lines[i])
	if line == copilotAgentExcludeHeader && i+1 < len(lines) {
		next, _ := splitExcludeLine(lines[i+1])
		if next == pattern || isLegacyCopilotAgentExclude(next) {
			return 2
		}
	}
	if line == pattern {
		return 1
	}
	return 0
}

// splitExcludeLine separates a line produced by strings.SplitAfter(_, "\n")
// into its content and its terminator ("\r\n", "\n", or "" at EOF).
func splitExcludeLine(raw string) (line, eol string) {
	if content, ok := strings.CutSuffix(raw, "\r\n"); ok {
		return content, "\r\n"
	}
	if content, ok := strings.CutSuffix(raw, "\n"); ok {
		return content, "\n"
	}
	return raw, ""
}

func isLegacyCopilotAgentExclude(line string) bool {
	name, ok := strings.CutPrefix(line, copilotAgentExcludePrefix)
	if !ok {
		return false
	}
	name, ok = strings.CutSuffix(name, copilotAgentExcludeSuffix)
	return ok && name != "" && !strings.ContainsAny(name, "/*")
}

func workspaceGitCommonDir(workspacePath string) (string, error) {
	gitPath := filepath.Join(workspacePath, ".git")
	info, err := os.Stat(gitPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", errors.Errorf("stat %s: %w", gitPath, err)
	}
	if info.IsDir() {
		return gitCommonDir(gitPath)
	}
	data, err := os.ReadFile(gitPath) //nolint:gosec // path built from caller-owned workspace dir
	if err != nil {
		return "", errors.Errorf("read %s: %w", gitPath, err)
	}
	text := strings.TrimSpace(string(data))
	const prefix = "gitdir:"
	if !strings.HasPrefix(text, prefix) {
		return "", nil
	}
	dir := strings.TrimSpace(strings.TrimPrefix(text, prefix))
	if dir == "" {
		return "", nil
	}
	if filepath.IsAbs(dir) {
		return gitCommonDir(dir)
	}
	return gitCommonDir(filepath.Clean(filepath.Join(workspacePath, dir)))
}

func gitCommonDir(gitDir string) (string, error) {
	commonPath := filepath.Join(gitDir, "commondir")
	data, err := os.ReadFile(commonPath) //nolint:gosec // path derived from the workspace .git metadata
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return gitDir, nil
		}
		return "", errors.Errorf("read %s: %w", commonPath, err)
	}
	dir := strings.TrimSpace(string(data))
	if dir == "" {
		return gitDir, nil
	}
	if filepath.IsAbs(dir) {
		return filepath.Clean(dir), nil
	}
	return filepath.Clean(filepath.Join(gitDir, dir)), nil
}

// UninstallHooks removes AO's Copilot hooks from the workspace-local
// .github/hooks/ao.json file, leaving user-defined hooks and unrelated keys
// untouched. A missing file is a no-op.
func (p *Plugin) UninstallHooks(ctx context.Context, workspacePath string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(workspacePath) == "" {
		return errors.New("copilot.UninstallHooks: workspacePath is required")
	}

	hooksPath := copilotHooksPath(workspacePath)
	if _, err := os.Stat(hooksPath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	file, err := readCopilotHooks(hooksPath)
	if err != nil {
		return errors.Errorf("copilot.UninstallHooks: %w", err)
	}

	for event, entries := range file.Hooks {
		kept := removeCopilotManagedHooks(entries)
		if len(kept) == 0 {
			delete(file.Hooks, event)
			continue
		}
		file.Hooks[event] = kept
	}

	if err := writeCopilotHooks(hooksPath, file); err != nil {
		return errors.Errorf("copilot.UninstallHooks: %w", err)
	}
	return nil
}

// AreHooksInstalled reports whether any AO Copilot hook is present in the
// workspace-local hooks file. A missing file means none are installed.
func (p *Plugin) AreHooksInstalled(ctx context.Context, workspacePath string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if strings.TrimSpace(workspacePath) == "" {
		return false, errors.New("copilot.AreHooksInstalled: workspacePath is required")
	}

	hooksPath := copilotHooksPath(workspacePath)
	if _, err := os.Stat(hooksPath); errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	file, err := readCopilotHooks(hooksPath)
	if err != nil {
		return false, errors.Errorf("copilot.AreHooksInstalled: %w", err)
	}

	for _, entries := range file.Hooks {
		for _, entry := range entries {
			if isCopilotManagedHook(entry) {
				return true, nil
			}
		}
	}
	return false, nil
}

func copilotHooksPath(workspacePath string) string {
	return filepath.Join(workspacePath, filepath.FromSlash(copilotHooksDir), copilotHooksFileName)
}

// readCopilotHooks loads the hooks file. A missing or empty file yields an empty
// file struct with a nil hooks map (and the AO schema version, used on write).
func readCopilotHooks(hooksPath string) (copilotHookFile, error) {
	file := copilotHookFile{Version: copilotHooksVersion}

	data, err := os.ReadFile(hooksPath) //nolint:gosec // path built from caller-owned workspace dir
	if errors.Is(err, os.ErrNotExist) {
		return file, nil
	}
	if err != nil {
		return copilotHookFile{}, errors.Errorf("read %s: %w", hooksPath, err)
	}
	if strings.TrimSpace(string(data)) == "" {
		return file, nil
	}
	if err := json.Unmarshal(data, &file); err != nil {
		return copilotHookFile{}, errors.Errorf("parse %s: %w", hooksPath, err)
	}
	if file.Version == 0 {
		file.Version = copilotHooksVersion
	}
	return file, nil
}

// writeCopilotHooks writes the file. An empty hooks map still writes a valid
// (versioned) file so AreHooksInstalled and re-install see a consistent shape.
func writeCopilotHooks(hooksPath string, file copilotHookFile) error {
	if file.Version == 0 {
		file.Version = copilotHooksVersion
	}
	if file.Hooks == nil {
		file.Hooks = map[string][]copilotHookEntry{}
	}

	if err := os.MkdirAll(filepath.Dir(hooksPath), 0o750); err != nil {
		return errors.Errorf("create hooks dir: %w", err)
	}
	data, err := json.MarshalIndent(file, "", "  ")
	if err != nil {
		return errors.Errorf("encode %s: %w", hooksPath, err)
	}
	data = append(data, '\n')
	if err := hookutil.AtomicWriteFile(hooksPath, data, 0o600); err != nil {
		return errors.Errorf("write %s: %w", hooksPath, err)
	}
	return nil
}

// isCopilotManagedHook reports whether an entry is one AO owns, recognized by the
// command prefix on either the bash or powershell command.
func isCopilotManagedHook(entry copilotHookEntry) bool {
	return strings.HasPrefix(entry.Bash, copilotHookCommandPrefix) ||
		strings.HasPrefix(entry.Powershell, copilotHookCommandPrefix)
}

// pruneRetiredCopilotHooks drops AO entries an older install left under an
// event AO no longer runs that command for, such as preToolUse's
// permission-request, which read every tool call as waiting for input. User
// entries keep their order.
func pruneRetiredCopilotHooks(hooks map[string][]copilotHookEntry) {
	declared := map[string]bool{}
	for _, spec := range copilotManagedHooks {
		declared[spec.Event+" "+copilotHookCommandPrefix+spec.Command] = true
	}
	for event, entries := range hooks {
		kept := make([]copilotHookEntry, 0, len(entries))
		for _, entry := range entries {
			if isCopilotManagedHook(entry) && !declared[event+" "+entry.Bash] && !declared[event+" "+entry.Powershell] {
				continue
			}
			kept = append(kept, entry)
		}
		if len(kept) == 0 {
			delete(hooks, event)
			continue
		}
		hooks[event] = kept
	}
}

func copilotHookCommandExists(entries []copilotHookEntry, command string) bool {
	for _, entry := range entries {
		if entry.Bash == command || entry.Powershell == command {
			return true
		}
	}
	return false
}

// removeCopilotManagedHooks strips AO hook entries from a slice, preserving
// user-defined entries in order.
func removeCopilotManagedHooks(entries []copilotHookEntry) []copilotHookEntry {
	kept := make([]copilotHookEntry, 0, len(entries))
	for _, entry := range entries {
		if !isCopilotManagedHook(entry) {
			kept = append(kept, entry)
		}
	}
	return kept
}

// ManagedHookCommands lists the `ao hooks copilot` sub-commands AO installs,
// so callers can check every one of them.
func ManagedHookCommands() []string {
	commands := make([]string, 0, len(copilotManagedHooks))
	for _, spec := range copilotManagedHooks {
		commands = append(commands, spec.Command)
	}
	return commands
}

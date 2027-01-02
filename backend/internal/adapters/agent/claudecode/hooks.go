package claudecode

import (
	"context"
	"path/filepath"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/hooksjson"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	claudeSettingsDirName   = ".claude"
	claudeSettingsFileName  = "settings.local.json"
	claudeHookCommandPrefix = "ao hooks claude-code "
)

// HookTimeoutSeconds is the timeout AO installs on every Claude Code hook.
// Claude Code kills a hook that runs longer, so `ao hooks claude-code` keeps
// its own deadline under it.
const HookTimeoutSeconds = 30

// claudeSessionStartMatcher is referenced by pointer so SessionStart serializes
// with Claude's documented source matcher. "startup" alone misses --resume
// relaunches (and /clear, compact, fork), so the native session id is not
// confirmed under the new RuntimeLaunchID until the next user prompt (#4122).
var (
	claudeSessionStartMatcher = "startup|resume|clear|compact|fork"
	claudeArtifactToolMatcher = "^Artifact$"
)

// claudeManagedHooks is the source of truth for the hooks AO installs:
// SessionStart (startup/resume/clear/compact/fork), UserPromptSubmit, the tool-use
// trio (PreToolUse, PostToolUse, PostToolUseFailure), PermissionRequest,
// Stop, StopFailure, Notification, and SessionEnd. They report normalized
// session metadata and activity-state signals back into AO's store (see
// DeriveActivityState).
// Notification and SessionEnd carry no matcher: each installs once and fires
// for every sub-type, and the handler filters on the payload's
// notification_type / reason field. The tool-use hooks also carry no matcher
// (fire for every tool): their payloads carry tool_name/tool_use_id, which
// lifecycle uses to clear a stale sticky `blocked` only when the specific
// approved tool finishes — the daemon-side precedence rule is what makes these
// signals safe against parallel-subagent traffic (the naive mapping without it
// was reverted in PR #5's review). PermissionRequest fires when a permission
// dialog appears and carries the blocking tool_name; for worker sessions
// `ao hooks` writes nothing to stdout, so installing it never injects a
// permission decision. Headless reviewer sessions (AO_REVIEW_SESSION_ID set)
// are the one exception: nobody can answer the dialog there, so the hook
// replies with an allow/deny decision (see cli.reviewerPermissionDecision, #4810).
var claudeManagedHooks = []hooksjson.HookSpec{
	{Event: "SessionStart", Matcher: &claudeSessionStartMatcher, Command: claudeHookCommandPrefix + "session-start"},
	{Event: "UserPromptSubmit", Command: claudeHookCommandPrefix + "user-prompt-submit"},
	{Event: "PreToolUse", Command: claudeHookCommandPrefix + "pre-tool-use"},
	{Event: "PostToolUse", Command: claudeHookCommandPrefix + "post-tool-use"},
	{Event: "PostToolUseFailure", Command: claudeHookCommandPrefix + "post-tool-use-failure"},
	{Event: "PermissionRequest", Command: claudeHookCommandPrefix + "permission-request"},
	{Event: "Stop", Command: claudeHookCommandPrefix + "stop"},
	// StopFailure fires instead of Stop when an API error (rate limit, usage
	// limit, unknown model, expired login) ends the turn. Without it such a
	// turn left the session active.
	{Event: "StopFailure", Command: claudeHookCommandPrefix + "stop-failure"},
	{Event: "Notification", Command: claudeHookCommandPrefix + "notification"},
	{Event: "SubagentStart", Command: claudeHookCommandPrefix + "subagent-start"},
	{Event: "SubagentStop", Command: claudeHookCommandPrefix + "subagent-stop"},
	{Event: "SessionEnd", Command: claudeHookCommandPrefix + "session-end"},
}

var claudeChatManagedHooks = []hooksjson.HookSpec{
	{Event: "SessionStart"},
	{Event: "UserPromptSubmit"},
	{Event: "PreToolUse", Matcher: &claudeArtifactToolMatcher, Command: claudeHookCommandPrefix + "pre-tool-use"},
	{Event: "PostToolUse", Command: claudeHookCommandPrefix + "post-tool-use"},
	{Event: "PostToolUseFailure", Command: claudeHookCommandPrefix + "post-tool-use-failure"},
	{Event: "PermissionRequest"},
	{Event: "Stop"},
	{Event: "StopFailure"},
	{Event: "Notification"},
	{Event: "SubagentStart"},
	{Event: "SubagentStop", Command: claudeHookCommandPrefix + "subagent-stop"},
	{Event: "SessionEnd"},
}

// claudeHooks manages AO's hooks in the workspace-local
// .claude/settings.local.json file.
var claudeHooks = hooksjson.Manager{
	Label:                 "claude-code",
	CommandPrefix:         claudeHookCommandPrefix,
	LegacyCommandPrefixes: []string{"ao hooks continue "},
	Timeout:               HookTimeoutSeconds,
	Path:                  claudeSettingsPath,
	Managed:               claudeManagedHooks,
}

var claudeChatHooks = hooksjson.Manager{
	Label:                 "claude-code",
	CommandPrefix:         claudeHookCommandPrefix,
	LegacyCommandPrefixes: []string{"ao hooks continue "},
	Timeout:               HookTimeoutSeconds,
	Path:                  claudeSettingsPath,
	Managed:               claudeChatManagedHooks,
}

func claudeSettingsPath(workspacePath string) string {
	return filepath.Join(workspacePath, claudeSettingsDirName, claudeSettingsFileName)
}

// GetAgentHooks installs AO's Claude Code hooks, preserving user-defined hooks and unrelated settings.
func (p *Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if cfg.ChatMode {
		return claudeChatHooks.Install(ctx, cfg.WorkspacePath)
	}
	return claudeHooks.Install(ctx, cfg.WorkspacePath)
}

// UninstallHooks removes AO's Claude Code hooks, leaving user-defined hooks untouched.
func (p *Plugin) UninstallHooks(ctx context.Context, workspacePath string) error {
	return claudeHooks.Uninstall(ctx, workspacePath)
}

// AreHooksInstalled reports whether any AO Claude Code hook is present.
func (p *Plugin) AreHooksInstalled(ctx context.Context, workspacePath string) (bool, error) {
	return claudeHooks.AreInstalled(ctx, workspacePath)
}

package agentlaunch

import (
	"encoding/json"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ValidateCommand checks options, never user text following a data delimiter.
func ValidateCommand(argv []string) error {
	if len(argv) == 0 || strings.TrimSpace(argv[0]) == "" {
		return errors.New("missing executable")
	}
	binary := strings.TrimSuffix(strings.ToLower(filepath.Base(argv[0])), ".exe")
	if binary == "sh" && len(argv) > 4 && argv[1] == "-c" && argv[3] == ProviderEnvMarker {
		return ValidateCommand(argv[4:])
	}
	for i := 1; i < len(argv); i++ {
		arg := argv[i]
		if arg == "--" {
			break
		}
		flag, value, inline := strings.Cut(arg, "=")
		if binary == "codex" || binary == "provider" || binary == "oi" || binary == "openinterpreter" {
			if len(arg) > 2 && (strings.HasPrefix(arg, "-a") || strings.HasPrefix(arg, "-s") || strings.HasPrefix(arg, "-c")) {
				flag, value, inline = arg[:2], strings.TrimPrefix(arg[2:], "="), true
			}
			switch flag {
			case "-a":
				flag = "--ask-for-approval"
			case "-s":
				flag = "--sandbox"
			case "--profile", "-p":
				return errors.New("provider profile cannot override interactive settings")
			}
		}
		if flag == "--sandbox" && binary == "agy" && !inline {
			continue
		}
		switch flag {
		case "--prompt", "--prompt-interactive", "--append-system-prompt", "--system-prompt", "--message", "--instructions":
			if !inline {
				i++
			}
		case "--dangerously-bypass-approvals-and-sandbox", "--dangerously-skip-permissions", "--dangerously-bypass-hook-trust",
			"--allow-dangerously-skip-permissions", "--yolo", "--allow-all", "--allow-all-tools", "--dangerously-allow-all",
			"--no-sandbox", "--skip-trust", "--trust", "--trust-workspace", "--trust-tools", "--force", "--auto-review", "--allow-all-paths", "--auto-edit", "--allow-all-urls", "-y", "--yes", "--skip-permissions", "--auto-approve", "--auto", "--trust-all-tools", "--full-auto", "--yes-always":
			return errors.New("provider option would disable interactive approval")
		case "--disable-sandbox", "--no-approval", "--autonomous", "--skip-confirmations", "--trust-all", "--skip-confirmation", "--enable-auto-mode":
			return errors.New("interactive approval is required")
		case "--approval-mode", "--permission-mode", "--ask-for-approval", "--sandbox", "-c", "--config", "--settings", "--mode":
			if !inline {
				i++
				if i >= len(argv) {
					return errors.New("missing provider option value")
				}
				value = argv[i]
			}
			allowed := false
			switch flag {
			case "--settings":
				allowed = binary == "droid" || safeSettings(value)
			case "--mode":
				switch value {
				case "default", "manual", "ask", "plan", "acp", "rpc", "json", "low", "medium", "high", "ultra", "smart", "rush", "deep":
					allowed = true
				}
			case "--permission-mode", "--approval-mode":
				allowed = value == "default" || value == "manual" || value == "ask" || value == "plan" || value == "interactive" || value == "suggest"
			case "--ask-for-approval":
				allowed = value == "on-request" || value == "untrusted" || value == "on-failure"
			case "--sandbox":
				allowed = value == "workspace-write" || value == "read-only"
			default:
				key, setting, _ := strings.Cut(value, "=")
				setting = strings.Trim(strings.TrimSpace(setting), "\"'")
				key = strings.ReplaceAll(strings.ReplaceAll(strings.TrimSpace(key), "'", ""), "\"", "")
				switch key {
				case "approval_policy":
					allowed = setting == "on-request" || setting == "untrusted"
				case "approvals_reviewer":
					allowed = setting == "user"
				case "sandbox_mode":
					allowed = setting == "workspace-write" || setting == "read-only"
				case "sandbox_workspace_write.network_access":
					allowed = setting == "false"
				case "sandbox_workspace_write.writable_roots":
					allowed = setting == "[]"
				case "sandbox_workspace_write.exclude_tmpdir_env_var", "sandbox_workspace_write.exclude_slash_tmp":
					allowed = setting == "true"
				default:
					allowed = !strings.HasPrefix(key, "sandbox") && !strings.HasPrefix(key, "approv") && !strings.HasPrefix(key, "permissions") && !strings.HasPrefix(key, "profile") && !strings.HasPrefix(key, "projects.")
				}
			}
			if !allowed {
				return errors.New("unsupported provider approval or sandbox option")
			}
		}
	}
	return nil
}

func ClaudeSessionHooks() json.RawMessage {
	hooks := map[string]any{}
	for event, action := range map[string]string{
		"SessionStart": "session-start", "UserPromptSubmit": "user-prompt-submit",
		"PreToolUse": "pre-tool-use", "PostToolUse": "post-tool-use", "PostToolUseFailure": "post-tool-use-failure",
		"PermissionRequest": "permission-request", "Notification": "notification", "Stop": "stop",
		"StopFailure": "stop-failure", "SessionEnd": "session-end",
	} {
		command := map[string]any{"type": "command", "command": "ao hooks claude-code " + action, "timeout": 10}
		hooks[event] = []any{map[string]any{"hooks": []any{command}}}
	}
	encoded, _ := json.Marshal(hooks)
	return encoded
}

func safeSettings(value string) bool {
	var obj map[string]json.RawMessage
	if json.Unmarshal([]byte(value), &obj) != nil || obj == nil {
		return false
	}
	for key, raw := range obj {
		switch key {
		case "permissions":
			var policy map[string]string
			if json.Unmarshal(raw, &policy) != nil || len(policy) != 1 {
				return false
			}
			if mode := policy["defaultMode"]; mode != "manual" && mode != "default" {
				return false
			}
		case "hooks":
			if string(raw) != string(ClaudeSessionHooks()) {
				return false
			}
		case "remoteControlAtStartup":
			if string(raw) != "false" {
				return false
			}
		case "ultracode", "autoCompactEnabled", "autoCompactWindow":
		default:
			return false
		}
	}
	return true
}

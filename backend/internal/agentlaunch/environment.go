package agentlaunch

import (
	"os"
	"path/filepath"
	"strings"
)

func SafePath(value string) string {
	var dirs []string
	for _, dir := range filepath.SplitList(value) {
		if filepath.IsAbs(dir) {
			dirs = append(dirs, filepath.Clean(dir))
		}
	}
	return strings.Join(dirs, string(os.PathListSeparator))
}

func EnvironmentFor(harness string, inherited []string) []string {
	out := make([]string, 0, len(inherited))
	for _, line := range inherited {
		k, v, ok := strings.Cut(line, "=")
		if !ok || strings.ContainsRune(v, 0) {
			continue
		}
		key := strings.ToUpper(k)
		switch key {
		case "PATH":
			line = k + "=" + SafePath(v)
		case "HOME", "USER", "LOGNAME", "USERNAME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SHELL", "LANG", "LANGUAGE", "TERM", "COLORTERM", "TERM_PROGRAM", "DISPLAY", "WAYLAND_DISPLAY", "TZ", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA", "APPDATA", "COMSPEC", "PATHEXT", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "NO_COLOR", "FORCE_COLOR", "SSL_CERT_FILE", "SSL_CERT_DIR":
		case "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN":
			if harness != "claude-code" {
				continue
			}
		case "CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY":
			if harness != "codex" {
				continue
			}
		case "GEMINI_API_KEY", "GOOGLE_API_KEY":
			if harness != "gemini" {
				continue
			}
		default:
			if !strings.HasPrefix(key, "LC_") {
				continue
			}
		}
		out = append(out, line)
	}
	return out
}

func SafeProjectVariable(key string) bool {
	upper := strings.ToUpper(key)
	switch upper {
	case "PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SHELL", "ENV", "BASH_ENV", "ZDOTDIR", "IFS", "GLOBIGNORE", "SHELLOPTS", "BASHOPTS", "CDPATH", "EDITOR", "VISUAL", "PAGER", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "WINDIR", "RUBYOPT", "PERL5OPT", "JAVA_TOOL_OPTIONS", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY":
		return false
	}
	for _, prefix := range []string{"AO_", "LD_", "DYLD_", "NODE_", "NPM_CONFIG_", "PYTHON", "GIT", "GH_", "SSH_", "BASH_FUNC_", "XDG_", "CLAUDE_", "ANTHROPIC_", "CODEX_", "OPENCODE_", "GEMINI_", "COPILOT_", "GOOSE_", "OPENAI_", "CURSOR_", "ACP_", "MCP_"} {
		if strings.HasPrefix(upper, prefix) {
			return false
		}
	}
	for _, flag := range []string{"BYPASS", "AUTO_APPROVE", "YOLO", "UNSAFE", "PERMISSION", "SANDBOX", "SECRET", "PASSWORD", "API_KEY", "TOKEN", "PRIVATE_KEY"} {
		if strings.Contains(upper, flag) {
			return false
		}
	}
	return !strings.ContainsAny(key, "=\x00")
}

func ManagedEnvironment(argv, inherited []string) []string {
	bin, _ := launchBinary(argv)
	harness := strings.ToLower(strings.TrimSuffix(filepath.Base(bin), ".exe"))
	if harness == "claude" {
		harness = "claude-code"
	}
	env := EnvironmentFor(harness, inherited)
	for _, pair := range inherited {
		key, value, ok := strings.Cut(pair, "=")
		if !ok || value == "" {
			continue
		}
		switch key {
		case "AO_PERMISSION_MODE":
			if value != "ask" && value != "default" {
				continue
			}
		case "AO_SESSION_KEY", "AO_SESSION_ID", "AO_PROJECT_ID", "AO_RUNTIME_LAUNCH_ID", "AO_SUPERVISED_PROCESS", "AO_DATA_DIR", "AO_RUN_FILE", "AO_BROWSER_CAPABILITY", "AO_MCP_BINARY", "AO_AGENT", "AO_WORKTREE_PATH", "AO_SOURCE_TREE_PATH", "TMUX", "TMUX_PANE", "TERM_PROGRAM_VERSION":
		default:
			continue
		}
		env = append(env, pair)
	}
	return env
}

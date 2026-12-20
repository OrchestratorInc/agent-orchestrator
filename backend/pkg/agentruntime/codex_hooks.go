package agentruntime

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"runtime"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// CodexSessionHook is an AO-owned callback. Never populate it from repository or user configuration.
type CodexSessionHook struct {
	Event   string
	Matcher string
	Command string
}

var codexHookLabels = map[string]string{
	"SessionStart":      "session_start",
	"UserPromptSubmit":  "user_prompt_submit",
	"PermissionRequest": "permission_request",
	"PreToolUse":        "pre_tool_use",
	"PostToolUse":       "post_tool_use",
	"SubagentStart":     "subagent_start",
	"SubagentStop":      "subagent_stop",
	"Stop":              "stop",
	"Interrupt":         "interrupt",
}

// CodexSessionHookArgs binds each callback to its exact session-layer definition.
func CodexSessionHookArgs(hooks []CodexSessionHook) ([]string, error) {
	source := "/<session-flags>/config.toml"
	if runtime.GOOS == "windows" {
		source = `C:\<session-flags>\config.toml`
	}
	args := make([]string, 0, 2*len(hooks)+2)
	states := make([]string, 0, len(hooks))
	seen := make(map[string]bool, len(hooks))
	for _, hook := range hooks {
		label := codexHookLabels[hook.Event]
		if label == "" || seen[label] || hook.Command == "" || (hook.Matcher != "" && hook.Event != "PostToolUse") {
			return nil, errors.Errorf("invalid or duplicate Codex session hook %q", hook.Event)
		}
		seen[label] = true
		timeout := 5
		if hook.Event == "Interrupt" {
			timeout = 3
		}
		matcher := ""
		if hook.Matcher != "" {
			matcher = "matcher=" + codexTOMLBasicString(hook.Matcher) + ","
		}
		flag := fmt.Sprintf(`hooks.%s=[{%shooks=[{type="command",command=%s,timeout=%d}]}]`, hook.Event, matcher, codexTOMLBasicString(hook.Command), timeout)
		hash, err := hook.identityHash(label, timeout)
		if err != nil {
			return nil, err
		}
		key := source + ":" + label + ":0:0"
		args = append(args, "-c", flag)
		states = append(states, codexTOMLBasicString(key)+`={trusted_hash="`+hash+`"}`)
	}
	if len(states) > 0 {
		args = append(args, "-c", "hooks.state={"+strings.Join(states, ",")+"}")
	}
	return args, nil
}

// Codex hashes sorted JSON with literal Unicode separators and no HTML escaping.
func (hook CodexSessionHook) identityHash(label string, timeout int) (string, error) {
	identity := map[string]any{
		"event_name": label,
		"hooks":      []map[string]any{{"async": false, "command": hook.Command, "timeout": timeout, "type": "command"}},
	}
	if hook.Matcher != "" {
		identity["matcher"] = hook.Matcher
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(identity); err != nil {
		return "", errors.Errorf("encode Codex session hook: %w", err)
	}
	serialized := strings.TrimSuffix(buf.String(), "\n")
	canonical := codexJSONSeparators.Replace(serialized)
	return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(canonical))), nil
}

var codexJSONSeparators = strings.NewReplacer(`\\`, `\\`, `\u2028`, "\u2028", `\u2029`, "\u2029")

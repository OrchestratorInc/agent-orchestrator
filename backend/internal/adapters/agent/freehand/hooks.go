package freehand

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	hookCommandPrefix = "ao hooks freehand "
	hookTimeoutS      = 10
)

// managedHooks are Freehand's observational events. pre_bash is left out: a
// failing pre_bash hook blocks the user's command.
var managedHooks = []struct{ event, action string }{
	{"on_session_start", "session-start"},
	{"post_bash", "post-tool-use"},
	{"post_turn", "stop"},
}

type hookEntry struct {
	Command  string  `json:"command"`
	TimeoutS float64 `json:"timeout_s,omitempty"`
}

// GetAgentHooks adds AO's hooks to Freehand's config and trusts the workspace.
// Freehand reads hooks only from $FREEHAND_HOME/config.json, never from a
// repository, so AO cannot install them per workspace.
func (*Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.WorkspacePath) == "" {
		return errors.New("freehand.GetAgentHooks: WorkspacePath is required")
	}
	path := configPath(cfg.Env)
	settings, err := readSettings(path)
	if err != nil {
		return errors.Errorf("freehand.GetAgentHooks: %w", err)
	}
	hooks, err := objectField(settings, "hooks")
	if err != nil {
		return errors.Errorf("freehand.GetAgentHooks: %w", err)
	}
	for _, hook := range managedHooks {
		entries, err := hookEntries(hooks[hook.event])
		if err != nil {
			return errors.Errorf("freehand.GetAgentHooks: %s: %w", hook.event, err)
		}
		command := hookCommandPrefix + hook.action
		if !containsCommand(entries, command) {
			entries = append(entries, mustMarshal(hookEntry{Command: command, TimeoutS: hookTimeoutS}))
		}
		hooks[hook.event] = mustMarshal(entries)
	}
	settings["hooks"] = mustMarshal(hooks)
	projects, err := objectField(settings, "projects")
	if err != nil {
		return errors.Errorf("freehand.GetAgentHooks: %w", err)
	}
	key := projectKey(ctx, cfg.WorkspacePath)
	if _, decided := projects[key]; !decided {
		projects[key] = mustMarshal("trusted")
	}
	settings["projects"] = mustMarshal(projects)
	if err := writeSettings(path, settings); err != nil {
		return errors.Errorf("freehand.GetAgentHooks: %w", err)
	}
	return nil
}

// AreHooksInstalled reports whether every AO hook is in Freehand's config.
func (*Plugin) AreHooksInstalled(ctx context.Context, _ string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	settings, err := readSettings(configPath(nil))
	if err != nil {
		return false, errors.Errorf("freehand.AreHooksInstalled: %w", err)
	}
	hooks, err := objectField(settings, "hooks")
	if err != nil {
		return false, errors.Errorf("freehand.AreHooksInstalled: %w", err)
	}
	for _, hook := range managedHooks {
		entries, err := hookEntries(hooks[hook.event])
		if err != nil || !containsCommand(entries, hookCommandPrefix+hook.action) {
			return false, err
		}
	}
	return true, nil
}

// UninstallHooks removes only AO's hook entries from Freehand's config.
func (*Plugin) UninstallHooks(ctx context.Context, _ string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	path := configPath(nil)
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	settings, err := readSettings(path)
	if err != nil {
		return errors.Errorf("freehand.UninstallHooks: %w", err)
	}
	hooks, err := objectField(settings, "hooks")
	if err != nil {
		return errors.Errorf("freehand.UninstallHooks: %w", err)
	}
	for _, hook := range managedHooks {
		raw, ok := hooks[hook.event]
		if !ok {
			continue
		}
		entries, err := hookEntries(raw)
		if err != nil {
			return errors.Errorf("freehand.UninstallHooks: %s: %w", hook.event, err)
		}
		kept := entries[:0]
		for _, entry := range entries {
			if !strings.HasPrefix(entryCommand(entry), hookCommandPrefix) {
				kept = append(kept, entry)
			}
		}
		if len(kept) == 0 {
			delete(hooks, hook.event)
		} else {
			hooks[hook.event] = mustMarshal(kept)
		}
	}
	if len(hooks) == 0 {
		delete(settings, "hooks")
	} else {
		settings["hooks"] = mustMarshal(hooks)
	}
	if err := writeSettings(path, settings); err != nil {
		return errors.Errorf("freehand.UninstallHooks: %w", err)
	}
	return nil
}

// DeriveActivityState maps AO's Freehand hook actions to activity states.
func DeriveActivityState(event string, _ []byte) (domain.ActivityState, bool) {
	switch event {
	case "session-start", "stop":
		return domain.ActivityIdle, true
	case "post-tool-use":
		return domain.ActivityActive, true
	default:
		return "", false
	}
}

// SessionIDFromHook reads the native session ID, which Freehand sends as "session".
func SessionIDFromHook(payload []byte) (string, bool) {
	var p struct {
		Session string `json:"session"`
	}
	if json.Unmarshal(payload, &p) != nil || !nativeIDPattern.MatchString(p.Session) {
		return "", false
	}
	return p.Session, true
}

func freehandHome(env map[string]string) string {
	if dir := strings.TrimSpace(env["FREEHAND_HOME"]); dir != "" {
		return dir
	}
	if dir := strings.TrimSpace(os.Getenv("FREEHAND_HOME")); dir != "" {
		return dir
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".freehand"
	}
	return filepath.Join(home, ".freehand")
}

func configPath(env map[string]string) string {
	return filepath.Join(freehandHome(env), "config.json")
}

// projectKey matches Freehand's trust key: the enclosing repository root, or
// the folder itself.
func projectKey(ctx context.Context, workspace string) string {
	dir := workspace
	if resolved, err := filepath.EvalSymlinks(workspace); err == nil {
		dir = resolved
	}
	gitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := aoprocess.CommandContext(gitCtx, "git", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel")
	cmd.Dir = dir
	out, err := cmd.Output()
	if err == nil {
		if root := strings.TrimSpace(string(out)); root != "" {
			return root
		}
	}
	return dir
}

func readSettings(path string) (map[string]json.RawMessage, error) {
	settings := map[string]json.RawMessage{}
	data, err := os.ReadFile(path) //nolint:gosec // the user's own Freehand config
	if errors.Is(err, os.ErrNotExist) {
		return settings, nil
	}
	if err != nil {
		return nil, errors.Errorf("read %s: %w", path, err)
	}
	if strings.TrimSpace(string(data)) == "" {
		return settings, nil
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		return nil, errors.Errorf("parse %s: %w", path, err)
	}
	return settings, nil
}

func writeSettings(path string, settings map[string]json.RawMessage) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return errors.Errorf("create %s: %w", filepath.Dir(path), err)
	}
	data, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return errors.Errorf("encode %s: %w", path, err)
	}
	if err := hookutil.AtomicWriteFile(path, append(data, '\n'), 0o600); err != nil {
		return errors.Errorf("write %s: %w", path, err)
	}
	return nil
}

func objectField(settings map[string]json.RawMessage, key string) (map[string]json.RawMessage, error) {
	out := map[string]json.RawMessage{}
	raw, ok := settings[key]
	if !ok || string(raw) == "null" {
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, errors.Errorf("%q in Freehand config is not an object", key)
	}
	return out, nil
}

// hookEntries accepts Freehand's shapes for one event: a string, an object, or
// a list of either. Entries AO does not own are kept verbatim.
func hookEntries(raw json.RawMessage) ([]json.RawMessage, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil, nil
	}
	if strings.HasPrefix(trimmed, "[") {
		var entries []json.RawMessage
		if err := json.Unmarshal(raw, &entries); err != nil {
			return nil, err
		}
		return entries, nil
	}
	return []json.RawMessage{raw}, nil
}

func entryCommand(raw json.RawMessage) string {
	var command string
	if json.Unmarshal(raw, &command) == nil {
		return strings.TrimSpace(command)
	}
	var entry hookEntry
	if json.Unmarshal(raw, &entry) == nil {
		return strings.TrimSpace(entry.Command)
	}
	return ""
}

func containsCommand(entries []json.RawMessage, command string) bool {
	for _, entry := range entries {
		if entryCommand(entry) == command {
			return true
		}
	}
	return false
}

func mustMarshal(value any) json.RawMessage {
	data, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return data
}

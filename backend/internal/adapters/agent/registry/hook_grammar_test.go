package registry_test

// The hook grammar: every adapter installs `ao hooks <agent> <event>` callbacks,
// and what each callback means must agree across adapters. Each rule here was
// broken at least once by one adapter:
//
//   - every installed callback maps onto an activity state, or is a known
//     metadata-only callback (1a5d2647f2, 24e766a68f, 3f5ca81bfa, 384536608d,
//     2cb88d7cb6: installed hooks that reported nothing);
//   - a turn-ending callback reads idle (132d9b2b7b: completed Cline turns
//     never read idle; 107103b585: a provider error kept Kimi Working), unless
//     the adapter documents it as waiting for the user (attentionTurnEnds);
//   - a tool callback never reads as needing input (8fbec78951: Cline's
//     PreToolUse pinned sessions to needs_input);
//   - a callback that reads as needing input has an installed tool, turn-end
//     or permission-resolved callback that clears it, not only the next prompt
//     (d47999aa05: Cursor stayed Needs input after an approval; 8055c9ee01).
//
// Each adapter's real installer runs into a scratch workspace, data dir and
// home, and the callbacks it wrote are read back. A deriver is checked against
// a corpus of hook payload shapes, because several read the payload.

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/activitydispatch"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type hookClass int

const (
	hookUnknown    hookClass = iota
	hookTurnStart            // the user's prompt starts a turn: active
	hookTurnEnd              // the agent finished or failed its turn: idle
	hookWork                 // tool traffic and other work: never needs input
	hookPermission           // a permission dialog: needs input
	hookAttention            // a notification: needs input or idle
	hookResolved             // a permission was answered: active work
	hookMetadata             // identity, subagents, context; lifecycle reads them
)

// hookClasses names every AO hook event an adapter may install.
var hookClasses = map[string]hookClass{
	"user-prompt-submit": hookTurnStart,

	"stop": hookTurnEnd, "stop-failure": hookTurnEnd, "post-agent": hookTurnEnd,

	"pre-tool-use": hookWork, "post-tool-use": hookWork, "post-tool-use-failure": hookWork,
	"post-tool-use-fail": hookWork, "pre-tool": hookWork, "post-tool": hookWork, "after-tool": hookWork,
	"after-shell-execution": hookWork, "after-mcp-execution": hookWork, "pre-invocation": hookWork,
	"active": hookWork,

	"permission-request": hookPermission, "permission-blocked": hookPermission,
	"notification":        hookAttention,
	"permission-resolved": hookResolved,

	"session-start": hookMetadata, "session-end": hookMetadata, "subagent-start": hookMetadata,
	"subagent-stop": hookMetadata, "subagent-spawn": hookMetadata, "pre-compact": hookMetadata,
	// Cursor's permission gates: lifecycle correlates them by event name.
	"before-shell-execution": hookMetadata, "before-mcp-execution": hookMetadata,
}

// adapterMetadata are callbacks one adapter installs for something other than
// activity, as documented at the adapter. Keyed "<agent> <event>".
var adapterMetadata = map[string]string{
	"codex post-tool-use": "Codex installs PostToolUse only for spawn_agent, to track subagents (codex/activity.go)",
}

func classOf(agent, event string) hookClass {
	if _, ok := adapterMetadata[agent+" "+event]; ok {
		return hookMetadata
	}
	if strings.HasPrefix(event, "context-chunk-") { // memcode context loaders
		return hookMetadata
	}
	return hookClasses[event]
}

var hookPayloads = []string{
	`{}`,
	`{"agent_stop_cause":"end_turn"}`, `{"agent_stop_cause":"interrupted"}`,
	`{"agent_stop_cause":"error"}`, `{"agent_stop_cause":"max_iterations"}`,
	`{"notification_type":"permission_prompt","message":"Claude needs your permission to use Bash"}`,
	`{"notification_type":"idle_prompt","message":"Claude is waiting for your input"}`,
	`{"notification_type":"ToolPermission","message":"Allow?"}`,
	`{"tool_name":"Bash","tool_use_id":"tool-1"}`,
	`{"hook_event_name":"Stop","stop_hook_active":false}`,
	`{"reason":"other"}`,
}

// knownViolations are unfixed grammar breaks, reported as skipped subtests.
// Keyed "<agent> <event>".
var knownViolations = map[string]string{
	"copilot preToolUse": "Copilot installs its preToolUse as permission-request, so every tool call reads waiting_input " +
		"(copilot/hooks.go calls it a many-to-one collapse). Cline (8fbec78951) and Kiro (24e766a68f) were fixed for the same mapping.",
}

// attentionTurnEnds are turn-end callbacks an adapter deliberately reads as
// needing input, with the payloads that may. Keyed "<agent> <event>".
var attentionTurnEnds = map[string][]string{
	// Auggie stops on an error or at its iteration limit and waits for the user
	// to continue; #3777 designed that as attention-required (d71acca1e1,
	// docs/superpowers/plans/2026-08-09-amp-pi-auggie-kanban-status-design.md).
	"auggie stop": {`{"agent_stop_cause":"error"}`, `{"agent_stop_cause":"max_iterations"}`},
}

// installerExclusions are adapters whose installer needs more than a scratch
// home, keyed by adapter type. Any other installer error fails the test, so
// an adapter cannot drop out of the grammar unnoticed.
func installerExclusions() map[string]string {
	out := map[string]string{
		"kimi.Plugin":      "installs into an Orchestrator-managed Kimi Code home created at launch",
		"codewhale.Plugin": "probes the codewhale CLI and reads its user config",
	}
	if runtime.GOOS == "windows" {
		out["omp.Plugin"] = "probes `omp --version`; the version stub is Unix-only"
		out["pi.Plugin"] = "probes `pi --version`; the version stub is Unix-only"
	}
	return out
}

// knownAgent reports whether token names an agent, so prose that happens to
// read "hooks <word> <word>" is not taken for a callback.
func knownAgent(token string) bool {
	return token == string(domain.HarnessFake) || domain.AgentHarness(token).IsKnown()
}

var (
	// `ao hooks <agent> <event>` in shell commands, JSON strings and TOML.
	shellCallback = regexp.MustCompile(`\bhooks\s+([a-z][a-z0-9-]*)\s+([a-z][a-z0-9-]*[a-z0-9])\b`)
	// ["hooks", "<agent>", "<event>"] in a plugin's argv.
	argvCallback = regexp.MustCompile(`["']hooks["']\s*,\s*["']([a-z][a-z0-9-]*)["']\s*,\s*["']([a-z][a-z0-9-]*[a-z0-9])["']`)
	// ["hooks", "<agent>", name]: a plugin that picks the event at run time.
	dynamicCallback = regexp.MustCompile(`["']hooks["']\s*,\s*["']([a-z][a-z0-9-]*)["']\s*,\s*[A-Za-z_$]`)
	quoted          = regexp.MustCompile(`["']([a-z][a-z0-9-]*[a-z0-9])["']`)
)

// installedCallbacks reads every `ao hooks` callback in text. A plugin that
// picks the event at run time installs every AO event name it quotes.
func installedCallbacks(text string, into map[string]map[string]bool) {
	add := func(agent, event string) {
		if !knownAgent(agent) {
			return
		}
		if into[agent] == nil {
			into[agent] = map[string]bool{}
		}
		into[agent][event] = true
	}
	for _, m := range shellCallback.FindAllStringSubmatch(text, -1) {
		add(m[1], m[2])
	}
	for _, m := range argvCallback.FindAllStringSubmatch(text, -1) {
		add(m[1], m[2])
	}
	for _, m := range dynamicCallback.FindAllStringSubmatch(text, -1) {
		for _, q := range quoted.FindAllStringSubmatch(text, -1) {
			if classOf(m[1], q[1]) != hookUnknown {
				add(m[1], q[1])
			}
		}
	}
}

// nativeCallback is one installed callback with the agent's own name for the
// hook that runs it, where the installed config names it.
type nativeCallback struct{ agent, native, event string }

// configKeys are structural keys in hook configs, never a hook's name.
var configKeys = map[string]bool{"hooks": true, "command": true, "commands": true, "type": true, "matcher": true,
	"args": true, "bash": true, "powershell": true, "windows": true, "run": true, "script": true, "cmd": true,
	"handler": true, "events": true, "event": true, "timeout": true, "env": true, "name": true}

// nativeCallbacks pairs callbacks with the native hook names a config gives
// them: the enclosing key in a JSON config, or a script named after the hook.
func nativeCallbacks(path string, text []byte) []nativeCallback {
	var out []nativeCallback
	pair := func(native, value string) {
		for _, m := range shellCallback.FindAllStringSubmatch(value, -1) {
			if knownAgent(m[1]) {
				out = append(out, nativeCallback{m[1], native, m[2]})
			}
		}
	}
	var doc any
	if json.Unmarshal(text, &doc) == nil {
		var walk func(v any, native string)
		walk = func(v any, native string) {
			switch v := v.(type) {
			case map[string]any:
				for k, child := range v {
					next := native
					if !configKeys[k] {
						next = k
					}
					walk(child, next)
				}
			case []any:
				for _, child := range v {
					walk(child, native)
				}
			case string:
				if native != "" {
					pair(native, v)
				}
			}
		}
		walk(doc, "")
		return out
	}
	// A script named after the hook it serves, such as Cline's PreToolUse.
	base := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	if strings.ToLower(base) != base {
		pair(base, string(text))
	}
	return out
}

var nativeToolHook = regexp.MustCompile(`(?i)tool`)

// agentLocationEnv lists the variables adapters read a config, data or home
// location from. The test points each into its scratch tree, so a developer's
// exported override never receives AO's callbacks: an exported AUTOHAND_CONFIG
// once had this test rewrite the real Autohand config.
var agentLocationEnv = []string{
	"AIDER_ENV_FILE", "AMP_SETTINGS_FILE", "AO_AGY_ACP_SERVER_PATH", "AO_DATA_DIR", "AO_DOCKER_AGENT_CONFIG",
	"AO_MASTRA_RECEIPT_PATH", "AO_MEMCODE_DATA_DIR", "AO_RUN_FILE", "AUTOHAND_CONFIG", "AWS_WEB_IDENTITY_TOKEN_FILE",
	"CLAUDE_CONFIG_DIR", "CLINE_DATA_DIR", "CLINE_DIR", "CLINE_PROVIDER_SETTINGS_PATH", "CLOUDSDK_CONFIG",
	"CODEWHALE_HOME", "CODEWHALE_MANAGED_CONFIG_PATH", "CODEWHALE_RUNTIME_DIR", "CONTINUE_GLOBAL_DIR", "COPILOT_HOME",
	"CRUSH_GLOBAL_CONFIG", "CURSOR_DATA_DIR", "DEEPSEEK_MANAGED_CONFIG_PATH", "DSH_CREDENTIALS_PATH", "DSH_HOME",
	"FACTORY_HOME_OVERRIDE", "FNM_DIR", "FX_HOME", "GEMINI_CLI_HOME", "GEMINI_HOME", "GH_CONFIG_DIR", "GROK_HOME",
	"HERDR_SOCKET_PATH", "HERMES_HOME", "HERMES_MANAGED_DIR", "HERMES_RUNTIME_DIR", "INTERPRETER_HOME", "KILO_DATA_DIR",
	"KIMCHI_CODING_AGENT_DIR", "KIMI_CODE_HOME", "KIMI_SHARE_DIR", "MASTRA_APP_DATA_DIR", "MASTRA_DB_PATH",
	"MAVIS_DATA_DIR", "MINIMAX_DATA_DIR", "MUSE_AUTH_PATH", "OPENAI_CODEX_AUTH_FILE", "OPENCODE_CONFIG",
	"OPENCODE_CONFIG_DIR", "OPENCODE_DATA_DIR", "OPENHANDS_CONVERSATIONS_DIR", "OPENHANDS_PERSISTENCE_DIR",
	"OPENHANDS_WORK_DIR", "PI_CODING_AGENT_DIR", "PRIME_AGENT_CODING_AGENT_DIR", "PRIME_AGENT_CODING_AGENT_SESSION_DIR",
	"PRIME_AGENT_SESSION_DIR", "PROGRAMDATA", "QWEN_HOME", "TAU_HOME", "TBH_MANAGED_HOOKS_PATH", "VIBE_HOME", "VOLTA_HOME",
}

// locationEnvName matches any other variable named like a location, such as
// an override an adapter adds after agentLocationEnv was written.
var locationEnvName = regexp.MustCompile(`^[A-Z][A-Z0-9_]*_(HOME|DIR|PATH|CONFIG|FILE|OVERRIDE)$`)

func TestHookGrammarAcrossAdapters(t *testing.T) {
	root := t.TempDir()
	// Any other location the environment names is moved here, and must stay
	// empty: a write there would have gone outside the scratch tree.
	outside := t.TempDir()
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if locationEnvName.MatchString(k) && !slices.Contains(agentLocationEnv, k) && !strings.HasPrefix(k, "SSL_CERT_") {
			t.Setenv(k, filepath.Join(outside, k))
		}
	}
	for _, k := range agentLocationEnv {
		t.Setenv(k, filepath.Join(root, "env", k))
	}
	home := filepath.Join(root, "home")
	for _, k := range []string{"HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CODEX_HOME"} {
		dir := filepath.Join(home, k)
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		t.Setenv(k, dir)
	}
	// Installers that probe their CLI's version find a recent one.
	if runtime.GOOS != "windows" {
		bin := filepath.Join(root, "bin")
		if err := os.MkdirAll(bin, 0o750); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"omp", "pi"} {
			if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\necho 99.0.0\n"), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	}

	installed := map[string]map[string]bool{}
	var natives []nativeCallback
	excluded := installerExclusions()
	for _, adapter := range registry.Constructors() {
		agent, ok := adapter.(ports.Agent)
		if !ok {
			continue
		}
		name := strings.TrimPrefix(fmt.Sprintf("%T", adapter), "*")
		ws, data := filepath.Join(root, "ws", name), filepath.Join(root, "data", name)
		for _, dir := range []string{ws, data} {
			if err := os.MkdirAll(dir, 0o750); err != nil {
				t.Fatal(err)
			}
		}
		ctx := context.Background()
		if err := agent.GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: ws, DataDir: data, SessionID: "grammar-1", Env: map[string]string{}}); err != nil {
			if reason, ok := excluded[name]; ok {
				t.Logf("not covered: %s %s (%v)", name, reason, err)
			} else {
				t.Errorf("%s: installing hooks failed, so its callbacks escape the grammar: %v", name, err)
			}
		}
		if argv, err := agent.GetLaunchCommand(ctx, ports.LaunchConfig{WorkspacePath: ws, DataDir: data, SessionID: "grammar-1"}); err == nil {
			installedCallbacks(strings.Join(argv, " "), installed)
		}
	}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasSuffix(path, ".md") {
			return err
		}
		text, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		installedCallbacks(string(text), installed)
		natives = append(natives, nativeCallbacks(path, text)...)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	leaked, err := os.ReadDir(outside)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range leaked {
		t.Errorf("installing hooks wrote through $%s, outside the scratch tree: add it to agentLocationEnv", entry.Name())
	}
	if len(installed) < 20 {
		t.Fatalf("read callbacks for %d agents, want every adapter that installs hooks", len(installed))
	}
	for agent := range installed {
		if _, ok := activitydispatch.Derivers[agent]; !ok {
			t.Errorf("%s installs `ao hooks %s` callbacks but has no deriver, so nothing reads them", agent, agent)
			delete(installed, agent)
		}
	}
	for i := 0; i < len(natives); i++ {
		if _, ok := activitydispatch.Derivers[natives[i].agent]; !ok {
			natives = append(natives[:i], natives[i+1:]...)
			i--
		}
	}

	agents := make([]string, 0, len(installed))
	for agent := range installed {
		agents = append(agents, agent)
	}
	sort.Strings(agents)
	for _, agent := range agents {
		derive := activitydispatch.Derivers[agent]
		events := installed[agent]
		// clears reports whether an installed tool, turn-end or permission-resolved
		// callback leaves the needs-input family for some payload.
		clears := false
		for event := range events {
			for _, payload := range hookPayloads {
				state, ok := derive(event, []byte(payload))
				class := classOf(agent, event)
				if ok && !state.NeedsInput() && state != domain.ActivityExited &&
					(class == hookTurnEnd || class == hookWork || class == hookResolved) {
					clears = true
				}
			}
		}
		names := make([]string, 0, len(events))
		for event := range events {
			names = append(names, event)
		}
		sort.Strings(names)
		for _, event := range names {
			t.Run(agent+"/"+event, func(t *testing.T) {
				if reason, ok := knownViolations[agent+" "+event]; ok {
					t.Skip(reason)
				}
				class := classOf(agent, event)
				if class == hookUnknown {
					t.Fatalf("installs %q, which is not an AO hook event; nothing maps it", event)
				}
				mapped := false
				for _, payload := range hookPayloads {
					state, ok := derive(event, []byte(payload))
					if !ok {
						continue
					}
					mapped = true
					switch class {
					case hookTurnStart, hookResolved:
						if state != domain.ActivityActive {
							t.Errorf("payload %s reads %s, want active", payload, state)
						}
					case hookTurnEnd:
						attention := slices.Contains(attentionTurnEnds[agent+" "+event], payload)
						if state != domain.ActivityIdle && (!attention || !state.NeedsInput()) {
							t.Errorf("payload %s reads %s, want idle: the turn ended", payload, state)
						}
					case hookWork:
						if state.NeedsInput() {
							t.Errorf("payload %s reads %s: tool traffic must not need input", payload, state)
						}
					case hookPermission:
						if !state.NeedsInput() {
							t.Errorf("payload %s reads %s, want a needs-input state", payload, state)
						}
					case hookAttention:
						if !state.NeedsInput() && state != domain.ActivityIdle {
							t.Errorf("payload %s reads %s, want needs input or idle", payload, state)
						}
					}
					if state.NeedsInput() && !clears {
						t.Errorf("payload %s reads %s, but no installed tool, turn-end or permission-resolved callback clears it", payload, state)
					}
				}
				if !mapped && class != hookMetadata && class != hookAttention {
					t.Errorf("installed, but no payload maps it to an activity state")
				}
			})
		}
	}

	// A native tool hook fires on every tool call, so its callback must never
	// read as needing input.
	if len(natives) < 20 {
		t.Fatalf("paired %d callbacks with native hook names, want the JSON and script configs", len(natives))
	}
	seen := map[nativeCallback]bool{}
	for _, n := range natives {
		if !nativeToolHook.MatchString(n.native) || seen[n] {
			continue
		}
		seen[n] = true
		t.Run(n.agent+"/native/"+n.native, func(t *testing.T) {
			if reason, ok := knownViolations[n.agent+" "+n.native]; ok {
				t.Skip(reason)
			}
			for _, payload := range hookPayloads {
				if state, ok := activitydispatch.Derivers[n.agent](n.event, []byte(payload)); ok && state.NeedsInput() {
					t.Errorf("tool hook %s runs `ao hooks %s %s`, which reads %s for payload %s", n.native, n.agent, n.event, state, payload)
				}
			}
		})
	}
}

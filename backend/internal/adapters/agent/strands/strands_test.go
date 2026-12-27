package strands

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func setup(t *testing.T, config string) (*Plugin, ports.LaunchConfig) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	path := filepath.Join(home, ".strands", "cli", "config.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if config == "{}" {
		config = `{"onboarding":{"version":1}}`
	} else if !strings.Contains(config, `"onboarding"`) {
		config = `{"onboarding":{"version":1},` + strings.TrimPrefix(config, "{")
	}
	if err := os.WriteFile(path, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	return &Plugin{resolvedBinary: "strands", versionCheck: func(context.Context, string) error { return nil }}, ports.LaunchConfig{SessionID: "ao-1", NativeSessionID: "native-1", DataDir: t.TempDir(), WorkspacePath: t.TempDir()}
}

func argValue(args []string, flag string) string {
	for i := range args {
		if args[i] == flag && i+1 < len(args) {
			return args[i+1]
		}
	}
	return ""
}

func TestLaunchPreservesDomainInstructionsAndDefaults(t *testing.T) {
	p, cfg := setup(t, `{"profile":{"instructions":"User domain instructions","model":"anthropic/model"}}`)
	cfg.Prompt = "--not-an-option"
	cfg.SystemPrompt = "Private AO instructions"
	cmd, err := p.GetLaunchCommand(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if got := argValue(cmd, "--prompt"); got != cfg.Prompt {
		t.Fatalf("prompt=%q", got)
	}
	if got := argValue(cmd, "--instructions"); got != "User domain instructions\n\nPrivate AO instructions" {
		t.Fatalf("instructions=%q", got)
	}
	if argValue(cmd, "--model") != "" {
		t.Fatal("overrode configured model")
	}
	if argValue(cmd, "--session-id") != "native-1" {
		t.Fatal(cmd)
	}
	if !strings.Contains(strings.Join(cmd, " "), "agentConfig.backgroundTasks=false") {
		t.Fatal("foreground dispatch is not enforced")
	}
	if argValue(cmd, "--memory") != "off" {
		t.Fatal("native memory would write files into the user's worktree")
	}
	if strings.Contains(strings.Join(cmd, " "), "--print") {
		t.Fatal("must remain interactive")
	}
	raw, err := os.ReadFile(filepath.Join(os.Getenv("HOME"), ".strands", "cli", "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "Private AO") {
		t.Fatal("mutated global config")
	}
}

func TestPermissionModesFailClosed(t *testing.T) {
	// Bypass still requires explicit native bypassPermissions; it must never be
	// inferred from AO's launch mode against a default native config.
	for _, mode := range []ports.PermissionMode{ports.PermissionModeBypassPermissions} {
		t.Run(string(mode), func(t *testing.T) {
			p, cfg := setup(t, `{}`)
			cfg.Permissions = mode
			if _, err := p.GetLaunchCommand(context.Background(), cfg); err == nil {
				t.Fatal("unsupported mode accepted")
			}
		})
	}
	for _, config := range []string{`{"permissions":{"mode":"bypassPermissions"}}`, `{"permissions":{"allow":["shell"]}}`, `{"agentProject":"./agent.ts"}`} {
		p, cfg := setup(t, config)
		var refused *ports.AgentConfigRefusedError
		if _, err := p.GetLaunchCommand(context.Background(), cfg); !errors.As(err, &refused) {
			t.Fatalf("config %s: err = %v, want a refusal the user can act on", config, err)
		}
	}
}

func TestLaunchRefusesProfileThatWouldOpenNativeSetup(t *testing.T) {
	p, cfg := setup(t, `{"onboarding":{"version":0}}`)
	cfg.Prompt = "task"
	if _, err := p.GetLaunchCommand(context.Background(), cfg); !errors.Is(err, ports.ErrAgentSetupRequired) {
		t.Fatalf("launch = %v, want setup required", err)
	}
}

func TestAutoAndAcceptEditsMapToAsk(t *testing.T) {
	// AO's Auto and Accept Edits have no native Strands equivalent, so they must
	// launch under Strands' default Ask policy (every action confirmed) rather
	// than being rejected. This is what lets Strands spawn from the standalone
	// composer, whose default launch mode is Auto.
	for _, mode := range []ports.PermissionMode{ports.PermissionModeAuto, ports.PermissionModeAcceptEdits} {
		t.Run(string(mode), func(t *testing.T) {
			p, cfg := setup(t, `{}`)
			cfg.Permissions = mode
			if _, err := p.GetLaunchCommand(context.Background(), cfg); err != nil {
				t.Fatalf("mode %s rejected: %v", mode, err)
			}
		})
	}
}

func TestExplicitNativeBypassMustMatchAO(t *testing.T) {
	p, cfg := setup(t, `{"permissions":{"mode":"bypassPermissions"}}`)
	cfg.Permissions = ports.PermissionModeBypassPermissions
	if _, err := p.GetLaunchCommand(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
}

func TestModelModuleDoesNotPretendToAcceptOverride(t *testing.T) {
	p, cfg := setup(t, `{"profile":{"modelModule":{"module":"./model.mjs"}}}`)
	cfg.Config.Model = "openai/other"
	if _, err := p.GetLaunchCommand(context.Background(), cfg); err == nil {
		t.Fatal("shadowed override accepted")
	}
}

func TestRestoreRequiresExactNativeCheckpointAndReappliesInstructions(t *testing.T) {
	p, cfg := setup(t, `{"profile":{"instructions":"DOMAIN"}}`)
	if _, err := p.GetLaunchCommand(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	ref := ports.SessionRef{ID: cfg.SessionID, DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "native-1"}}
	restore := ports.RestoreConfig{DataDir: cfg.DataDir, Session: ref, SystemPrompt: "FRESH_AFTER_KILL"}
	if _, ok, err := p.GetRestoreCommand(context.Background(), restore); err != nil || !ok {
		t.Fatalf("known launch without history must stay restorable: ok=%v err=%v", ok, err)
	}
	env := map[string]string{"AO_DATA_DIR": cfg.DataDir}
	if exists, err := p.NativeConversationExists(context.Background(), ref, "native-1", nil); err != nil || exists {
		t.Fatalf("missing checkpoint must start fresh: exists=%v err=%v", exists, err)
	}
	if _, err := p.NativeConversationExists(context.Background(), ports.SessionRef{}, "native-1", nil); err == nil {
		t.Fatal("unknown data dir reported as missing history")
	}
	unreported := restore
	unreported.Session.Metadata = nil
	if _, id, ok, err := p.GetRestoreCommandWithSessionID(context.Background(), unreported); err != nil || !ok || id != "native-1" {
		t.Fatalf("a launch AO never got the id for must use its record: id=%q ok=%v err=%v", id, ok, err)
	}
	fresh := cfg
	fresh.NativeSessionID = ""
	if cmd, err := p.GetLaunchCommand(context.Background(), fresh); err != nil || argValue(cmd, "--session-id") != "native-1" {
		t.Fatalf("a fresh start that may fail must keep the recorded id: %v %v", cmd, err)
	}
	path := checkpointPath(cfg.DataDir, "native-1")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"scope":"agent","schemaVersion":"1.0","data":{"messages":[{"role":"user","content":[{"text":"initial task"}]}]}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd, ok, err := p.GetRestoreCommand(context.Background(), restore)
	if err != nil || !ok {
		t.Fatalf("restore=%v %v", ok, err)
	}
	if argValue(cmd, "--session-id") != "native-1" || argValue(cmd, "--instructions") != "DOMAIN\n\nFRESH_AFTER_KILL" || argValue(cmd, "--memory") != "off" {
		t.Fatal(cmd)
	}
	if exists, err := p.NativeConversationExists(context.Background(), ports.SessionRef{}, "native-1", env); err != nil || !exists {
		t.Fatalf("saved conversation not found: exists=%v err=%v", exists, err)
	}
	if cmd, id, ok, err := p.GetRestoreCommandWithSessionID(context.Background(), unreported); err != nil || !ok || id != "native-1" || argValue(cmd, "--session-id") != id {
		t.Fatalf("a saved conversation AO never got the id for was not found: %v id=%q ok=%v err=%v", cmd, id, ok, err)
	}
	info, ok, err := p.SessionInfo(context.Background(), ref)
	if err != nil || !ok || info.AgentSessionID != "native-1" {
		t.Fatalf("info=%+v %v %v", info, ok, err)
	}
	restore.Session.WorkspacePath = t.TempDir()
	if _, ok, err := p.GetRestoreCommand(context.Background(), restore); err == nil || ok {
		t.Fatal("workspace mismatch accepted")
	}
	if cmd, err := p.GetLaunchCommand(context.Background(), fresh); err != nil || argValue(cmd, "--session-id") == "native-1" {
		t.Fatalf("a fresh start must not reopen a saved conversation: %v %v", cmd, err)
	}
}

func TestInvalidIDsAndRestrictions(t *testing.T) {
	for _, id := range []string{"../escape", "-flag", "UPPER", "a/b", ""} {
		p, cfg := setup(t, `{}`)
		cfg.NativeSessionID = id
		if id == "" {
			cfg.SessionID = "../escape"
		}
		if _, err := p.GetLaunchCommand(context.Background(), cfg); err == nil {
			t.Fatalf("accepted %q", id)
		}
	}
	p, cfg := setup(t, `{}`)
	cfg.AllowedTools = []string{"read"}
	if _, err := p.GetLaunchCommand(context.Background(), cfg); err == nil {
		t.Fatal("ignored restrictions")
	}
}

// AO session ids carry the project prefix, which keeps dots and case.
func TestDottedAndMixedCaseAOSessionIDsLaunchAndRestore(t *testing.T) {
	for _, id := range []string{"next.js-1", "MyApp-2", "a.b_c-3"} {
		t.Run(id, func(t *testing.T) {
			p, cfg := setup(t, `{}`)
			cfg.SessionID = id
			if _, err := p.GetLaunchCommand(context.Background(), cfg); err != nil {
				t.Fatalf("launch rejected %q: %v", id, err)
			}
			ref := ports.SessionRef{ID: id, DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "native-1"}}
			if _, ok, err := p.SessionInfo(context.Background(), ref); err != nil || ok {
				t.Fatalf("session info before history = %v, %v; want not found", ok, err)
			}
			path := checkpointPath(cfg.DataDir, "native-1")
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(`{"scope":"agent","schemaVersion":"1.0","data":{"messages":[{"role":"user","content":[{"text":"task"}]}]}}`), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{DataDir: cfg.DataDir, Session: ref}); err != nil || !ok {
				t.Fatalf("restore %q = %v, %v", id, ok, err)
			}
			if info, ok, err := p.SessionInfo(context.Background(), ref); err != nil || !ok || info.AgentSessionID != "native-1" {
				t.Fatalf("session info %q = %+v, %v, %v", id, info, ok, err)
			}
		})
	}
	for _, id := range []string{"", ".hidden", "a..b", "a.", "../escape", "a/b", `a\b`, strings.Repeat("a", 201)} {
		p, cfg := setup(t, `{}`)
		cfg.SessionID = id
		if _, err := p.GetLaunchCommand(context.Background(), cfg); err == nil {
			t.Errorf("launch accepted AO session id %q", id)
		}
	}
}

func TestPromptFileAndContext(t *testing.T) {
	p, cfg := setup(t, `{}`)
	cfg.SystemPromptFile = filepath.Join(t.TempDir(), "prompt")
	if _, err := p.GetLaunchCommand(context.Background(), cfg); err == nil {
		t.Fatal("missing prompt ignored")
	}
	if err := os.WriteFile(cfg.SystemPromptFile, []byte("FILE PRIVATE"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd, err := p.GetLaunchCommand(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if argValue(cmd, "--instructions") != "FILE PRIVATE" {
		t.Fatal(cmd)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := p.GetLaunchCommand(ctx, cfg); err == nil {
		t.Fatal("ignored cancellation")
	}
}

func TestExitedAgentRunsUnderSupervisor(t *testing.T) {
	if got := New().ExitDetectionMode(); got != ports.AgentExitDetectionSupervisor {
		t.Fatalf("exit detection = %q, want supervisor so later messages cannot reach a shell", got)
	}
}

func TestConfigSpecAndManifest(t *testing.T) {
	p := New()
	spec, err := p.GetConfigSpec(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(spec.Fields) != 1 || spec.Fields[0].Key != "model" {
		t.Fatal(spec)
	}
	if p.Manifest().ID != "strands" {
		t.Fatal(p.Manifest())
	}
	if got, _ := p.GetPromptDeliveryStrategy(context.Background(), ports.LaunchConfig{}); got != ports.PromptDeliveryInCommand {
		t.Fatal(got)
	}
}

func TestLaunchLocatorHasOnlyOwnedMetadata(t *testing.T) {
	p, cfg := setup(t, `{}`)
	_, err := p.GetLaunchCommand(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(locatorPath(cfg.DataDir, cfg.SessionID))
	if err != nil {
		t.Fatal(err)
	}
	var actual map[string]string
	if err := json.Unmarshal(data, &actual); err != nil {
		t.Fatal(err)
	}
	expected := map[string]string{"nativeSessionId": "native-1", "workspace": cfg.WorkspacePath}
	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("got=%v", actual)
	}
}

func TestMalformedMessageHistoryCannotRestoreOrPublishIdentity(t *testing.T) {
	for _, messages := range []string{`null`, `{}`, `"text"`, `[]`, `[null]`, `[{"role":"system","content":[{"text":"x"}]}]`, `[{"role":"user","content":{}}]`, `[{"role":"user","content":[]}]`, `[{"role":"user","content":[null]}]`, `[{"role":"user","content":[{}]}]`, `[{"role":"user","content":[{"text":42}]}]`, `[{"role":"user","content":[{"text":null}]}]`} {
		t.Run(messages, func(t *testing.T) {
			p, cfg := setup(t, `{}`)
			if _, err := p.GetLaunchCommand(context.Background(), cfg); err != nil {
				t.Fatal(err)
			}
			path := checkpointPath(cfg.DataDir, cfg.NativeSessionID)
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			body := `{"scope":"agent","schemaVersion":"1.0","data":{"messages":` + messages + `}}`
			if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
			ref := ports.SessionRef{ID: cfg.SessionID, DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: cfg.NativeSessionID}}
			if _, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{DataDir: cfg.DataDir, Session: ref}); err == nil || ok {
				t.Fatal("malformed history accepted for restore")
			}
			if _, ok, err := p.SessionInfo(context.Background(), ref); err == nil || ok {
				t.Fatal("malformed history published native identity")
			}
		})
	}
}

func TestUnsupportedCustomShellSetup(t *testing.T) {
	for _, config := range []string{
		`{"profile":{"agentConfig":{"systemPrompt":"shadow"}}}`,
		`{"profile":{"agentConfigModules":[{"kind":"agent-config","module":"./custom.mjs"}]}}`,
		`{"profile":{"interventions":{"custom":{"module":"./custom.mjs"}}}}`,
		`{"profile":{"interventionModules":[{"kind":"intervention","module":"./custom.mjs"}]}}`,
		`{"profile":{"mcpServers":{"custom":{"command":"custom-mcp"}}}}`,
		`{"profile":{"plugins":[{"kind":"plugin","module":"./custom.mjs"}]}}`,
		`{"profile":{"tools":[{"kind":"tool","module":"./custom.mjs"}]}}`,
		`{"profile":{"subagents":[{"kind":"subagent","module":"./custom.mjs"}]}}`,
		`{"profile":{"sandbox":{"kind":"sandbox","module":"./custom.mjs"}}}`,
		`{"profile":{"builtinTools":{"shell":{"description":"custom"}}}}`,
	} {
		p, cfg := setup(t, config)
		var refused *ports.AgentConfigRefusedError
		if _, err := p.GetLaunchCommand(context.Background(), cfg); !errors.As(err, &refused) {
			t.Fatalf("config %s: err = %v, want a refusal the user can act on", config, err)
		}
	}
	for _, config := range []string{`{"profile":{"builtinTools":{"shell":false}}}`, `{"profile":{"builtinTools":["read"]}}`} {
		p, cfg := setup(t, config)
		if _, err := p.GetLaunchCommand(context.Background(), cfg); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRuntimeLaunchEnvFencesNativeHomeAndDisablesMCPDiscovery(t *testing.T) {
	p, cfg := setup(t, `{}`)
	validatedHome := os.Getenv("HOME")
	if _, err := p.GetLaunchCommand(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": t.TempDir(), "USERPROFILE": t.TempDir(), "STRANDS_CLI_MCP_DISCOVERY": "on"}
	p.AugmentRuntimeLaunchEnv(env, t.TempDir(), "ao-1", "launch-1")
	if env["HOME"] != validatedHome || env["USERPROFILE"] != validatedHome {
		t.Fatalf("native home was not fenced: %#v", env)
	}
	if env["STRANDS_CLI_MCP_DISCOVERY"] != "off" {
		t.Fatalf("MCP discovery = %q; want off", env["STRANDS_CLI_MCP_DISCOVERY"])
	}
}

// Strands 0.2.x crashes loading any plugin on Node with synchronous module
// hooks; every launch must preload AO's workaround and keep existing options.
func TestRuntimeLaunchEnvPreloadsNodeHookWorkaround(t *testing.T) {
	p, cfg := setup(t, `{}`)
	if _, err := p.GetLaunchCommand(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	preload, err := os.ReadFile(nodePreloadPath(cfg.DataDir))
	if err != nil || string(preload) != string(nodePreloadSource) {
		t.Fatalf("preload not installed: %v", err)
	}
	env := map[string]string{"NODE_OPTIONS": "--max-old-space-size=4096"}
	p.AugmentRuntimeLaunchEnv(env, cfg.DataDir, "ao-1", "launch-1")
	preloadURLPath := "/" + strings.TrimPrefix(filepath.ToSlash(nodePreloadPath(cfg.DataDir)), "/")
	want := `--import "` + (&url.URL{Scheme: "file", Path: preloadURLPath}).String() + `"`
	if !strings.HasPrefix(env["NODE_OPTIONS"], want) || !strings.HasSuffix(env["NODE_OPTIONS"], "--max-old-space-size=4096") {
		t.Fatalf("NODE_OPTIONS = %q", env["NODE_OPTIONS"])
	}
	p.AugmentRuntimeLaunchEnv(env, cfg.DataDir, "ao-1", "launch-2")
	if strings.Count(env["NODE_OPTIONS"], "--import") != 1 {
		t.Fatalf("preload duplicated: %q", env["NODE_OPTIONS"])
	}
	t.Setenv("NODE_OPTIONS", "--from-daemon")
	cleared := map[string]string{"NODE_OPTIONS": ""}
	p.AugmentRuntimeLaunchEnv(cleared, cfg.DataDir, "ao-1", "launch-3")
	if cleared["NODE_OPTIONS"] != want {
		t.Fatalf("an empty launch value kept the daemon's options: %q", cleared["NODE_OPTIONS"])
	}
}

func TestResolveBinaryRefusesACachedCLIReplacedByAnotherVersion(t *testing.T) {
	p, _ := setup(t, `{}`)
	p.versionCheck = func(context.Context, string) error { return errors.New("wrong version") }
	if path, err := p.ResolveBinary(context.Background()); err == nil {
		t.Fatalf("resolved %q without the supported version", path)
	}
}

func TestNodePreloadHidesSynchronousModuleHooks(t *testing.T) {
	t.Setenv("AO_STRANDS_NODE_HOOK_WORKAROUND", "1")
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	path := filepath.Join(t.TempDir(), "ao-node-hooks.mjs")
	if err := os.WriteFile(path, nodePreloadSource, 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(node, "--import", (&url.URL{Scheme: "file", Path: filepath.ToSlash(path)}).String(),
		"--input-type=module", "-e", `import * as m from "node:module"; console.log(typeof m.registerHooks, typeof m.register)`).CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) != "undefined function" {
		t.Fatalf("preload output %q, %v", out, err)
	}
}

// The preload must not leak into project Node children: an older Node rejects
// --import in NODE_OPTIONS, and children never need the Strands workaround.
func TestNodePreloadLeavesChildNodeOptionsAsLaunched(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	dataDir := t.TempDir()
	path := nodePreloadPath(dataDir)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nodePreloadSource, 0o600); err != nil {
		t.Fatal(err)
	}
	child := `const { execFileSync } = require("node:child_process");
process.stdout.write(execFileSync(process.execPath, ["-p", "JSON.stringify(process.env.NODE_OPTIONS ?? null)"], { encoding: "utf8" }));`
	preload := withNodePreload("", path)
	for _, tc := range []struct{ options, want string }{
		{preload + " --max-old-space-size=4096", `"--max-old-space-size=4096"`},
		{preload, "null"},
	} {
		options := tc.options
		cmd := exec.Command(node, "-e", child)
		cmd.Env = append(os.Environ(), "NODE_OPTIONS="+options, "AO_STRANDS_NODE_HOOK_WORKAROUND=1")
		out, err := cmd.CombinedOutput()
		if err != nil || strings.TrimSpace(string(out)) != tc.want {
			t.Fatalf("child NODE_OPTIONS with %q = %q, %v; want %s", options, out, err, tc.want)
		}
	}
}

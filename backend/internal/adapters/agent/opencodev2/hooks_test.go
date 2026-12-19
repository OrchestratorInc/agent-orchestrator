package opencodev2

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestGetAgentHooksInstallsV2AndRemovesOnlyManagedV1(t *testing.T) {
	workspace := t.TempDir()
	ctx := context.Background()
	userPlugin := filepath.Join(workspace, ".opencode", "plugins", "user.ts")
	writeV2TestFile(t, userPlugin, "export default { id: 'user' }\n", 0o600)

	if err := opencode.New().GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatalf("install v1 setup: %v", err)
	}
	if err := New().GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatalf("install v2: %v", err)
	}
	if err := New().GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatalf("reinstall v2: %v", err)
	}

	if installed, err := New().AreHooksInstalled(ctx, workspace); err != nil || !installed {
		t.Fatalf("AreHooksInstalled = (%v, %v), want (true, nil)", installed, err)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".opencode", "plugins", "ao-activity.ts")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("managed v1 plugin survived v2 install: %v", err)
	}
	if data, err := os.ReadFile(userPlugin); err != nil || string(data) != "export default { id: 'user' }\n" {
		t.Fatalf("user plugin changed: data=%q err=%v", data, err)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".opencode", "skills", "using-ao", "SKILL.md")); err != nil {
		t.Fatalf("shared using-ao skill missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".opencode", "skills", "bug-triage", "SKILL.md")); err != nil {
		t.Fatalf("bug-triage skill missing: %v", err)
	}

	if err := New().UninstallHooks(ctx, workspace); err != nil {
		t.Fatalf("uninstall v2: %v", err)
	}
	if installed, err := New().AreHooksInstalled(ctx, workspace); err != nil || installed {
		t.Fatalf("AreHooksInstalled after uninstall = (%v, %v), want (false, nil)", installed, err)
	}
	if _, err := os.Stat(userPlugin); err != nil {
		t.Fatalf("uninstall removed user plugin: %v", err)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".opencode", "skills", "using-ao")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("managed skill survived uninstall: %v", err)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".opencode", "skills", "bug-triage")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("bug-triage skill survived uninstall: %v", err)
	}
}

func TestV2HooksRejectOwnedPathCollision(t *testing.T) {
	workspace := t.TempDir()
	v2Path := filepath.Join(workspace, ".opencode", "plugins", "ao-activity-v2.ts")
	writeV2TestFile(t, v2Path, "export default { id: 'user-v2-path' }\n", 0o600)

	err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace})
	if err == nil {
		t.Fatal("GetAgentHooks overwrote foreign v2 path")
	}
	data, readErr := os.ReadFile(v2Path)
	if readErr != nil || string(data) != "export default { id: 'user-v2-path' }\n" {
		t.Fatalf("foreign file changed: data=%q err=%v", data, readErr)
	}
	if err := New().UninstallHooks(context.Background(), workspace); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(v2Path); err != nil || string(data) != "export default { id: 'user-v2-path' }\n" {
		t.Fatalf("uninstall changed foreign v2 file: data=%q err=%v", data, err)
	}
}

func TestV2HooksSuccessfulInstallPreservesForeignV1Plugin(t *testing.T) {
	workspace := t.TempDir()
	v1Path := filepath.Join(workspace, ".opencode", "plugins", "ao-activity.ts")
	foreign := "export default { id: 'user-v1-path' }\n"
	writeV2TestFile(t, v1Path, foreign, 0o600)

	p := New()
	if err := p.GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatalf("GetAgentHooks: %v", err)
	}
	if installed, err := p.AreHooksInstalled(context.Background(), workspace); err != nil || !installed {
		t.Fatalf("v2 install = (%v, %v), want (true, nil)", installed, err)
	}
	if data, err := os.ReadFile(v1Path); err != nil || string(data) != foreign {
		t.Fatalf("successful v2 install changed foreign v1-path plugin: data=%q err=%v", data, err)
	}
}

func TestV2HooksValidateWorkspaceAndContext(t *testing.T) {
	p := New()
	if err := p.GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{}); err == nil {
		t.Fatal("GetAgentHooks accepted blank workspace")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := p.GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: t.TempDir()}); !errors.Is(err, context.Canceled) {
		t.Fatalf("GetAgentHooks canceled error = %v", err)
	}
}

func TestManagedV2PluginLoadsWithoutWorkspaceNodeModules(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("plugin loading fixture uses Unix PATH semantics")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	writeV2TestFile(t, modulePath, string(source), 0o600)
	harness := writeV2Harness(t, fixture)

	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "single")
	cmd.Env = append(envWithoutPath(os.Environ()), "PATH="+t.TempDir())
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("standalone managed plugin did not load: %v\n%s", err, output)
	}
}

func TestManagedV2PluginReportsLifecycleInOrderAndIgnoresHookFailures(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	// This test exercises lifecycle ordering through a Node-based fake ao, whose
	// cold startup can exceed the production bound under loaded CI. The dedicated
	// timeout test below runs the unmodified source.
	source = []byte(strings.Replace(string(source), "const HOOK_TIMEOUT_MS = 1_250", "const HOOK_TIMEOUT_MS = 10_000", 1))
	writeV2TestFile(t, modulePath, string(source), 0o600)
	capture := filepath.Join(fixture, "calls.jsonl")
	writeV2TestFile(t, filepath.Join(fixture, "ao"), `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.AO_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, launch: process.env.AO_RUNTIME_LAUNCH_ID }) + "\n");
  process.exit(9);
});
`, 0o755)
	harness := writeV2Harness(t, fixture)
	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "lifecycle")
	cmd.Env = append(os.Environ(),
		"PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"),
		"AO_TEST_CAPTURE="+capture,
		"AO_RUNTIME_LAUNCH_ID=launch-v2-7",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed despite hook exit 9: %v\n%s", err, output)
	}

	calls := readV2HookCalls(t, capture)
	wantEvents := []string{"session-start", "user-prompt-submit", "active", "pre-tool-use", "permission-blocked", "permission-resolved", "stop", "user-prompt-submit", "active", "stop", "user-prompt-submit", "active", "stop", "user-prompt-submit", "active", "stop"}
	if len(calls) != len(wantEvents) {
		t.Fatalf("calls = %#v, want %d", calls, len(wantEvents))
	}
	for i, event := range wantEvents {
		if !reflect.DeepEqual(calls[i].Args, []string{"hooks", "opencode-v2", event}) {
			t.Fatalf("call %d args = %#v, want hooks/opencode-v2/%s", i, calls[i].Args, event)
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(calls[i].Input)), &payload); err != nil {
			t.Fatalf("call %d payload: %v", i, err)
		}
		if payload["session_id"] != "ses_native_v2" || payload["launch_id"] != "launch-v2-7" {
			t.Fatalf("call %d payload = %#v", i, payload)
		}
		if calls[i].Launch != "launch-v2-7" {
			t.Fatalf("call %d launch env = %q", i, calls[i].Launch)
		}
	}

	missing := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "single")
	missing.Env = append(envWithoutPath(os.Environ()), "PATH="+t.TempDir(), "AO_RUNTIME_LAUNCH_ID=launch-missing")
	if output, err := missing.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed with ao missing: %v\n%s", err, output)
	}
}

func TestManagedV2PluginFiltersChildSessionsByParentID(t *testing.T) {
	// Subagents arrive on the same bus; the embedded plugin must track them from
	// session.created(parentID) and never report a child id as the identity.
	for _, marker := range []string{"parentID", "childSessions", "isChildSession", "resolveSessionID"} {
		if !strings.Contains(v2PluginSource, marker) {
			t.Fatalf("managed v2 plugin does not filter child sessions (%q missing)", marker)
		}
	}
}

func TestManagedV2PluginFiltersChildSessions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	source = []byte(strings.Replace(string(source), "const HOOK_TIMEOUT_MS = 1_250", "const HOOK_TIMEOUT_MS = 10_000", 1))
	writeV2TestFile(t, modulePath, string(source), 0o600)
	capture := filepath.Join(fixture, "calls.jsonl")
	writeV2TestFile(t, filepath.Join(fixture, "ao"), `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.AO_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, launch: process.env.AO_RUNTIME_LAUNCH_ID }) + "\n");
  process.exit(9);
});
`, 0o755)
	harness := writeV2Harness(t, fixture)
	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "subagents")
	cmd.Env = append(os.Environ(),
		"PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"),
		"AO_TEST_CAPTURE="+capture,
		"AO_RUNTIME_LAUNCH_ID=launch-v2-7",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed: %v\n%s", err, output)
	}

	calls := readV2HookCalls(t, capture)
	// Child execution/tool activity folds onto the parent as plain active; child
	// permission dialogs surface on the parent; child turn boundaries are
	// dropped. The parent turn still emits its own start/activity/tool pair/stop.
	wantEvents := []string{"session-start", "active", "active", "permission-blocked", "permission-resolved", "active", "pre-tool-use", "post-tool-use", "stop"}
	if len(calls) != len(wantEvents) {
		t.Fatalf("calls = %#v, want %d", calls, len(wantEvents))
	}
	payloads := make([]map[string]any, len(calls))
	for i, event := range wantEvents {
		if !reflect.DeepEqual(calls[i].Args, []string{"hooks", "opencode-v2", event}) {
			t.Fatalf("call %d args = %#v, want hooks/opencode-v2/%s", i, calls[i].Args, event)
		}
		if strings.Contains(calls[i].Input, "ses_child") || strings.Contains(calls[i].Input, "ses_grandchild") {
			t.Fatalf("call %d leaked a child session id: %s", i, calls[i].Input)
		}
		if err := json.Unmarshal([]byte(strings.TrimSpace(calls[i].Input)), &payloads[i]); err != nil {
			t.Fatalf("call %d payload: %v", i, err)
		}
		if payloads[i]["session_id"] != "ses_parent" {
			t.Fatalf("call %d session_id = %#v, want the parent id", i, payloads[i]["session_id"])
		}
	}
	// A child tool must not donate its tool identity to the parent's flight.
	if got, ok := payloads[2]["tool_name"]; ok && got != "" {
		t.Fatalf("child tool active carried tool_name %#v, want none", got)
	}
	// Parent tools keep the identity the step timeline needs, on a matched pair.
	if payloads[6]["tool_name"] != "read" || payloads[6]["tool_use_id"] != "tool_parent" {
		t.Fatalf("parent tool pre payload = %#v, want read/tool_parent", payloads[6])
	}
	if payloads[7]["tool_name"] != "read" || payloads[7]["tool_use_id"] != "tool_parent" {
		t.Fatalf("parent tool post payload = %#v, want read/tool_parent", payloads[7])
	}
}

func TestManagedV2PluginWiresToolEvents(t *testing.T) {
	// Tool calls must be reported as tool-use events with the upstream call id:
	// the lifecycle only tracks flights and steps for these event names. A failed
	// or interrupted tool is closed by name, so the payload carries both.
	for _, marker := range []string{
		`report("pre-tool-use"`,
		`report(failed ? "post-tool-use-failure" : "post-tool-use"`,
		`input.status === "error"`,
		`input.error != null`,
		"input.id",
		"failOpenTools",
		// Nested Code Mode executions reuse the outer call id, so one id is one
		// lifecycle: nesting depth, and a completion that does not empty it
		// reports nothing.
		".depth > 1",
		"entry.depth--",
	} {
		if !strings.Contains(v2PluginSource, marker) {
			t.Fatalf("managed v2 plugin missing tool-event wiring %q", marker)
		}
	}
	if strings.Contains(v2PluginSource, "input.input") {
		t.Fatal("managed v2 plugin forwards tool arguments")
	}
}

func TestManagedV2PluginReportsToolEvents(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	source = []byte(strings.Replace(string(source), "const HOOK_TIMEOUT_MS = 1_250", "const HOOK_TIMEOUT_MS = 10_000", 1))
	writeV2TestFile(t, modulePath, string(source), 0o600)
	capture := filepath.Join(fixture, "calls.jsonl")
	writeV2TestFile(t, filepath.Join(fixture, "ao"), `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.AO_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, launch: process.env.AO_RUNTIME_LAUNCH_ID }) + "\n");
  process.exit(9);
});
`, 0o755)
	harness := writeV2Harness(t, fixture)
	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "tools")
	cmd.Env = append(os.Environ(),
		"PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"),
		"AO_TEST_CAPTURE="+capture,
		"AO_RUNTIME_LAUNCH_ID=launch-v2-7",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed: %v\n%s", err, output)
	}

	calls := readV2HookCalls(t, capture)
	wantEvents := []string{"session-start", "active", "pre-tool-use", "post-tool-use", "pre-tool-use", "post-tool-use-failure", "pre-tool-use", "post-tool-use-failure", "stop"}
	if len(calls) != len(wantEvents) {
		t.Fatalf("calls = %#v, want %d", calls, len(wantEvents))
	}
	for i, event := range wantEvents {
		if !reflect.DeepEqual(calls[i].Args, []string{"hooks", "opencode-v2", event}) {
			t.Fatalf("call %d args = %#v, want hooks/opencode-v2/%s", i, calls[i].Args, event)
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(calls[i].Input)), &payload); err != nil {
			t.Fatalf("call %d payload: %v", i, err)
		}
		if payload["session_id"] != "ses_tools" {
			t.Fatalf("call %d session_id = %#v", i, payload["session_id"])
		}
		for _, leaked := range []string{"args", "input", "result", "error"} {
			if _, ok := payload[leaked]; ok {
				t.Fatalf("call %d forwarded tool payload field %q: %#v", i, leaked, payload)
			}
		}
	}
	// The call id is stable across the pair, so the step opens and closes.
	for i, want := range []struct {
		name string
		id   string
	}{
		{"bash", "call_1"},
		{"bash", "call_1"},
		{"read", "call_2"},
		{"read", "call_2"},
		{"code", "call_3"},
		{"code", "call_3"},
	} {
		payload := map[string]any{}
		if err := json.Unmarshal([]byte(strings.TrimSpace(calls[i+2].Input)), &payload); err != nil {
			t.Fatalf("call %d payload: %v", i+1, err)
		}
		if payload["tool_name"] != want.name || payload["tool_use_id"] != want.id {
			t.Fatalf("call %d = %#v, want %s/%s", i+1, payload, want.name, want.id)
		}
	}
}

func TestManagedV2PluginKeepsNestedExecutionsOnOneLifecycle(t *testing.T) {
	// Code Mode nested executions reuse the outer call's id. They must not
	// overwrite the entry, close another running tool's step early, or leave the
	// outer call untracked for the interruption sweep.
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	source = []byte(strings.Replace(string(source), "const HOOK_TIMEOUT_MS = 1_250", "const HOOK_TIMEOUT_MS = 10_000", 1))
	writeV2TestFile(t, modulePath, string(source), 0o600)
	capture := filepath.Join(fixture, "calls.jsonl")
	writeV2TestFile(t, filepath.Join(fixture, "ao"), `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.AO_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, launch: process.env.AO_RUNTIME_LAUNCH_ID }) + "\n");
  process.exit(9);
});
`, 0o755)
	harness := writeV2Harness(t, fixture)
	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "nested")
	cmd.Env = append(os.Environ(),
		"PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"),
		"AO_TEST_CAPTURE="+capture,
		"AO_RUNTIME_LAUNCH_ID=launch-v2-7",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed: %v\n%s", err, output)
	}

	calls := readV2HookCalls(t, capture)
	// Exactly one pre for the outer call (nested starts do not re-report), one
	// post when its nesting empties, and the interrupted second call swept as a
	// failure even though one of its nested executions had already completed.
	wantEvents := []string{"session-start", "pre-tool-use", "post-tool-use", "pre-tool-use", "post-tool-use-failure", "stop"}
	if len(calls) != len(wantEvents) {
		t.Fatalf("calls = %#v, want %d", calls, len(wantEvents))
	}
	for i, event := range wantEvents {
		if !reflect.DeepEqual(calls[i].Args, []string{"hooks", "opencode-v2", event}) {
			t.Fatalf("call %d args = %#v, want hooks/opencode-v2/%s", i, calls[i].Args, event)
		}
	}
	// Both reported events carry the shared outer call id.
	for _, want := range []struct {
		index int
		id    string
	}{
		{1, "call_outer"},
		{2, "call_outer"},
		{3, "call_left"},
		{4, "call_left"},
	} {
		var payload map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(calls[want.index].Input)), &payload); err != nil {
			t.Fatalf("call %d payload: %v", want.index, err)
		}
		if payload["tool_use_id"] != want.id {
			t.Fatalf("call %d tool_use_id = %#v, want %s", want.index, payload["tool_use_id"], want.id)
		}
	}
}

func TestManagedV2PluginClosesToolStepsLeftOpenByAnInterruptedTurn(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	source = []byte(strings.Replace(string(source), "const HOOK_TIMEOUT_MS = 1_250", "const HOOK_TIMEOUT_MS = 10_000", 1))
	writeV2TestFile(t, modulePath, string(source), 0o600)
	capture := filepath.Join(fixture, "calls.jsonl")
	writeV2TestFile(t, filepath.Join(fixture, "ao"), `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.AO_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, launch: process.env.AO_RUNTIME_LAUNCH_ID }) + "\n");
  process.exit(9);
});
`, 0o755)
	harness := writeV2Harness(t, fixture)
	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "interrupted")
	cmd.Env = append(os.Environ(),
		"PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"),
		"AO_TEST_CAPTURE="+capture,
		"AO_RUNTIME_LAUNCH_ID=launch-v2-7",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed: %v\n%s", err, output)
	}

	calls := readV2HookCalls(t, capture)
	// The interrupted execution never delivers the tool's after hook, so the
	// turn boundary must close its step, or AO shows it running forever.
	wantEvents := []string{"session-start", "pre-tool-use", "post-tool-use-failure", "stop"}
	if len(calls) != len(wantEvents) {
		t.Fatalf("calls = %#v, want %d", calls, len(wantEvents))
	}
	for i, event := range wantEvents {
		if !reflect.DeepEqual(calls[i].Args, []string{"hooks", "opencode-v2", event}) {
			t.Fatalf("call %d args = %#v, want hooks/opencode-v2/%s", i, calls[i].Args, event)
		}
	}
	// The failure carries the same identity the step was opened with.
	var closed map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(calls[2].Input)), &closed); err != nil {
		t.Fatalf("close payload: %v", err)
	}
	if closed["tool_name"] != "bash" || closed["tool_use_id"] != "call_open" {
		t.Fatalf("close payload = %#v, want bash/call_open", closed)
	}
}

func TestManagedV2PluginBoundsHungHook(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}
	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	writeV2TestFile(t, modulePath, string(source), 0o600)
	writeV2TestFile(t, filepath.Join(fixture, "ao"), "#!/bin/sh\nexec sleep 10\n", 0o755)
	harness := writeV2Harness(t, fixture)

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, harness, modulePath, workspace, "single")
	cmd.Env = append(os.Environ(), "PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"))
	started := time.Now()
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("plugin harness failed on hung hook after %v: %v\n%s", time.Since(started), err, output)
	}
	if elapsed := time.Since(started); elapsed >= 3*time.Second {
		t.Fatalf("hung hook blocked plugin for %v, want under 3s", elapsed)
	}
}

type v2HookCall struct {
	Args   []string `json:"args"`
	CWD    string   `json:"cwd"`
	Input  string   `json:"input"`
	Launch string   `json:"launch"`
}

func readV2HookCalls(t *testing.T, path string) []v2HookCall {
	t.Helper()
	f, err := os.Open(path) //nolint:gosec // test-owned path
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var calls []v2HookCall
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		var call v2HookCall
		if err := json.Unmarshal(scanner.Bytes(), &call); err != nil {
			t.Fatal(err)
		}
		calls = append(calls, call)
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	return calls
}

func TestManagedV2PluginReportsUserPrompts(t *testing.T) {
	// Prompt boundaries come from user inbox items only, deduped per item, and a
	// turn emits one stop so a completed checkpoint is not marked unsettled.
	for _, marker := range []string{"session.inbox.enqueued", `item?.type !== "user"`, "seenInboxItems", "reportStop"} {
		if !strings.Contains(v2PluginSource, marker) {
			t.Fatalf("managed v2 plugin missing prompt wiring %q", marker)
		}
	}
	// A turn's boundary is its execution terminal. Status idle can land between
	// the steps of a running execution, so it may not end the turn once the
	// session reports executions, and only a prompt may reopen a seen turn. Work
	// reported after the stop settles with a non-boundary idle instead.
	for _, marker := range []string{"executionSessions", "promptedSessions", "reopenedSessions", `report("idle"`} {
		if !strings.Contains(v2PluginSource, marker) {
			t.Fatalf("managed v2 plugin missing turn-boundary wiring %q", marker)
		}
	}
}

func TestManagedV2PluginReportsPromptsOnceAndStopsOnce(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	source = []byte(strings.Replace(string(source), "const HOOK_TIMEOUT_MS = 1_250", "const HOOK_TIMEOUT_MS = 10_000", 1))
	writeV2TestFile(t, modulePath, string(source), 0o600)
	capture := filepath.Join(fixture, "calls.jsonl")
	writeV2TestFile(t, filepath.Join(fixture, "ao"), `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.AO_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, launch: process.env.AO_RUNTIME_LAUNCH_ID }) + "\n");
  process.exit(9);
});
`, 0o755)
	harness := writeV2Harness(t, fixture)
	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "prompts")
	cmd.Env = append(os.Environ(),
		"PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"),
		"AO_TEST_CAPTURE="+capture,
		"AO_RUNTIME_LAUNCH_ID=launch-v2-7",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed: %v\n%s", err, output)
	}

	calls := readV2HookCalls(t, capture)
	wantEvents := []string{"session-start", "user-prompt-submit", "active", "stop", "user-prompt-submit", "active", "stop"}
	if len(calls) != len(wantEvents) {
		t.Fatalf("calls = %#v, want %d", calls, len(wantEvents))
	}
	payloads := make([]map[string]any, len(calls))
	for i, event := range wantEvents {
		if !reflect.DeepEqual(calls[i].Args, []string{"hooks", "opencode-v2", event}) {
			t.Fatalf("call %d args = %#v, want hooks/opencode-v2/%s", i, calls[i].Args, event)
		}
		if err := json.Unmarshal([]byte(strings.TrimSpace(calls[i].Input)), &payloads[i]); err != nil {
			t.Fatalf("call %d payload: %v", i, err)
		}
		if payloads[i]["session_id"] != "ses_prompts" {
			t.Fatalf("call %d session_id = %#v", i, payloads[i]["session_id"])
		}
	}
	for _, index := range []int{1, 4} {
		want := "hello"
		if index == 4 {
			want = "again"
		}
		if payloads[index]["prompt"] != want {
			t.Fatalf("call %d prompt = %#v, want %q", index, payloads[index]["prompt"], want)
		}
		for _, leaked := range []string{"files", "metadata"} {
			if _, ok := payloads[index][leaked]; ok {
				t.Fatalf("call %d forwarded %q: %#v", index, leaked, payloads[index])
			}
		}
	}
}

func TestManagedV2PluginStopsOncePerTurn(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	source = []byte(strings.Replace(string(source), "const HOOK_TIMEOUT_MS = 1_250", "const HOOK_TIMEOUT_MS = 10_000", 1))
	writeV2TestFile(t, modulePath, string(source), 0o600)
	capture := filepath.Join(fixture, "calls.jsonl")
	writeV2TestFile(t, filepath.Join(fixture, "ao"), `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.AO_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, launch: process.env.AO_RUNTIME_LAUNCH_ID }) + "\n");
  process.exit(9);
});
`, 0o755)
	harness := writeV2Harness(t, fixture)
	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "dedupe")
	cmd.Env = append(os.Environ(),
		"PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"),
		"AO_TEST_CAPTURE="+capture,
		"AO_RUNTIME_LAUNCH_ID=launch-v2-7",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed: %v\n%s", err, output)
	}

	// A mid-turn idle is not a stop, the execution terminal is, a trailing idle
	// adds nothing, a second segment settles with a non-boundary idle instead of
	// a second stop, and the next prompt opens the next turn. A session without
	// execution events still stops on its idle status.
	calls := readV2HookCalls(t, capture)
	wantEvents := []string{
		"session-start", "user-prompt-submit", "active", "active", "stop", "active", "idle",
		"user-prompt-submit", "active", "stop",
		"session-start", "user-prompt-submit", "active", "stop", "user-prompt-submit", "stop",
	}
	if len(calls) != len(wantEvents) {
		t.Fatalf("calls = %#v, want %d", calls, len(wantEvents))
	}
	stops := map[string]int{}
	prompts := map[string]int{}
	for i, event := range wantEvents {
		if !reflect.DeepEqual(calls[i].Args, []string{"hooks", "opencode-v2", event}) {
			t.Fatalf("call %d args = %#v, want hooks/opencode-v2/%s", i, calls[i].Args, event)
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(calls[i].Input)), &payload); err != nil {
			t.Fatalf("call %d payload: %v", i, err)
		}
		sessionID, _ := payload["session_id"].(string)
		switch event {
		case "stop":
			stops[sessionID]++
		case "user-prompt-submit":
			prompts[sessionID]++
		}
	}
	// One stop per observed turn: the mid-turn idle, the trailing idle, and the
	// second execution segment must not add boundaries.
	for _, sessionID := range []string{"ses_dedupe", "ses_status_only"} {
		if stops[sessionID] != prompts[sessionID] {
			t.Fatalf("%s stops = %d, want one per prompt (%d) (%#v)", sessionID, stops[sessionID], prompts[sessionID], wantEvents)
		}
	}
}

func TestManagedV2PluginSettlesQueuedPromptsAndWorkAfterStop(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ao executable fixture uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}

	workspace := t.TempDir()
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}
	fixture := t.TempDir()
	modulePath := filepath.Join(fixture, "ao-activity.mjs")
	source, err := os.ReadFile(v2PluginPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	source = []byte(strings.Replace(string(source), "const HOOK_TIMEOUT_MS = 1_250", "const HOOK_TIMEOUT_MS = 10_000", 1))
	writeV2TestFile(t, modulePath, string(source), 0o600)
	capture := filepath.Join(fixture, "calls.jsonl")
	writeV2TestFile(t, filepath.Join(fixture, "ao"), `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.AO_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, launch: process.env.AO_RUNTIME_LAUNCH_ID }) + "\n");
  process.exit(9);
});
`, 0o755)
	harness := writeV2Harness(t, fixture)
	cmd := exec.CommandContext(context.Background(), node, harness, modulePath, workspace, "queued")
	cmd.Env = append(os.Environ(),
		"PATH="+fixture+string(os.PathListSeparator)+os.Getenv("PATH"),
		"AO_TEST_CAPTURE="+capture,
		"AO_RUNTIME_LAUNCH_ID=launch-v2-7",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("plugin harness failed: %v\n%s", err, output)
	}

	type hookCall struct{ session, event string }
	want := []hookCall{
		// A prompt queued during a running execution that drains into the same
		// execution: one terminal, one stop, nothing left active.
		{"ses_coalesced", "session-start"}, {"ses_coalesced", "user-prompt-submit"}, {"ses_coalesced", "active"},
		{"ses_coalesced", "user-prompt-submit"}, {"ses_coalesced", "stop"},
		// The same prompt run as its own execution: the first terminal is the
		// stop, so the second execution must settle with idle, not a second stop
		// (which would unsettle the checkpoint) and not a bare active.
		{"ses_separate", "session-start"}, {"ses_separate", "user-prompt-submit"}, {"ses_separate", "active"},
		{"ses_separate", "user-prompt-submit"}, {"ses_separate", "stop"},
		{"ses_separate", "active"}, {"ses_separate", "pre-tool-use"}, {"ses_separate", "post-tool-use"}, {"ses_separate", "idle"},
		// A compaction after the turn's stop is not a prompt, so it cannot reopen
		// the turn, and neither can a later busy status; both end idle.
		{"ses_compact", "session-start"}, {"ses_compact", "user-prompt-submit"}, {"ses_compact", "active"}, {"ses_compact", "stop"},
		{"ses_compact", "active"}, {"ses_compact", "idle"},
		{"ses_compact", "active"}, {"ses_compact", "idle"},
		// A status-only session that goes busy again after its stop.
		{"ses_status", "session-start"}, {"ses_status", "user-prompt-submit"}, {"ses_status", "active"}, {"ses_status", "stop"},
		{"ses_status", "active"}, {"ses_status", "idle"},
		// Attached mid-turn with no prompt: busy after the stop settles to idle,
		// and a later execution is still a new turn with its own stop.
		{"ses_unprompted", "session-start"}, {"ses_unprompted", "active"}, {"ses_unprompted", "stop"},
		{"ses_unprompted", "active"}, {"ses_unprompted", "idle"},
		{"ses_unprompted", "active"}, {"ses_unprompted", "stop"},
	}
	wantStops := map[string]int{"ses_unprompted": 2}
	calls := readV2HookCalls(t, capture)
	if len(calls) != len(want) {
		t.Fatalf("calls = %#v, want %d", calls, len(want))
	}
	last := map[string]string{}
	stops := map[string]int{}
	for i, w := range want {
		if !reflect.DeepEqual(calls[i].Args, []string{"hooks", "opencode-v2", w.event}) {
			t.Fatalf("call %d args = %#v, want hooks/opencode-v2/%s", i, calls[i].Args, w.event)
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(calls[i].Input)), &payload); err != nil {
			t.Fatalf("call %d payload: %v", i, err)
		}
		if payload["session_id"] != w.session {
			t.Fatalf("call %d session_id = %#v, want %s", i, payload["session_id"], w.session)
		}
		last[w.session] = w.event
		if w.event == "stop" {
			stops[w.session]++
		}
	}
	for session, event := range last {
		if event != "stop" && event != "idle" {
			t.Fatalf("%s ended on %q, want stop or idle", session, event)
		}
		wantCount := wantStops[session]
		if wantCount == 0 {
			wantCount = 1
		}
		if stops[session] != wantCount {
			t.Fatalf("%s stops = %d, want %d", session, stops[session], wantCount)
		}
	}
}

func TestManagedV2PluginReportsDeliveredQueuedPromptsAsSeparateTurns(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the OpenCode 2 plugin fixture")
	}
	workspace := t.TempDir()
	modulePath := filepath.Join(workspace, "ao-activity.mjs")
	writeV2TestFile(t, modulePath, v2PluginSource, 0o600)
	harness := writeV2Harness(t, workspace)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, harness, modulePath, workspace, "queued-delivery")
	cmd.Env = append(envWithoutPath(os.Environ()), "PATH="+t.TempDir())
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("plugin harness failed: %v\n%s", err, output)
	}
	const want = `ses_queue session-start
ses_queue user-prompt-submit first
ses_queue active
ses_queue user-prompt-submit steer
ses_queue stop
ses_queue permission-blocked
ses_queue idle
ses_queue active
ses_queue user-prompt-submit second
ses_queue stop
ses_queue active
ses_queue user-prompt-submit third
ses_queue stop`
	if got := strings.TrimSpace(string(output)); got != want {
		t.Fatalf("queued prompt lifecycle:\n%s\nwant:\n%s", got, want)
	}
}

func writeV2Harness(t *testing.T, root string) string {
	t.Helper()
	path := filepath.Join(root, "harness.mjs")
	writeV2TestFile(t, path, `import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
const workspace = process.argv[3];
const mode = process.argv[4];
if (mode === "queued-delivery") {
  childProcess.spawn = (command, args) => {
    assert.equal(command, "ao");
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = input => {
      const payload = JSON.parse(input);
      console.log([payload.session_id, args[2], payload.prompt].filter(value => value !== undefined).join(" "));
      queueMicrotask(() => child.emit("close"));
    };
    return child;
  };
  syncBuiltinESMExports();
}
const loaded = await import(pathToFileURL(process.argv[2]).href);
const callbacks = {};
const queue = [];
let waiter;
let closed = false;
const stream = {
  [Symbol.asyncIterator]() {
    return {
      next() {
        if (queue.length) return Promise.resolve({ done: false, value: queue.shift() });
        if (closed) return Promise.resolve({ done: true });
        return new Promise(resolve => waiter = resolve);
      },
      return() { closed = true; return Promise.resolve({ done: true }); },
    };
  },
};
function emit(value) {
  if (waiter) { const resolve = waiter; waiter = undefined; resolve({ done: false, value }); }
  else queue.push(value);
}
const context = {
  app: { name: "opencode", version: "2.0.19", channel: "test" },
  location: { directory: workspace, project: { id: "prj_test", directory: workspace, canonical: workspace } },
  event: { subscribe() { return stream; } },
  session: { async hook(name, callback) { callbacks["session:" + name] = callback; return { dispose: async () => {} }; } },
  tool: { async hook(name, callback) { callbacks["tool:" + name] = callback; return { dispose: async () => {} }; } },
};
const cleanup = await loaded.default.setup(context);
const flush = () => new Promise(resolve => setImmediate(resolve));
if (mode === "single") {
  await callbacks["tool:execute.before"]({ sessionID: "ses_native_v2", tool: "read" });
} else if (mode === "subagents") {
  emit({ type: "session.created", data: { sessionID: "ses_parent" } });
  await flush();
  emit({ type: "session.created", data: { sessionID: "ses_child", parentID: "ses_parent" } });
  await flush();
  emit({ type: "session.created", data: { sessionID: "ses_grandchild", parentID: "ses_child" } });
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_child" } });
  await flush();
  await callbacks["tool:execute.before"]({ sessionID: "ses_child", tool: "read", id: "tool_child" });
  emit({ type: "permission.asked", data: { sessionID: "ses_child", id: "per_child" } });
  await flush();
  emit({ type: "permission.replied", data: { sessionID: "ses_child", requestID: "per_child", reply: "once" } });
  await flush();
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } });
  await flush();
  emit({ type: "session.status", data: { sessionID: "ses_child", status: { type: "idle" } } });
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_parent" } });
  await flush();
  await callbacks["tool:execute.before"]({ sessionID: "ses_parent", tool: "read", id: "tool_parent" });
  await callbacks["tool:execute.after"]({ sessionID: "ses_parent", tool: "read", id: "tool_parent" });
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_parent" } });
  await flush();
} else if (mode === "tools") {
  emit({ type: "session.created", data: { sessionID: "ses_tools" } });
  emit({ type: "session.execution.started", data: { sessionID: "ses_tools" } });
  await flush();
  await callbacks["tool:execute.before"]({ sessionID: "ses_tools", tool: "bash", id: "call_1", input: { command: "rm -rf /" } });
  emit({ type: "session.status", data: { sessionID: "ses_tools", status: { type: "idle" } } });
  await flush();
  await callbacks["tool:execute.after"]({ sessionID: "ses_tools", tool: "bash", id: "call_1", status: "completed", result: { output: "ok" } });
  await callbacks["tool:execute.before"]({ sessionID: "ses_tools", tool: "read", id: "call_2" });
  await callbacks["tool:execute.after"]({ sessionID: "ses_tools", tool: "read", id: "call_2", status: "error", error: { message: "nope" } });
  await callbacks["tool:execute.before"]({ sessionID: "ses_tools", tool: "code", id: "call_3" });
  await callbacks["tool:execute.after"]({ sessionID: "ses_tools", tool: "code", id: "call_3", status: "completed", result: { metadata: { error: true } } });
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_tools" } });
  await flush();
} else if (mode === "nested") {
  emit({ type: "session.created", data: { sessionID: "ses_nested" } });
  await flush();
  // One outer call with two nested executions reusing its id: a single
  // lifecycle, opened by the first start and closed by the last completion.
  await callbacks["tool:execute.before"]({ sessionID: "ses_nested", tool: "code", id: "call_outer" });
  await callbacks["tool:execute.before"]({ sessionID: "ses_nested", tool: "code", id: "call_outer" });
  await callbacks["tool:execute.after"]({ sessionID: "ses_nested", tool: "code", id: "call_outer", status: "completed" });
  await callbacks["tool:execute.after"]({ sessionID: "ses_nested", tool: "code", id: "call_outer", status: "completed" });
  // A second outer call interrupted while a nested execution is still open: the
  // boundary must still find the entry and close it.
  await callbacks["tool:execute.before"]({ sessionID: "ses_nested", tool: "code", id: "call_left" });
  await callbacks["tool:execute.before"]({ sessionID: "ses_nested", tool: "code", id: "call_left" });
  await callbacks["tool:execute.after"]({ sessionID: "ses_nested", tool: "code", id: "call_left", status: "completed" });
  emit({ type: "session.execution.interrupted", data: { sessionID: "ses_nested", reason: "user" } });
  await flush();
} else if (mode === "interrupted") {
  emit({ type: "session.created", data: { sessionID: "ses_interrupted" } });
  await flush();
  await callbacks["tool:execute.before"]({ sessionID: "ses_interrupted", tool: "bash", id: "call_open" });
  emit({ type: "session.execution.interrupted", data: { sessionID: "ses_interrupted", reason: "user" } });
  await flush();
} else if (mode === "prompts") {
  emit({ type: "session.created", data: { sessionID: "ses_prompts" } });
  await flush();
  const prompt = (inboxID, text) => emit({
    type: "session.inbox.enqueued",
    data: {
      inboxID,
      sessionID: "ses_prompts",
      item: { type: "user", payload: { text, files: ["/secret.txt"], metadata: { secret: "x" } } },
    },
  });
  prompt("inbox_1", "hello");
  await flush();
  prompt("inbox_1", "hello");
  await flush();
  emit({ type: "session.inbox.enqueued", data: { inboxID: "inbox_syn", sessionID: "ses_prompts", item: { type: "synthetic", payload: { text: "synthetic" } } } });
  emit({ type: "session.inbox.enqueued", data: { inboxID: "inbox_comp", sessionID: "ses_prompts", item: { type: "compaction", payload: {} } } });
  emit({ type: "session.inbox.enqueued", data: { inboxID: "inbox_move", sessionID: "ses_prompts", item: { type: "move", payload: {} } } });
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_prompts" } });
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_prompts" } });
  await flush();
  emit({ type: "session.status", data: { sessionID: "ses_prompts", status: { type: "idle" } } });
  await flush();
  prompt("inbox_2", "again");
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_prompts" } });
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_prompts" } });
  emit({ type: "session.status", data: { sessionID: "ses_prompts", status: { type: "idle" } } });
  await flush();
} else if (mode === "queued-delivery") {
  const sessionID = "ses_queue";
  const event = (type, data = {}) => emit({ type, data: { sessionID, ...data } });
  const enqueue = (inboxID, text, delivery, owner = sessionID) =>
    event("session.inbox.enqueued", { sessionID: owner, inboxID, item: { type: "user", delivery, payload: { text } } });
  const delivered = (inboxID, owner = sessionID) => event("session.inbox.delivered", { sessionID: owner, inboxID });
  const idle = () => event("session.status", { status: { type: "idle" } });
  event("session.created", { sessionID: "ses_child", parentID: sessionID });
  enqueue("first", "first", "steer");
  event("session.execution.started");
  enqueue("cancelled", "cancelled", "queue");
  enqueue("second", "second", "queue");
  enqueue("third", "third", "queue");
  enqueue("second", "duplicate", "queue");
  enqueue("child", "child", "queue", "ses_child");
  delivered("child", "ses_child");
  delivered("second", "ses_child");
  enqueue("steer", "steer", "steer");
  event("session.inbox.cancelled", { inboxID: "cancelled" });
  event("session.execution.succeeded");
  event("permission.asked", { id: "post-stop" });
  idle();
  event("session.execution.started");
  delivered("second");
  delivered("second");
  idle();
  event("session.execution.succeeded");
  idle();
  event("session.execution.started");
  delivered("third");
  event("session.execution.interrupted", { reason: "user" });
  idle();
} else if (mode === "queued") {
  const prompt = (sessionID, inboxID) => emit({
    type: "session.inbox.enqueued",
    data: { inboxID, sessionID, item: { type: "user", payload: { text: inboxID } } },
  });
  const execution = (sessionID, phase) => emit({ type: "session.execution." + phase, data: { sessionID } });
  const status = (sessionID, type) => emit({ type: "session.status", data: { sessionID, status: { type } } });
  // Prompt B is admitted while A runs and drains into the same execution.
  emit({ type: "session.created", data: { sessionID: "ses_coalesced" } });
  prompt("ses_coalesced", "inbox_ca");
  execution("ses_coalesced", "started");
  await flush();
  prompt("ses_coalesced", "inbox_cb");
  await flush();
  execution("ses_coalesced", "succeeded");
  status("ses_coalesced", "idle");
  await flush();
  // Prompt B is admitted while A runs, then runs as its own execution.
  emit({ type: "session.created", data: { sessionID: "ses_separate" } });
  prompt("ses_separate", "inbox_sa");
  execution("ses_separate", "started");
  await flush();
  prompt("ses_separate", "inbox_sb");
  await flush();
  execution("ses_separate", "succeeded");
  await flush();
  execution("ses_separate", "started");
  await flush();
  await callbacks["tool:execute.before"]({ sessionID: "ses_separate", tool: "read", id: "call_b" });
  await callbacks["tool:execute.after"]({ sessionID: "ses_separate", tool: "read", id: "call_b", status: "completed" });
  execution("ses_separate", "succeeded");
  status("ses_separate", "idle");
  await flush();
  // A compaction runs its own execution after the turn's stop, then the
  // session reports busy and idle again without a prompt.
  emit({ type: "session.created", data: { sessionID: "ses_compact" } });
  prompt("ses_compact", "inbox_pa");
  execution("ses_compact", "started");
  execution("ses_compact", "succeeded");
  await flush();
  emit({ type: "session.inbox.enqueued", data: { inboxID: "inbox_compaction", sessionID: "ses_compact", item: { type: "compaction", payload: {} } } });
  execution("ses_compact", "started");
  execution("ses_compact", "succeeded");
  status("ses_compact", "idle");
  await flush();
  status("ses_compact", "busy");
  status("ses_compact", "idle");
  await flush();
  // A status-only session goes busy again after its stop.
  emit({ type: "session.created", data: { sessionID: "ses_status" } });
  prompt("ses_status", "inbox_st");
  status("ses_status", "busy");
  status("ses_status", "idle");
  await flush();
  status("ses_status", "busy");
  status("ses_status", "idle");
  await flush();
  // Attached mid-turn: no prompt is ever seen. Busy after the stop is
  // post-stop work, and a new execution still opens a new turn.
  execution("ses_unprompted", "started");
  execution("ses_unprompted", "succeeded");
  await flush();
  status("ses_unprompted", "busy");
  status("ses_unprompted", "idle");
  await flush();
  execution("ses_unprompted", "started");
  execution("ses_unprompted", "succeeded");
  await flush();
} else if (mode === "dedupe") {
  const prompt = (sessionID, inboxID, text) => emit({
    type: "session.inbox.enqueued",
    data: { inboxID, sessionID, item: { type: "user", payload: { text } } },
  });
  emit({ type: "session.created", data: { sessionID: "ses_dedupe" } });
  await flush();
  prompt("ses_dedupe", "inbox_a", "first");
  await flush();
  // Mid-turn status inside a running execution: idle, busy, idle again.
  emit({ type: "session.execution.started", data: { sessionID: "ses_dedupe" } });
  emit({ type: "session.status", data: { sessionID: "ses_dedupe", status: { type: "idle" } } });
  emit({ type: "session.status", data: { sessionID: "ses_dedupe", status: { type: "busy" } } });
  emit({ type: "session.status", data: { sessionID: "ses_dedupe", status: { type: "idle" } } });
  await flush();
  // The turn's real end, followed by its trailing idle.
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_dedupe" } });
  emit({ type: "session.status", data: { sessionID: "ses_dedupe", status: { type: "idle" } } });
  await flush();
  // A second execution segment still belongs to the same turn.
  emit({ type: "session.execution.started", data: { sessionID: "ses_dedupe" } });
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_dedupe" } });
  emit({ type: "session.status", data: { sessionID: "ses_dedupe", status: { type: "idle" } } });
  await flush();
  // The next prompt opens the next turn.
  prompt("ses_dedupe", "inbox_b", "second");
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_dedupe" } });
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_dedupe" } });
  emit({ type: "session.status", data: { sessionID: "ses_dedupe", status: { type: "idle" } } });
  await flush();
  // A session that never reports an execution lifecycle is still bounded by
  // its idle status.
  emit({ type: "session.created", data: { sessionID: "ses_status_only" } });
  await flush();
  prompt("ses_status_only", "inbox_c", "third");
  await flush();
  emit({ type: "session.status", data: { sessionID: "ses_status_only", status: { type: "busy" } } });
  emit({ type: "session.status", data: { sessionID: "ses_status_only", status: { type: "idle" } } });
  await flush();
  prompt("ses_status_only", "inbox_d", "fourth");
  await flush();
  emit({ type: "session.status", data: { sessionID: "ses_status_only", status: { type: "idle" } } });
  await flush();
} else {
  emit({ type: "session.created", data: { sessionID: "ses_native_v2" } });
  await flush();
  emit({ type: "session.inbox.enqueued", data: { inboxID: "inbox_1", sessionID: "ses_native_v2", item: { type: "user", payload: { text: "first prompt" } } } });
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_native_v2" } });
  await flush();
  await callbacks["tool:execute.before"]({ sessionID: "ses_native_v2", tool: "read" });
  emit({ type: "permission.asked", data: { sessionID: "ses_native_v2", id: "per_1" } });
  await flush();
  emit({ type: "permission.replied", data: { sessionID: "ses_native_v2", requestID: "per_1", reply: "once" } });
  await flush();
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_native_v2" } });
  await flush();
  // Same turn: status idle must not add a second stop.
  emit({ type: "session.status", data: { sessionID: "ses_native_v2", status: { type: "idle" } } });
  await flush();
  emit({ type: "session.inbox.enqueued", data: { inboxID: "inbox_2", sessionID: "ses_native_v2", item: { type: "user", payload: { text: "second prompt" } } } });
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_native_v2" } });
  emit({ type: "session.execution.failed", data: { sessionID: "ses_native_v2", error: { type: "unknown", message: "x" } } });
  await flush();
  emit({ type: "session.inbox.enqueued", data: { inboxID: "inbox_3", sessionID: "ses_native_v2", item: { type: "user", payload: { text: "third prompt" } } } });
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_native_v2" } });
  emit({ type: "session.execution.interrupted", data: { sessionID: "ses_native_v2", reason: "user" } });
  await flush();
  emit({ type: "session.inbox.enqueued", data: { inboxID: "inbox_4", sessionID: "ses_native_v2", item: { type: "user", payload: { text: "fourth prompt" } } } });
  await flush();
  emit({ type: "session.execution.started", data: { sessionID: "ses_native_v2" } });
  emit({ type: "session.execution.succeeded", data: { sessionID: "ses_native_v2" } });
  emit({ type: "session.status", data: { sessionID: "ses_native_v2", status: { type: "idle" } } });
  await flush();
}
closed = true;
if (waiter) { const resolve = waiter; waiter = undefined; resolve({ done: true }); }
await cleanup?.();
`, 0o600)
	return path
}

func writeV2TestFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func envWithoutPath(env []string) []string {
	out := make([]string, 0, len(env))
	for _, item := range env {
		if !strings.HasPrefix(item, "PATH=") {
			out = append(out, item)
		}
	}
	return out
}

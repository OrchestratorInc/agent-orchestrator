package droidacp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/droid"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestConfigureUsesUserDroidACPDaemonAndStandingInstructions(t *testing.T) {
	data := t.TempDir()
	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{DataDir: data, SessionID: "s1", SystemPrompt: "Follow AO orchestrator rules."})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	// The prompt goes in a file: with a handoff note it can pass Windows' command line limit.
	file := filepath.Join(data, "prompts", "s1", "droid", "system-prompt.md")
	if got, err := os.ReadFile(file); err != nil || string(got) != "Follow AO orchestrator rules." {
		t.Fatalf("system prompt file = %q, %v", got, err)
	}
	want := []string{
		"exec", "--output-format", "acp-daemon",
		"--append-system-prompt-file", file,
	}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
	if env != nil {
		t.Fatalf("env overrides = %#v, want nil", env)
	}
}

func TestConfigureOmitsEmptySystemPrompt(t *testing.T) {
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{SystemPrompt: "  "})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"exec", "--output-format", "acp-daemon"}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
}

func TestConfigureMapsFullBypassToDroidExecFlag(t *testing.T) {
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{
		Permissions: ports.PermissionModeBypassPermissions,
	})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{
		"exec", "--output-format", "acp-daemon", "--skip-permissions-unsafe",
	}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
}

func TestConfigureReusesDroidRuntimeModelAndAutonomySettings(t *testing.T) {
	dataDir := t.TempDir()
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{
		SessionID: "worker-1", DataDir: dataDir, Model: "claude-sonnet-5",
		Permissions: ports.PermissionModeAuto,
	})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	settingsPath := filepath.Join(
		dataDir, "agent-runtime", "droid", "ao-droid-worker-1-settings.json")
	want := []string{
		"--settings", settingsPath,
		"exec", "--output-format", "acp-daemon",
	}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
	data, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatalf("read settings: %v", err)
	}
	var settings struct {
		Model                  string `json:"model"`
		SessionDefaultSettings struct {
			AutonomyLevel string `json:"autonomyLevel"`
		} `json:"sessionDefaultSettings"`
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		t.Fatalf("decode settings: %v", err)
	}
	if settings.Model != "claude-sonnet-5" || settings.SessionDefaultSettings.AutonomyLevel != "medium" {
		t.Fatalf("settings = %#v", settings)
	}
}

func TestConfigureRequiresAODataDirForDroidRuntimeSettings(t *testing.T) {
	_, _, err := configure(context.Background(), acpdriver.LaunchConfig{Model: "claude-sonnet-5"})
	if err == nil {
		t.Fatal("configure succeeded without AO data directory")
	}
}

// The results below are the ones Droid 0.244.0's Task tool builds: a background
// launch's, and a foreground launch's report.
const (
	droidBackgroundResult = "Task launched in background.\ntask_id: 5f0c-child\nsession_id: 5f0c-child\n" +
		"subagent_type: worker\ndescription: Sleep then echo\nThe task is running in a subagent session."
	droidForegroundResult = "session_id: 5f0c-child\nUse this report as the source of record.\nCHILD_DONE"
)

func TestDroidTaskLaunchIsBackgroundOnlyWhenItsResultSaysSo(t *testing.T) {
	input := func(extra map[string]any) map[string]any {
		fields := map[string]any{"subagent_type": "worker", "description": " Sleep then echo ", "prompt": "Run sleep"}
		for key, value := range extra {
			fields[key] = value
		}
		return fields
	}
	for _, tc := range []struct {
		name               string
		call               acpdriver.AnnouncedCall
		launch, foreground bool
		child              string
	}{
		{name: "running, Droid's background default", call: acpdriver.AnnouncedCall{RawInput: input(nil)}, launch: true},
		{name: "running, awaited", call: acpdriver.AnnouncedCall{RawInput: input(map[string]any{"await": true})}, launch: true, foreground: true},
		{name: "running, run_in_background over await", call: acpdriver.AnnouncedCall{RawInput: input(map[string]any{"await": true, "run_in_background": true})}, launch: true},
		{name: "launched in the background", launch: true, child: "5f0c-child", call: acpdriver.AnnouncedCall{
			RawInput: input(map[string]any{"await": true}), RawOutput: map[string]any{"text": droidBackgroundResult}}},
		{name: "foreground report naming the session", launch: true, foreground: true, call: acpdriver.AnnouncedCall{
			RawInput: input(nil), RawOutput: map[string]any{"text": droidForegroundResult}}},
		{name: "empty foreground reply", launch: true, foreground: true, call: acpdriver.AnnouncedCall{
			RawInput: input(nil), RawOutput: map[string]any{"text": ""}}},
		{name: "not a Task", call: acpdriver.AnnouncedCall{RawInput: map[string]any{"command": "ls"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			launch, ok := subagentLaunch(tc.call)
			if ok != tc.launch || launch.Foreground != tc.foreground {
				t.Fatalf("launch = %+v, %v; want launch %v, foreground %v", launch, ok, tc.launch, tc.foreground)
			}
			if ok && (launch.ToolName != "Task" || launch.Title != "Sleep then echo" || launch.AgentType != "worker") {
				t.Fatalf("launch = %+v", launch)
			}
			if child, started := backgroundChild(tc.call); child != tc.child || started != (tc.child != "") {
				t.Fatalf("child = %q, %v; want %q", child, started, tc.child)
			}
		})
	}
}

func TestDroidTaskEndsAsItsRecordSays(t *testing.T) {
	home := t.TempDir()
	env := map[string]string{"FACTORY_HOME_OVERRIDE": home}
	store := filepath.Join(home, ".factory", "state", "task-invocations.json")
	if err := os.MkdirAll(filepath.Dir(store), 0o750); err != nil {
		t.Fatal(err)
	}
	record := func(launch, child, status, reason, output string) map[string]any {
		return map[string]any{
			"taskInvocationId": launch + "-inv", "parentSessionId": "parent", "parentToolUseId": launch,
			"childSessionId": child, "runInBackground": true, "status": status,
			"completionReason": reason, "finalOutput": output,
		}
	}
	data, err := json.Marshal(map[string]any{"invocations": []any{
		record("call_1", "child-a", "completed", "completed", "earlier run"),
		record("call_2", "child-a", "running", "", ""),
		record("call_3", "child-b", "completed", "spec_handoff", "the spec"),
		record("call_4", "child-c", "cancelled", "process_exit", ""),
		record("call_5", "child-d", "failed", "permission_rejected", ""),
		record("call_6", "child-e", "failed", "", "boom"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(store, data, 0o600); err != nil {
		t.Fatal(err)
	}
	plugin := droid.New()
	ended := announcedSubagents(func(env map[string]string) (string, error) {
		return plugin.NativeSessionConfigDir(context.Background(), env)
	}).Ended
	for _, tc := range []struct {
		child, launch, status, report string
		recorded                      bool
	}{
		{child: "child-a", launch: "call_1", status: "completed", report: "earlier run", recorded: true},
		{child: "child-a", launch: "call_2", recorded: true},
		{child: "child-b", launch: "call_3", status: "completed", report: "the spec", recorded: true},
		{child: "child-c", launch: "call_4", status: "cancelled", recorded: true},
		{child: "child-d", launch: "call_5", status: "failed", recorded: true},
		{child: "child-e", launch: "call_6", status: "failed", report: "boom", recorded: true},
		{child: "child-b", launch: "call_1"},
		{child: "child-z", launch: "call_9"},
	} {
		status, report, ok := ended(env, tc.child, tc.launch)
		if status != tc.status || report != tc.report || ok != tc.recorded {
			t.Fatalf("%s from %s = %q %q %v; want %q %q %v", tc.child, tc.launch, status, report, ok, tc.status, tc.report, tc.recorded)
		}
	}
}

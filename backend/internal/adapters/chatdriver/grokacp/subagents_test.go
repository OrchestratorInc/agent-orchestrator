package grokacp

import (
	"slices"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// grokSpawnMeta is the _meta Grok 1.0.92 puts on a spawn_subagent call.
func grokSpawnMeta(background any) map[string]any {
	meta := map[string]any{"x.ai/tool": map[string]any{
		"version": 1, "name": "spawn_subagent", "kind": "task", "namespace": "grok_build", "label": "Subagent",
	}}
	if background != nil {
		meta["subagentBackground"] = background
	}
	return meta
}

func TestSpawnSubagentIsALaunch(t *testing.T) {
	// The call as Grok first sends it, then as its next update retitles it.
	first := acpdriver.AnnouncedCall{Title: "spawn_subagent", Meta: grokSpawnMeta(false), RawInput: map[string]any{
		"prompt": "List the files and report them.", "description": "List the files", "run_in_background": false,
	}}
	updated := acpdriver.AnnouncedCall{Title: "List the files", Meta: grokSpawnMeta(false), RawInput: map[string]any{
		"variant": "Task", "prompt": "List the files and report them.", "description": "List the files",
		"run_in_background": false, "task_id": nil,
	}}
	for name, call := range map[string]acpdriver.AnnouncedCall{"first": first, "updated": updated} {
		launch, ok := subagentLaunch(call)
		if !ok {
			t.Fatalf("%s: spawn_subagent must be a launch", name)
		}
		want := acpdriver.AnnouncedLaunch{ToolName: "Task", Title: "List the files", Prompt: "List the files and report them.", Foreground: true}
		if launch != want {
			t.Fatalf("%s: launch = %+v, want %+v", name, launch, want)
		}
	}
}

func TestSpawnSubagentRunsInTheBackgroundByDefault(t *testing.T) {
	for name, call := range map[string]acpdriver.AnnouncedCall{
		"said":    {Title: "spawn_subagent", Meta: grokSpawnMeta(nil), RawInput: map[string]any{"prompt": "p", "run_in_background": true}},
		"omitted": {Title: "spawn_subagent", Meta: grokSpawnMeta(nil), RawInput: map[string]any{"prompt": "p"}},
		"meta":    {Title: "spawn_subagent", Meta: grokSpawnMeta(true), RawInput: map[string]any{"prompt": "p"}},
	} {
		if launch, ok := subagentLaunch(call); !ok || launch.Foreground {
			t.Errorf("%s: launch = %+v %v, want a background launch", name, launch, ok)
		}
	}
}

func TestSpawnSubagentShowsOnlyASpecializedType(t *testing.T) {
	for agentType, want := range map[string]string{"general-purpose": "", "my-plugin:reviewer": "my-plugin:reviewer", "": ""} {
		launch, _ := subagentLaunch(acpdriver.AnnouncedCall{Title: "spawn_subagent", Meta: grokSpawnMeta(nil),
			RawInput: map[string]any{"prompt": "p", "subagent_type": agentType}})
		if launch.AgentType != want {
			t.Errorf("%q shows as %q, want %q", agentType, launch.AgentType, want)
		}
	}
}

func TestOtherToolsAreNotLaunches(t *testing.T) {
	for _, call := range []acpdriver.AnnouncedCall{
		{Title: "run_terminal_command", Meta: map[string]any{"x.ai/tool": map[string]any{"name": "run_terminal_command"}}},
		// A title that names the tool does not outweigh the tool Grok reports.
		{Title: "spawn_subagent", Meta: map[string]any{"x.ai/tool": map[string]any{"name": "get_command_or_subagent_output"}}},
		{Title: "Task"},
	} {
		if _, ok := subagentLaunch(call); ok {
			t.Errorf("%+v must not be a launch", call)
		}
	}
}

func TestGrokSubagentUpdatesArriveOnItsNotification(t *testing.T) {
	if !slices.Contains(announcedSubagents().Notifications, "_x.ai/session_notification") {
		t.Fatal("Grok sends subagent_spawned and subagent_finished on _x.ai/session_notification")
	}
}

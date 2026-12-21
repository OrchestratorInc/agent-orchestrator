package sessionmanager

import (
	"strings"
	"testing"
)

func TestOrchestratorV2PromptUsesOrchestratorCommands(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury", Repo: "acme/mercury", DefaultBranch: "main", Path: "/repo"}
	v2 := orchestratorV2SystemPrompt(project)

	for _, want := range []string{
		"Keep the work moving toward your objective",
		"- Your ID: mer (pass it as `--orchestrator <id>`)",
		"`ao session ls --orchestrator mer` - list your workers.",
		`ao spawn --orchestrator mer --name "<label>" --prompt "<clear worker task>"`,
		`ao spawn --orchestrator mer --name "<label>" --issue <issue-id>`,
		`ao orchestrator set-config mer --orchestrator-rules "<text>" --agent-rules "<text>"`,
		"`ao orchestrator routine add|list|remove|pause|resume`",
		"`ao orchestrator pause|unpause <id>`",
		"`ao://sessions/{orchestrator-id}/{session-id}`",
		"`{orchestrator-id}` is your ID",
	} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
	for _, unwanted := range []string{"ao project", "--project", "{project-id}", "ao routine add", "Keep your objective moving"} {
		if strings.Contains(v2, unwanted) {
			t.Errorf("V2 prompt still contains %q", unwanted)
		}
	}

	// The only "project" left is in names the user cannot rename: MCP tools,
	// the session env var and the app's board route.
	rest := v2
	for _, fixed := range []string{"project_instructions_get", "project_instructions_update", "AO_PROJECT_ID", "ao://projects/"} {
		rest = strings.ReplaceAll(rest, fixed, "")
	}
	if i := strings.Index(strings.ToLower(rest), "project"); i >= 0 {
		t.Fatalf("V2 prompt still says project: %q", rest[max(0, i-80):min(len(rest), i+80)])
	}
}

func TestOrchestratorV1PromptKeepsProjectCommands(t *testing.T) {
	v1 := orchestratorSystemPrompt(promptProject{ID: "mer", Name: "Mercury"})
	for _, want := range []string{
		"Keep the project moving",
		"`ao session ls --project mer` - list sessions for this project.",
		`ao spawn --project mer --name "<label>" --prompt "<clear worker task>"`,
		`ao project set-config mer --orchestrator-rules "<text>" --agent-rules "<text>"`,
		"`ao://sessions/{project-id}/{session-id}`",
		"Use stable project and session IDs from `ao project ls`",
		"leaves this project's local sessions",
	} {
		if !strings.Contains(v1, want) {
			t.Errorf("V1 prompt missing %q", want)
		}
	}
	for _, unwanted := range []string{"--orchestrator mer", "ao orchestrator", "{orchestrator-id}"} {
		if strings.Contains(v1, unwanted) {
			t.Errorf("V1 prompt carries V2 wording %q", unwanted)
		}
	}
}

func TestV2WorkersStopTheirOwnMonitorsAndOnlyAWakesFinalReplyReachesTheUser(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury"}
	v2 := orchestratorV2SystemPrompt(project)
	if strings.Contains(v2, "to stop its monitors and background tasks") {
		t.Error("V2 orchestrator is still told to message finished workers to stop their monitors")
	}
	for _, want := range []string{"don't message it to do so", "Text you write before or between commands is not sent."} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
	if v1 := orchestratorSystemPrompt(project); !strings.Contains(v1, "ask it with `ao send` to stop its monitors") {
		t.Error("the V1 orchestrator's stop-monitors rule changed")
	}
	if w := workerSystemPrompt(project, true, "", false, false, true, true, false); strings.Contains(w, "when the orchestrator asks") || !strings.Contains(w, "on your own after your final report") {
		t.Error("a V2 worker should stop its monitors on its own, not wait to be asked")
	}
	if w := workerSystemPrompt(project, true, "", false, false, false, false, false); !strings.Contains(w, "when the orchestrator asks") {
		t.Error("the V1 worker's rule changed")
	}
}

func TestV2WorkerPromptTeachesDoneBlockedAndWaitingOnly(t *testing.T) {
	for _, chat := range []bool{true, false} {
		v2 := buildSystemPromptText(systemPromptConfig{Role: sessionPromptRoleWorker, OrchestratorSessionID: "ao-1", V2: true, Chat: chat, Project: promptProject{ID: "ao", Repo: "o/r"}})
		for _, want := range []string{"ao report --done --note", "ao report --blocked --note", "ao report --waiting --note", "--for <duration>", "--follow-up <id>", "Only the orchestrator starts other workers"} {
			if !strings.Contains(v2, want) {
				t.Errorf("chat=%v: V2 worker prompt lacks %q", chat, want)
			}
		}
		for _, stale := range []string{"--checkpoint", "--needs-input", "--stuck", "start a session with"} {
			if strings.Contains(v2, stale) {
				t.Errorf("chat=%v: V2 worker prompt still says %q", chat, stale)
			}
		}
		v1 := buildSystemPromptText(systemPromptConfig{Role: sessionPromptRoleWorker, OrchestratorSessionID: "ao-1", Chat: chat, Project: promptProject{ID: "ao", Repo: "o/r"}})
		if !strings.Contains(v1, "ao report --checkpoint") || strings.Contains(v1, "ao report --blocked") {
			t.Errorf("chat=%v: V1 worker prompt changed", chat)
		}
	}
}

func TestV2OrchestratorReusesAnExistingRoutineBeforeAddingOne(t *testing.T) {
	v2 := orchestratorV2SystemPrompt(promptProject{ID: "mer", Name: "Mercury", Path: "/repo"})
	for _, want := range []string{
		"Before adding a routine, list the existing ones (`ao orchestrator routine list <id>`).",
		"If one already does the same or a related job, change that one instead of adding another",
		"when the user asks to edit a routine, change only that one and never add a second beside it",
		"remove it and add the updated one under the same name",
	} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
}

// A V2 orchestrator writes only its artifacts folder, so it is never told the
// user can confirm direct code edits; V1 keeps that escape hatch.
func TestV2OrchestratorWritesOnlyItsArtifacts(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury"}
	v2, v1 := orchestratorV2SystemPrompt(project), orchestratorSystemPrompt(project)
	const only = "You can write files only in your artifacts folder"
	const merge = "Merge a pull request only when the human asks"
	const insists = "If the human explicitly insists that the orchestrator itself make code changes"
	if !strings.Contains(v2, only) || !strings.Contains(v2, merge) || strings.Contains(v2, insists) {
		t.Fatalf("V2 prompt must limit writes to the artifacts folder:\n%s", v2)
	}
	if strings.Contains(v1, only) || !strings.Contains(v1, insists) {
		t.Fatal("V1 prompt keeps its code-change confirmation rule")
	}
}

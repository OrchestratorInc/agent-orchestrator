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
		"`ao orchestrator routine add|list|remove`",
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

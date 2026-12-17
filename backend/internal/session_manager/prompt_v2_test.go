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
	// Orchestrator Cloud keeps projects: a cloud worker can only start in a
	// cloud project, so the cloud section names these cloud commands. Only
	// they are set aside; a local project command still fails below.
	local := v2
	for _, cloud := range []string{"`ao project ls --host cloud`", "`ao project get <cloud-project-id> --host cloud`", "--host cloud --project <cloud-project-id>", "Orchestrator Cloud project", "Cloud project"} {
		if !strings.Contains(local, cloud) {
			t.Errorf("V2 cloud section no longer says %q; update the cloud names here", cloud)
		}
		local = strings.ReplaceAll(local, cloud, "")
	}
	for _, unwanted := range []string{"ao project", "--project", "{project-id}", "ao routine add", "Keep your objective moving"} {
		if strings.Contains(local, unwanted) {
			t.Errorf("V2 prompt still contains %q", unwanted)
		}
	}

	// The only "project" left is in names the user cannot rename: MCP tools,
	// the session env var and the app's board route.
	rest := local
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

func TestV2WorkersStopTheirOwnMonitorsAndWakeTextStaysPrivate(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury"}
	v2 := orchestratorV2SystemPrompt(project)
	if strings.Contains(v2, "to stop its monitors and background tasks") {
		t.Error("V2 orchestrator is still told to message finished workers to stop their monitors")
	}
	for _, want := range []string{"don't message it to do so", "In a wake, the user never sees the text you write"} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
	if v1 := orchestratorSystemPrompt(project); !strings.Contains(v1, "ask it with `ao send` to stop its monitors") {
		t.Error("the V1 orchestrator's stop-monitors rule changed")
	}
	if w := workerSystemPrompt(project, true, "", true); strings.Contains(w, "when the orchestrator asks") || !strings.Contains(w, "on your own after your final report") {
		t.Error("a V2 worker should stop its monitors on its own, not wait to be asked")
	}
	if w := workerSystemPrompt(project, true, "", false); !strings.Contains(w, "when the orchestrator asks") {
		t.Error("the V1 worker's rule changed")
	}
}

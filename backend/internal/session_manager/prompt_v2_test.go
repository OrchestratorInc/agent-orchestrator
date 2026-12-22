package sessionmanager

import (
	"strings"
	"testing"
)

func TestOrchestratorV2PromptUsesOrchestratorCommands(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury", Repo: "acme/mercury", DefaultBranch: "main", Path: "/repo"}
	v2 := orchestratorV2SystemPrompt(project)

	for _, want := range []string{
		"Work toward your objective within the user's current assignment",
		"- Your ID: mer (pass it as `--orchestrator <id>`)",
		"`ao session ls --orchestrator mer`",
		`ao spawn --orchestrator mer --name "<label>" --prompt "<clear worker task>"`,
		`ao orchestrator set-config mer --orchestrator-rules "<text>" --agent-rules "<text>"`,
		"`ao://sessions/{orchestrator-id}/{session-id}`",
	} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
	for _, unwanted := range []string{"--issue", "ao pr merge", "ao project", "--project", "{project-id}", "ao routine add", "Keep your objective moving"} {
		if strings.Contains(v2, unwanted) {
			t.Errorf("V2 prompt still contains %q", unwanted)
		}
	}
}

func TestOrchestratorV1PromptKeepsProjectCommands(t *testing.T) {
	v1 := orchestratorSystemPrompt(promptProject{ID: "mer", Name: "Mercury"})
	for _, want := range []string{
		"`ao session ls --project mer`",
		`ao spawn --project mer --name "<label>" --prompt "<clear worker task>"`,
		`ao project set-config mer --orchestrator-rules "<text>" --agent-rules "<text>"`,
		"`ao://sessions/{project-id}/{session-id}`",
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

func TestV2WorkersStopTheirOwnMonitors(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury"}
	v2 := orchestratorV2SystemPrompt(project)
	if strings.Contains(v2, "to stop its monitors and background tasks") {
		t.Error("V2 orchestrator is still told to message finished workers to stop their monitors")
	}
	if !strings.Contains(v2, "Workers stop their own monitors") || strings.Contains(v2, "after your last command") {
		t.Error("V2 monitor rules belong here and reply delivery belongs on the wake")
	}
	if v1 := orchestratorSystemPrompt(project); !strings.Contains(v1, "ask it with `ao send` to stop its monitors") {
		t.Error("the V1 orchestrator's stop-monitors rule changed")
	}
	if w := workerSystemPrompt(project, true, "", true, true); strings.Contains(w, "when the orchestrator asks") || !strings.Contains(w, "on your own after your final report") {
		t.Error("a V2 worker should stop its monitors on its own, not wait to be asked")
	}
	if w := workerSystemPrompt(project, true, "", false, false); !strings.Contains(w, "when the orchestrator asks") {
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
		"Before `ao orchestrator routine add`, check `ao orchestrator routine list <id>`",
		"Update a matching routine instead of duplicating it",
		"commands/routine.md",
	} {
		if !strings.Contains(v2, want) {
			t.Errorf("V2 prompt missing %q", want)
		}
	}
}

func TestV2OrchestratorRespectsProjectTrust(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury"}
	v2, v1 := orchestratorV2SystemPrompt(project), orchestratorSystemPrompt(project)
	const only = "You can write files only in your artifacts folder"
	const restricted = "Shell access is limited to ao and read-only commands"
	const insists = "Ask for explicit confirmation before any direct code edits"
	if !strings.Contains(v2, only) || !strings.Contains(v2, restricted) || strings.Contains(v2, insists) {
		t.Fatalf("V2 prompt must limit writes to the artifacts folder:\n%s", v2)
	}
	project.trusted = true
	if trusted := orchestratorV2SystemPrompt(project); strings.Contains(trusted, only) || strings.Contains(trusted, restricted) || !strings.Contains(trusted, "You can implement, delegate, review") {
		t.Fatal("trusted V2 should follow the requested role within local permissions")
	}
	if strings.Contains(v1, only) || !strings.Contains(v1, insists) {
		t.Fatal("V1 prompt keeps its code-change confirmation rule")
	}
}

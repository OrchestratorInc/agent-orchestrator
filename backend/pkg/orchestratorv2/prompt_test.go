package orchestratorv2

import (
	"strings"
	"testing"
)

func TestCloudPromptNamesOnlyWhatCloudHas(t *testing.T) {
	in := PromptInput{Name: "Ada", ID: "orch-1", Repo: "github.com/acme/app", Branch: "main", Path: "/workspace"}
	local := SystemPrompt(in)
	in.Host = Cloud
	cloud := SystemPrompt(in)
	for _, localOnly := range []string{"ao subagent", "ao cloud advise", "ao pr merge", "REPOS.md", "pending_respond", "project_instructions_update", "session get|history", "review trigger|ls", "ao session claim-pr <worker-id>"} {
		if !strings.Contains(local, localOnly) {
			t.Errorf("local prompt lost %q", localOnly)
		}
		if strings.Contains(cloud, localOnly) {
			t.Errorf("cloud prompt names %q, which AO Cloud does not have", localOnly)
		}
	}
	for _, prompt := range []string{local, cloud} {
		if strings.Contains(prompt, "{{") || strings.Contains(prompt, "\n\n\n") || !strings.Contains(prompt, "You are Ada,") {
			t.Errorf("prompt renders badly:\n%s", prompt)
		}
	}
}

func TestPromptArchivesFinishedWorkersOnEveryHost(t *testing.T) {
	in := PromptInput{Name: "Ada", ID: "orch-1", Repo: "github.com/acme/app", Branch: "main", Path: "/workspace"}
	for host, want := range map[Host][]string{
		Local: {
			"Archive each worker you started with `ao session kill <id>` once its work is done: its PRs were closed without merging, or its result",
			"check with `ao session get <id> --json` that it is still idle and not pinned and every PR in it is closed.",
			"Leave a worker with a merged PR to Orchestrator: it archives it unless the user chose to keep it.",
		},
		Cloud: {
			"Archive each worker you started with `ao session kill <id>` once its work is done: its PRs are merged or closed, or its result",
			"check with `ao session get <id> --json` that it is still idle and every PR in it is merged or closed.",
		},
	} {
		in.Host = host
		prompt := SystemPrompt(in)
		for _, w := range append(want,
			"Never archive a worker whose PR is still open, in review or in CI, one the user is talking to directly, or a task the user started.",
			"archive a finished one.",
		) {
			if !strings.Contains(prompt, w) {
				t.Errorf("host %d prompt is missing %q", host, w)
			}
		}
		if strings.Contains(prompt, "not a reason to kill") {
			t.Errorf("host %d prompt still says being done is not a reason to kill a worker", host)
		}
		if words := len(strings.Fields(prompt)); words > 3200 {
			t.Errorf("host %d prompt has %d words, over the 3200-word cap", host, words)
		}
	}
	if cloud := SystemPrompt(PromptInput{Host: Cloud}); strings.Contains(cloud, "pinned") || strings.Contains(cloud, "Leave a worker with a merged PR") {
		t.Error("cloud prompt names pins or archive on merge, which AO Cloud does not have")
	}
}

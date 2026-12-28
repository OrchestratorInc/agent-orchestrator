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

func TestPromptArchivesFinishedWorkersOnlyWhereItCanSeeTheUsersChoice(t *testing.T) {
	in := PromptInput{Name: "Ada", ID: "orch-1", Repo: "github.com/acme/app", Branch: "main", Path: "/workspace"}
	local := SystemPrompt(in)
	for _, want := range []string{
		"Archive each worker you started with `ao session kill <id>` once its work is done: its PRs were closed without merging, or its result",
		"check with `ao session get <id> --json` that it is still idle and not pinned and every PR in it is closed.",
		"Never archive a worker whose PR is still open, in review or in CI, one the user is talking to directly, or a task the user started.",
		"Leave a worker with a merged PR to Orchestrator: it archives it unless the user chose to keep it.",
		"answer a blocked one, archive a finished one.",
	} {
		if !strings.Contains(local, want) {
			t.Errorf("local prompt is missing %q", want)
		}
	}
	if strings.Contains(local, "not a reason to kill") {
		t.Error("local prompt still says being done is not a reason to kill a worker")
	}
	in.Host = Cloud
	cloud := SystemPrompt(in)
	if !strings.Contains(cloud, "Being done is not a reason to kill it.") || strings.Contains(cloud, "Archive each worker") || strings.Contains(cloud, "archive a finished one") {
		t.Error("cloud prompt archives finished workers, but AO Cloud does not show the orchestrator a worker's pin or Archive on merge switch")
	}
	for name, prompt := range map[string]string{"local": local, "cloud": cloud} {
		if words := len(strings.Fields(prompt)); words > 3200 {
			t.Errorf("%s prompt has %d words, over the 3200-word cap", name, words)
		}
	}
}

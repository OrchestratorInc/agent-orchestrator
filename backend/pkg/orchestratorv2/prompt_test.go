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
	for _, localOnly := range []string{"ao subagent", "ao cloud advise", "ao pr merge", "REPOS.md", "pending_respond", "project_instructions_update", "session get|history", "review trigger|ls", "ao session claim-pr <worker-id>", "ao folder", "run `ao folder` yourself now, not a worker"} {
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

func TestPromptArchivesOnRequestEverywhereAndOnItsOwnOnlyWhereItCanSeeTheUsersChoice(t *testing.T) {
	in := PromptInput{Name: "Ada", ID: "orch-1", Repo: "github.com/acme/app", Branch: "main", Path: "/workspace"}
	local := SystemPrompt(in)
	in.Host = Cloud
	cloud := SystemPrompt(in)
	for name, prompt := range map[string]string{"local": local, "cloud": cloud} {
		for _, want := range []string{
			"When the user asks you to archive workers, archive each one they mean with `ao session kill <id>`. Ask first about one still working or with an open PR, unless they clearly included it.",
			"stop its current turn, or archive it (read commands/session.md first).",
		} {
			if !strings.Contains(prompt, want) {
				t.Errorf("%s prompt is missing %q", name, want)
			}
		}
		if words := len(strings.Fields(prompt)); words > 3200 {
			t.Errorf("%s prompt has %d words, over the 3200-word cap", name, words)
		}
	}
	for _, want := range []string{
		"Also archive, on your own, each worker you started once its work is done: its PRs were closed without merging, or its result",
		"Never do this for a worker that is pinned, has a PR still open, in review or in CI, is talking to the user directly, or is a task the user started.",
		"it must be idle and unpinned with every PR closed. Then run `ao session kill <id> --if-generation <its generation>`, and leave the worker if that is refused.",
		"Orchestrator archives a worker whose PR merged unless the user chose to keep it",
		"answer a blocked one, archive a finished one.",
	} {
		if !strings.Contains(local, want) {
			t.Errorf("local prompt is missing %q", want)
		}
	}
	if strings.Contains(local, "for being done") || strings.Contains(local, "not a reason to kill") {
		t.Error("local prompt still says being done is not a reason to kill a worker")
	}
	if !strings.Contains(cloud, "Don't kill it just for being done.") || strings.Contains(cloud, "on your own, each worker") || strings.Contains(cloud, "archive a finished one") {
		t.Error("cloud prompt archives finished workers on its own, but AO Cloud does not show the orchestrator a worker's pin or Archive on merge switch")
	}
	in.CloudAutoArchive = true
	guarded := SystemPrompt(in)
	for _, want := range []string{
		"Also archive, on your own, each worker you started once its work is done: its PRs are merged or closed, or its result",
		"it must be idle and unpinned with every PR merged or closed. Then run `ao session kill <id> --if-generation <its generation>`, and leave the worker if that is refused.",
		"Orchestrator refuses it for a worker whose Archive on merge switch is off",
		"answer a blocked one, archive a finished one.",
	} {
		if !strings.Contains(guarded, want) {
			t.Errorf("cloud prompt with a guarded archive is missing %q", want)
		}
	}
	if strings.Contains(guarded, "for being done") {
		t.Error("cloud prompt with a guarded archive still says not to kill a worker for being done")
	}
	if words := len(strings.Fields(guarded)); words > 3200 {
		t.Errorf("cloud prompt with a guarded archive has %d words, over the 3200-word cap", words)
	}
}

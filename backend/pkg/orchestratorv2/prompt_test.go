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
	for _, localOnly := range []string{"ao subagent", "ao cloud advise", "ao pr merge", "REPOS.md", "pending_respond", "project_instructions_update", "session get|history", "`ao review trigger <id> --agent <agent>`", "ao review ls", "ao agent ls", "ao session claim-pr <worker-id>", "ao folder", "run `ao folder` yourself now, not a worker"} {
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

func TestReviewsNeedTheUsersYesAndChoiceOfAgent(t *testing.T) {
	const cloudLimit = "You can't choose the reviewer from here: `--agent` is ignored"
	for name, c := range map[string]struct {
		text  string
		cloud bool
		want  []string
	}{
		"local orchestrator": {SystemPrompt(PromptInput{}), false, []string{"Ask only for what they haven't said, once", "In a worker's brief, pass on what the user said about reviewing its PR"}},
		"cloud orchestrator": {SystemPrompt(PromptInput{Host: Cloud}), true, []string{"Ask only for what they haven't said, once", "In a worker's brief, pass on what the user said about reviewing its PR"}},
		"local worker":       {WorkerReviews(Local, false), false, []string{"say in your done report which one is missing"}},
		"local user's task":  {WorkerReviews(Local, true), false, []string{"ask the user only for what is missing"}},
		"cloud worker":       {WorkerReviews(Cloud, false), true, []string{"say in your done report which one is missing"}},
		"cloud user's task":  {WorkerReviews(Cloud, true), true, []string{"ask the user only for what is missing"}},
	} {
		for _, want := range append(c.want,
			"Never start or request a review", "including another pass after",
			"whether they want it, and which agent runs it", "one pass unless they asked for more",
			"stays for later passes on", "own rules or settings ask for need no question", "never use another",
		) {
			if !strings.Contains(c.text, want) {
				t.Errorf("%s: missing %q", name, want)
			}
		}
		if got := strings.Contains(c.text, cloudLimit); got != c.cloud {
			t.Errorf("%s: says the reviewer can't be chosen = %v, want %v", name, got, c.cloud)
		}
	}
}

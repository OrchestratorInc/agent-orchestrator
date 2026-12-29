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
	for _, localOnly := range []string{"ao subagent", "ao cloud advise", "ao pr merge", "REPOS.md", "pending_respond", "project_instructions_update", "session get|history", "ao review ls", "ao agent ls", "ao session claim-pr <worker-id>", "ao folder", "run `ao folder` yourself now, not a worker"} {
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

func TestReviewsNeedAYesForTheExactPRAndAgent(t *testing.T) {
	const flags = " --pr <url> --agent <agent>`"
	for name, c := range map[string]struct {
		text  string
		exact bool
		asks  string
	}{
		"local orchestrator":       {SystemPrompt(PromptInput{}), true, "Ask only for what they haven't said, once"},
		"cloud orchestrator":       {SystemPrompt(PromptInput{Host: Cloud, ExactReviews: true}), true, "Ask only for what they haven't said, once"},
		"older cloud orchestrator": {SystemPrompt(PromptInput{Host: Cloud}), false, "Ask only for what they haven't said, once"},
		"worker":                   {WorkerReviews(true, false), true, "say in your done report which one is missing"},
		"user's task":              {WorkerReviews(true, true), true, "ask the user only for what is missing"},
		"older cloud worker":       {WorkerReviews(false, false), false, "say in your done report which one is missing"},
		"older cloud user's task":  {WorkerReviews(false, true), false, "ask the user only for what is missing"},
	} {
		want := []string{
			c.asks, "Never start or request a review", "including another pass after", "the user's yes for that exact PR, and the agent they choose",
			"one pass, on that PR, by that agent", "Another PR or another agent needs a new yes, and so does another pass",
			"own rules or settings ask for need no question, but what they said about one PR comes first",
		}
		if c.exact {
			want = append(want, "Always give both", "`--model` and `--effort` only if the user named them, exactly as they did", "as `prUrl` and `agent`", "never try again with less")
		} else {
			want = append(want, "never use either for a review the user agreed to", "they can start it in ")
		}
		for _, w := range want {
			if !strings.Contains(c.text, w) {
				t.Errorf("%s: missing %q", name, w)
			}
		}
		if got := strings.Contains(c.text, flags); got != c.exact {
			t.Errorf("%s: gives the command = %v, want %v", name, got, c.exact)
		}
		for _, start := range strings.Split(c.text, "`ao review trigger <id>")[1:] {
			if !strings.HasPrefix(start, flags) {
				t.Errorf("%s: a review command without both flags: `ao review trigger <id>%.40s", name, start)
			}
		}
		if strings.Contains(c.text, "is ignored") || strings.Contains(c.text, "Run ao review trigger") {
			t.Errorf("%s: still has the wording from before reviews could name a PR and agent", name)
		}
	}
}

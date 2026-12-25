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

func TestPromptNamesTheToolsOnlyWhereTheyExist(t *testing.T) {
	for _, host := range []Host{Local, Cloud} {
		in := PromptInput{Host: host, Name: "Ada", ID: "orch-1", Repo: "github.com/acme/app", Branch: "main", Path: "/workspace"}
		without := SystemPrompt(in)
		in.Tools = true
		with := SystemPrompt(in)
		for _, command := range []string{"ao budget", "ao finding", "ao scan"} {
			if strings.Contains(without, command) || !strings.Contains(with, command) {
				t.Errorf("host %d: %q must show only with Tools", host, command)
			}
		}
		if strings.Contains(with, "\n\n\n") || strings.Contains(without, "\n\n\n") {
			t.Errorf("host %d: the tools leave a gap in the prompt", host)
		}
		if words := len(strings.Fields(with)); words > 3000 {
			t.Errorf("host %d: the prompt is %d words, over 3000: put command details in the guides", host, words)
		} else {
			t.Logf("host %d: %d words, %d without the tools", host, words, len(strings.Fields(without)))
		}
	}
}

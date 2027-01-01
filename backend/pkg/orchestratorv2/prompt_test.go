package orchestratorv2

import (
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/quickreply"
)

func TestCloudPromptNamesOnlyWhatCloudHas(t *testing.T) {
	in := PromptInput{Name: "Ada", ID: "orch-1", Repo: "github.com/acme/app", Branch: "main", Path: "/workspace", Questions: true}
	local := SystemPrompt(in)
	in.Host = Cloud
	cloud := SystemPrompt(in)
	for _, localOnly := range []string{"ao subagent", "ao cloud advise", "ao pr merge", "REPOS.md", "pending_respond", "project_instructions_update", "session get|history", "ao review ls", "ao agent ls", "ao session claim-pr <worker-id>", "end with `[silent]`"} {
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
		if strings.Contains(prompt, "ao slack") {
			t.Error("prompt names Slack where AO Cloud does not offer it")
		}
	}
	in.Slack = true
	if !strings.Contains(SystemPrompt(in), "Send in Slack only when the user asked for that message to go there") {
		t.Error("prompt lost the Slack rule")
	}
}

func TestCloudAppsSendTheSameReactionNote(t *testing.T) {
	shared, err := os.ReadFile("../../../packages/shared/chat/reaction.ts")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{strconv.Quote(ReactionNote), strconv.Quote(ReactionIDPrefix)} {
		if !strings.Contains(string(shared), want) {
			t.Errorf("packages/shared/chat/reaction.ts lacks %s", want)
		}
	}
}

func TestReviewsNeedAYesForTheExactPRAndAgent(t *testing.T) {
	const (
		flags = " --pr <url> --agent <agent>`"
		card  = "call `ask_user` once with `reviewPr`"
		quiet = "Don't ask whether they want one"
		tells = "say so in your done report"
	)
	for name, c := range map[string]struct {
		text  string
		exact bool
		asks  string
	}{
		"local orchestrator":       {SystemPrompt(PromptInput{}), true, card},
		"cloud orchestrator":       {SystemPrompt(PromptInput{Host: Cloud, ExactReviews: true}), true, quiet},
		"older cloud orchestrator": {SystemPrompt(PromptInput{Host: Cloud}), false, quiet},
		"worker":                   {WorkerReviews(Local, true, false), true, tells},
		"user's task":              {WorkerReviews(Local, true, true), true, card},
		"cloud worker":             {WorkerReviews(Cloud, true, false), true, tells},
		"cloud user's task":        {WorkerReviews(Cloud, true, true), true, quiet},
		"older cloud worker":       {WorkerReviews(Cloud, false, false), false, tells},
		"older cloud user's task":  {WorkerReviews(Cloud, false, true), false, quiet},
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
		if strings.Contains(name, "cloud") && strings.Contains(c.text, "shows which agents are ready") {
			t.Errorf("%s: says `ao agent ls` shows ready agents, which AO Cloud's does not", name)
		}
		if c.asks != card && strings.Contains(c.text, "reviewPr") {
			t.Errorf("%s: asks about a review, which only the local card may do", name)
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

func TestPromptChoosesHowToAskByWhetherWorkWaits(t *testing.T) {
	for name, host := range map[string]Host{"local": Local, "cloud": Cloud} {
		prompt := SystemPrompt(PromptInput{Host: host, Questions: true})
		_, asking, ok := strings.Cut(prompt, "## Asking the User")
		if !ok {
			t.Fatalf("%s: no section on asking the user", name)
		}
		asking, _, _ = strings.Cut(asking, "\n## ")
		for _, want := range []string{"`ask_user`", "`" + quickreply.ToolName + "`", "plain text"} {
			if !strings.Contains(strings.ToLower(asking), want) {
				t.Errorf("%s: asking the user does not name %q:\n%s", name, want, asking)
			}
		}
		if !strings.Contains(WakeEnding, quickreply.ToolName) || !strings.Contains(TaggedWakeEnding, quickreply.ToolName) {
			t.Errorf("%s: a wake does not say its question can carry quick replies", name)
		}
	}
}

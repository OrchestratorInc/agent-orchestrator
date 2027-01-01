package orchestratorv2

import (
	"strings"
	"testing"
)

func TestStoredRulesLoseThePRWatchLimit(t *testing.T) {
	const kept = "- Merge or release only after the user agrees."
	for _, old := range []string{
		"- When 5 or fewer PRs wait on the user, start a worker review for each right away, without asking. When more than 5 wait, tell the user how many, and ask in one question whether to start reviews for all of them now, one worker each, and follow them all, which raises your PR watch limit; otherwise review only the ones they pick.",
		`- Watch only PRs from that queue where you posted a review for the user, and only with "addressed": it returns when all their threads are resolved or answered, or their review is requested again. Never watch "new_commits" or "ci_finished" unless the user asks for it: a push or a CI result is no reason to look again. Check only what changed and whether each comment was fixed.`,
		`- Watch each PR you tested that none of your workers is fixing, and each PR the user asks you to look at, with "new_commits". When it wakes you, retest, tell the user the update and set the watch again. At your watch limit, say which PRs you watch and ask whether to swap one or watch more.`,
		`- Set no watch on a PR your workers are fixing unless the user asks, then with "needs_user" or the event they name: you are woken when it is ready for review, ready to merge, or stuck. Then tell the user what they need to do.`,
		"- Stay quiet if nothing waits to be tested and no watched PR changed.",
		"- Stay quiet if nothing changed and nothing needs the user.",
	} {
		got := CurrentRules(old + "\n" + kept)
		if strings.Contains(got, "limit") || strings.Contains(got, "watch again") || strings.Contains(got, old) || !strings.HasSuffix(got, kept) {
			t.Errorf("rules are now %q", got)
		}
		if added := old + " Only on weekdays."; CurrentRules(added) != added {
			t.Errorf("a line someone added to is now %q", CurrentRules(added))
		}
	}
	for id, rules := range templateRules {
		if CurrentRules(rules) != rules {
			t.Errorf("%s rules of this version are changed", id)
		}
	}
	for _, own := range []string{
		"- Watch the build and tell the user when it is red.",
		"- Watch the release dashboard and set the watch again.",
		"- Set no watch on a PR your workers are fixing in the docs repo.",
		"- Stay quiet if nothing waits to be deployed; report only on Fridays.",
	} {
		if got := CurrentRules(own); got != own {
			t.Errorf("a rule the orchestrator wrote is now %q", got)
		}
	}
}

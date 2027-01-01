package orchestratorv2

import "strings"

// oldRules are whole lines of ready objectives' earlier rules that named a PR watch limit, had the orchestrator pick PRs to
// watch itself, or kept its daily check silent, and the line that took each one's place, if any. Orchestrators keep a copy
// of the rules they were made with, so these may still be stored. A line someone changed is theirs and stays.
var oldRules = func() map[string]string {
	const changed = `"new_commits" or "addressed", or with "ci_finished" only while its checks are still running (on finished checks it fires at once, every time)`
	const actOnIt = "check what changed and act on it within these rules"
	watch := func(which, event, again string) string {
		return "- Watch " + which + ", and each PR the user asks you to look at, with " + event + ". When it wakes you, " + again +
			", tell the user the update and set the watch again. At your watch limit, say which PRs you watch and ask whether to swap one or watch more."
	}
	const ask = "- When 5 or fewer PRs wait on the user, start a worker review for each right away, without asking. When more than 5 wait, tell the user how many, and ask in one question whether to start reviews for all of them now, one worker each"
	return map[string]string{
		ask + ", and follow them all, which raises your PR watch limit; otherwise review only the ones they pick.":                                                                                                                                                                                                                                                                                  ask + "; otherwise review only the ones they pick.",
		`- Watch only PRs from that queue where you posted a review for the user. Use "addressed" to return when all their threads are answered or their review is requested again. Check only what changed and whether each comment was fixed.`:                                                                                                                                                    reviewAgainRule,
		`- Watch only PRs from that queue where you posted a review for the user, and only with "addressed": it returns when all their threads are resolved or answered, or their review is requested again. Never watch "new_commits" or "ci_finished" unless the user asks for it: a push or a CI result is no reason to look again. Check only what changed and whether each comment was fixed.`: reviewAgainRule,
		`- Set no watch on a PR your workers are fixing unless the user asks, then with "needs_user" or the event they name: you are woken when it is ready for review, ready to merge, or stuck. Then tell the user what they need to do.`:                                                                                                                                                         "",
		watch("each PR your morning check picked out or your workers opened", changed, actOnIt):                                                                                                                                                                                                                                                                                                     watchRule,
		watch("each other PR your morning check picked out", changed, actOnIt):                                     watchRule,
		watch("each PR you tested", `"new_commits"`, "retest"):                                                     watchRule,
		watch("each PR you tested that none of your workers is fixing", `"new_commits"`, "retest"):                 watchRule,
		watch("each PR where you found a risk", `"new_commits"`, "scan again"):                                     watchRule,
		watch("each PR where you found a risk that none of your workers is fixing", `"new_commits"`, "scan again"): watchRule,
		"- Stay quiet if nothing waits to be tested and no watched PR changed.":                                    dailyRule,
		"- Stay quiet if nothing waits to be scanned and no watched PR changed.":                                   dailyRule,
		"- Stay quiet if nothing changed and nothing needs the user.":                                              dailyRule,
	}
}()

// CurrentRules is stored objective rules with the lines an earlier version gave every orchestrator brought up to date.
func CurrentRules(rules string) string {
	lines := strings.Split(rules, "\n")
	kept := lines[:0]
	for _, line := range lines {
		now, old := oldRules[line]
		if !old {
			now = line
		}
		if !old || now != "" {
			kept = append(kept, now)
		}
	}
	return strings.Join(kept, "\n")
}

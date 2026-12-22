package orchestratorv2

// Routine names and instructions an objective adds on its own.
const (
	MorningBriefRoutineName  = "Morning brief"
	DailyProgressRoutineName = "Daily progress check"
	ObjectiveRoutineSchedule = "0 9 * * *"

	MorningBriefInstruction  = "Follow your objective rules for the morning check. Review open follow-ups and start allowed work. Give a brief of up to five lines with links, decisions needed first, then what finished or started. Stay quiet if nothing changed and nothing needs attention."
	DailyProgressInstruction = "Review progress toward your objective and open follow-ups. Summarize changes, blockers and the next step. Stay quiet if nothing changed or there is no objective."
)

// templateRules holds the rules a ready objective starts with, by template id. The ids are the ones in the desktop's
// projectbots/orchestrator-objectives.ts. Only PR Reviewer comes set up so far; the other ready objectives start like
// one the user wrote.
var templateRules = map[string]string{
	"pr-reviewer": `- Each morning, and whenever the user asks, find every open PR in your repos that asks for the user's review. Skip drafts and the user's own PRs.
- ` + prReviewerFindAll + `
- When 5 or fewer PRs wait on the user, start a worker review for each right away, without asking. When more than 5 wait, tell the user how many, and ask in one question whether to start reviews for all of them now, one worker each, and follow them all, which raises your PR watch limit; otherwise review only the ones they pick.
- Each worker reviews one PR: what it changes, real bugs with file and line, and missing tests. It reads the code and never edits, pushes or posts.
- Give the user one short verdict per PR: approve, request changes, or needs their own look, with the reason and a link. Put the PRs only they can judge first.
- Post a review or comment on GitHub only after the user agrees to it. Never approve, merge or close a PR on your own.
- Watch only PRs from that queue where you posted a review for the user. Use "addressed" to return when all their threads are answered or their review is requested again. Check only what changed and whether each comment was fixed.
- Stay quiet about PRs that wait on their author.`,
}

// prReviewerFindAll is how PR Reviewer gets the whole review queue. A renamed repo's old name finds nothing in GitHub's
// search, and list commands stop at a page size, so both are spelled out.
const prReviewerFindAll = "Get the whole queue, never a first page: read each repo's current name with `gh repo view <its remote URL> --json nameWithOwner` (an old name finds nothing), " +
	"then run `gh search prs --review-requested=@me --state=open --limit 1000 --json repository,number,title,url,author,isDraft,updatedAt` once and keep the PRs in those repos. " +
	"Do not use `gh pr list` or a lower --limit for this. If the search returns 1000 PRs, say the list may be incomplete."

var templateBriefs = map[string]string{
	"pr-reviewer": "List every open PR in your repos that waits on the user's review, following your rules to get the whole queue. " +
		"Start worker reviews for the PRs that are new or changed since your last brief: right away when they are 5 or fewer, and after asking the user when there are more, as your rules say. " +
		"Then give the user one line per reviewed PR waiting on them: " +
		"the verdict, the reason and a link, those only they can judge first, and the total count. Add any PR you follow whose comments were answered. " +
		"Stay quiet if nothing waits on them and nothing changed.",
}

var templatesWithPRWatch = map[string]bool{
	"pr-reviewer": true,
}

// TemplateRules is the rules a ready objective starts with; ok is false for an unknown template.
func TemplateRules(template string) (rules string, ok bool) {
	rules, ok = templateRules[template]
	return rules, ok
}

// TemplateBrief is what a ready objective's morning brief does in place of the general one; ok is false when it has none.
func TemplateBrief(template string) (brief string, ok bool) {
	brief, ok = templateBriefs[template]
	return brief, ok
}

// TemplateNeedsPRWatch reports whether a ready objective comes back to PRs, so it starts with PR watch.
func TemplateNeedsPRWatch(template string) bool {
	return templatesWithPRWatch[template]
}

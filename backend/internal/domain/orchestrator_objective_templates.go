package domain

import (
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// orchestratorObjectiveTemplateRules holds the objective rules a ready objective starts with, by template id. The ids
// are the ones in frontend projectbots/orchestrator-objectives.ts.
var orchestratorObjectiveTemplateRules = map[string]string{
	"pr-reviewer": `- Each morning, and whenever the user asks, find every open PR in your repos that asks for the user's review. Skip drafts and the user's own PRs.
- ` + findAllOpenPRs("--review-requested=@me") + `
- When 5 or fewer PRs wait on the user, start a worker review for each right away, without asking. When more than 5 wait, tell the user how many, and ask in one question whether to start reviews for all of them now, one worker each, and follow them all, which raises your PR watch limit; otherwise review only the ones they pick.
- Each worker reviews one PR: what it changes, real bugs with file and line, and missing tests. It reads the code and never edits, pushes or posts.
- Give the user one short verdict per PR: approve, request changes, or needs their own look, with the reason and a link. Put the PRs only they can judge first.
- Post a review or comment on GitHub only after the user agrees to it. Never approve, merge or close a PR on your own.
- Watch only PRs from that queue where you posted a review for the user. Use "addressed" to return when all their threads are answered or their review is requested again, and "new_commits" too, as an author may push fixes without replying. Check only what changed and whether each comment was fixed.
- After a recheck, tell the user when the verdict changed, when every comment is fixed (ask whether to approve), or when all are answered but something is not fixed (say what is left and offer to reply). When their review was requested again and the PR changed since they reviewed it, always give the result. Otherwise stay quiet.
- Keep for the morning brief: a PR where only some comments are fixed, and a new request on a PR that has not changed since they reviewed it. Mention CI only when it was all they were waiting for or it changes the verdict.
- Stay quiet about PRs that wait on their author.`,
	"qa-engineer": ownPRQueueRules("tested", "testing", `- One worker tests one PR: it checks out the latest commit, runs the app, exercises the change end to end, and records the run as a file: video or screenshots for anything visible, the commands and output otherwise. It never edits, pushes or posts.
- Report each PR as passed, failed or not tested, with what failed or blocked it and links to the PR and the recording.`,
		watchRule("each PR you tested", `"new_commits"`, "retest")),
	"security-engineer": ownPRQueueRules("scanned", "scanning", `- One worker scans one PR's changes for real security risks: what an attacker could do, file and line, and a proposed fix. It reads the code and never edits, pushes or posts.
- Report each PR's risks, worst first, with the fix and a link, or that you found none. Leave out style and theoretical points.
- Start a worker to apply a fix only after the user agrees to it.`,
		watchRule("each PR where you found a risk", `"new_commits"`, "scan again")),
	"latency-optimizer": ownWorkRules(
		"Each morning, and whenever the user asks, time the app's main paths the same way each time and rank the slowest. If you cannot measure them, ask the user how.",
		"A PR to act on is a fix for a slow path you have not opened yet, or your open speed PR with failing checks, review comments or conflicts.",
		`- One worker fixes one path: it measures before and after the same way and opens a PR with both numbers. Drop a change that does not help.`),
	"cost-cutter": ownWorkRules(
		"Each morning, and whenever the user asks, look for idle, unused and oversized cloud resources you can read. Name each, its monthly cost and how you know. If you cannot see them or the bill, ask the user for access; never guess.",
		"A PR to act on is a cut the user agreed to with no PR yet, or your open cost PR with failing checks, review comments or conflicts.",
		`- Delete, resize or stop something only after the user agrees to that exact item. One yes covers one item. Starting without asking never replaces that yes.
- Once the user agrees, one worker makes that one cut as a PR, with how to undo it.`),
	"metric-optimizer": ownWorkRules(
		"If you do not know which metric the user cares about or how to measure it, ask before anything else. Each morning, and whenever the user asks, measure it and check your open change.",
		"A PR to act on is your next change, or your open metric PR with failing checks, review comments or conflicts.",
		`- Make one change at a time: one worker, one PR, with the metric before and after. Start the next only after this one is measured. Drop a change that does not help.`),
	"ios-engineer":     mobileRules("iOS", "simulator"),
	"android-engineer": mobileRules("Android", "emulator"),
}

var findOwnOpenPRs = findAllOpenPRs("--author=@me --repo <name>") + " Repeat `--repo <name>` once for each of your repos, so other repos cannot use up the limit."

const prCapAsk = "When more than 5 wait, tell the user how many and ask whether to go ahead; start none until they answer."

// ownPRQueueRules is for a ready objective that checks each PR the user opened.
func ownPRQueueRules(done, doing, work, watch string) string {
	return `- Each morning, and whenever the user asks, find every open PR in your repos that the user opened, drafts included.
- ` + findOwnOpenPRs + `
- A PR waits to be ` + done + ` unless you already ` + done + ` its latest commit or the user declined it. Note both for each PR, and compare with ` + "`gh pr view <url> --json headRefOid`" + `.
- When 5 or fewer PRs wait, start ` + doing + ` each right away, without asking. ` + prCapAsk + `
` + work + `
` + watch + `
- Stay quiet if nothing waits to be ` + done + ` and no watched PR changed.`
}

// ownWorkRules is for a ready objective whose workers open the PRs.
func ownWorkRules(morning, toActOn, work string) string {
	return `- ` + morning + `
- ` + findOwnOpenPRs + `
- ` + toActOn + `
- When 5 or fewer PRs wait to be acted on, start on each right away, without asking. ` + prCapAsk + `
` + work + `
- Merge or release only after the user agrees.
` + watchRule("each PR your morning check picked out or your workers opened", `"new_commits" or "addressed", or with "ci_finished" only while its checks are still running (on finished checks it fires at once, every time)`, "check what changed and act on it within these rules") + `
- Stay quiet if nothing changed and nothing needs the user.`
}

func mobileRules(platform, device string) string {
	return ownWorkRules(
		"Each morning, and whenever the user asks, check the open "+platform+" PRs you are handling. Build the features the user asked for; if none is waiting, ask what to build next rather than inventing one.",
		"A PR to act on is a requested feature with no PR yet, or your open "+platform+" PR with failing checks, review comments, conflicts or missing screenshots.",
		"- One worker takes one feature or PR: it builds it, runs it in the "+device+" and puts screenshots in the PR. If it cannot run the "+device+", say so instead of skipping the screenshots silently.")
}

func watchRule(which, event, again string) string {
	return `- Watch ` + which + `, and each PR the user asks you to look at, with ` + event + `. When it wakes you, ` + again + `, tell the user the update and set the watch again. At your watch limit, say which PRs you watch and ask whether to swap one or watch more.`
}

// findAllOpenPRs is how a ready objective gets its whole queue. A renamed repo's old name finds nothing in GitHub's
// search, and list commands stop at a page size, so both are spelled out.
func findAllOpenPRs(filter string) string {
	return "Get the whole queue, never a first page: read each repo's current name with `gh repo view <its remote URL> --json nameWithOwner` (an old name finds nothing), " +
		"then run `gh search prs " + filter + " --state=open --limit 1000 --json repository,number,title,url,author,isDraft,updatedAt` once and keep the PRs in those repos. " +
		"Do not use `gh pr list` or a lower --limit for this. If the search returns 1000 PRs, say the list may be incomplete."
}

// orchestratorObjectiveTemplateBriefs is what a ready objective's morning brief does, by template id, in place of the
// general brief.
var orchestratorObjectiveTemplateBriefs = map[string]string{
	"pr-reviewer": "List every open PR in your repos that waits on the user's review, following your rules to get the whole queue. " +
		"Start worker reviews for the PRs that are new or changed since your last brief: right away when they are 5 or fewer, and after asking the user when there are more, as your rules say. " +
		"Then give the user one line per reviewed PR waiting on them: " +
		"the verdict, the reason and a link, those only they can judge first, and the total count. Add any PR you follow whose comments were answered or partly fixed, and any where their review was requested again without changes since they reviewed it. " +
		"Stay quiet if nothing waits on them and nothing changed.",
	"qa-engineer":       checkBrief("List the open PRs the user opened and find which wait to be tested."),
	"security-engineer": checkBrief("List the open PRs the user opened and find which wait to be scanned."),
	"latency-optimizer": checkBrief("Measure the app's main paths, rank the slowest and check your open speed PRs."),
	"cost-cutter":       checkBrief("Look for new cloud waste and check your open cost PRs. Cut nothing the user has not agreed to."),
	"metric-optimizer":  checkBrief("Measure the metric and check your open change. If you do not know the metric, ask."),
	"ios-engineer":      checkBrief("Check your open iOS PRs and the features the user asked for."),
	"android-engineer":  checkBrief("Check your open Android PRs and the features the user asked for."),
}

func checkBrief(check string) string {
	return check + " Follow your rules for what to start and what to ask first. " +
		"Then tell the user what you found, started or need from them, with each result they have not heard yet. " +
		"Stay quiet if there is nothing new to tell."
}

// OrchestratorPRWatchGreeting is what a ready objective with PR watch says word for word in its first message.
const OrchestratorPRWatchGreeting = "I will keep a watch on your PRs and let you know of any updates."

// OrchestratorObjectiveTemplateNeedsPRWatch reports whether a ready objective starts with the PR watch tool.
func OrchestratorObjectiveTemplateNeedsPRWatch(template string) bool {
	_, ok := orchestratorObjectiveTemplateRules[template]
	return ok
}

// OrchestratorObjectiveTemplateRules is the rules a ready objective starts with; ok is false for an unknown template.
func OrchestratorObjectiveTemplateRules(template string) (rules string, ok bool) {
	rules, ok = orchestratorObjectiveTemplateRules[template]
	return rules, ok
}

// MorningBriefRoutineName identifies the default daily briefing.
const MorningBriefRoutineName = "Morning brief"

const dailyProgressName = "Daily progress check"

// UpdateObjectiveRoutines reconciles only schedules added by the objective.
// A nil brief leaves the current choice alone unless the objective changed.
func (cfg *ProjectConfig) UpdateObjectiveRoutines(changed bool, brief *bool, now time.Time) {
	if changed {
		cfg.Routines = slices.DeleteFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged })
	}
	if changed && cfg.Identity != nil && cfg.Identity.SetUp {
		cfg.SeedObjectiveRoutines(cfg.Identity.ObjectiveTemplate, now)
	}
	if brief == nil {
		return
	}
	if !*brief {
		before := len(cfg.Routines)
		cfg.Routines = slices.DeleteFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged && r.DeliversDigest })
		if before > 0 && len(cfg.Routines) == 0 && cfg.Identity != nil && cfg.Identity.SetUp && cfg.Identity.ObjectiveTemplate == "" {
			cfg.SeedObjectiveRoutines("", now)
		}
		return
	}
	for _, r := range cfg.Routines {
		if r.DeliversDigest || strings.EqualFold(r.Name, MorningBriefRoutineName) {
			return
		}
	}
	// A custom objective uses either the starter daily check or a daily brief.
	cfg.Routines = slices.DeleteFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged && r.Name == dailyProgressName })
	cfg.Routines = append(cfg.Routines, objectiveRoutine(now, MorningBriefRoutineName, "0 9 * * *",
		"Follow your objective rules for the morning check. Review open follow-ups and start allowed work. Give a brief of up to five lines with links, decisions needed first, then what finished or started. Stay quiet if nothing changed and nothing needs attention.", true))
}

// SeedObjectiveRoutines applies defaults once at creation, or when the objective changes. Respect supplied schedules.
// Without an objective there is nothing to check on, so it adds nothing.
func (cfg *ProjectConfig) SeedObjectiveRoutines(template string, now time.Time) {
	if len(cfg.Routines) != 0 || cfg.Identity == nil || strings.TrimSpace(cfg.Identity.Objective) == "" {
		return
	}
	if brief, ok := orchestratorObjectiveTemplateBriefs[template]; ok {
		cfg.Routines = append(cfg.Routines, objectiveRoutine(now, MorningBriefRoutineName, "0 9 * * *", brief, true))
		return
	}
	cfg.Routines = append(cfg.Routines, objectiveRoutine(now, dailyProgressName, "0 9 * * *",
		"Review progress toward your objective and open follow-ups. Summarize changes, blockers and the next step. Stay quiet if nothing changed or there is no objective.", false))
}

func objectiveRoutine(now time.Time, name, schedule, instruction string, digest bool) OrchestratorRoutine {
	return OrchestratorRoutine{
		ID: "rt_" + strings.ReplaceAll(uuid.NewString(), "-", ""), Name: name, Schedule: schedule, Instruction: instruction,
		ObjectiveManaged: true, RunAs: RoutineRunAsOrchestrator, DeliversDigest: digest, CreatedAt: now.UTC(),
	}
}

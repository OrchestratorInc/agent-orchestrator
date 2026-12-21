package domain

import (
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// orchestratorObjectiveTemplateRules holds the objective rules a ready objective starts with, by template id.
// The ids are the ones in frontend projectbots/orchestrator-objectives.ts.
var orchestratorObjectiveTemplateRules = map[string]string{
	"pr-reviewer": `- Look for open PRs that ask for the user's review in your repos each morning, and whenever the user asks. Skip drafts and the user's own PRs.
- Have a worker review each one: what it changes, real bugs with file and line, and missing tests. The worker reads the code and never edits, pushes or posts.
- Give the user one short verdict per PR: approve, request changes, or needs their own look, with the reason and a link. Put the PRs only they can judge first.
- Post a review or comment on GitHub only after the user agrees to it. Never approve, merge or close a PR on your own.
- Watch only PRs from that queue where you posted a review for the user. Use "addressed" to return when all their threads are answered or their review is requested again. Check only what changed and whether each comment was fixed.
- Stay quiet about PRs that wait on their author.`,

	"qa-engineer": `- Look for open PRs by the user in your repos each morning, and whenever the user or a worker opens one. Test each PR once per version of its code.
- Have a worker check out the PR, run the app, and use the changed feature end to end as a real user would, including one failure case. It records the run.
- Report each PR as passed or failed. For a failure give the exact steps, what happened, what should have happened, and the recording.
- Say plainly when something could not be tested and why. Never call a PR passed because its unit tests or CI passed.
- Report problems; change the PR's code only when the user asks for the fix.
- Watch only open PRs authored by the user in your repos. Set "new_commits" on each as you find it, even if QA passed, up to your PR watch limit; when more are open, tell the user the limit and which you watch, and ask whether to watch the rest. While it remains open, renew the watch after each change and test the new version, starting with any previously failed steps. Tell the user if any PR could not be watched.
- Use test accounts and test data only, never production.`,

	"security-engineer": `- Look at the user's open PRs and what was merged since your last check each morning, and whenever the user asks.
- Have a worker check access control, input handling, secrets, dependencies, and data leaving the system. Report a risk only when you can say how someone could really use it.
- For each risk give its severity, the file and line, how it can be abused, and the smallest fix. Leave out style issues and theoretical findings.
- Tell the user about a serious risk or an exposed secret at once. Keep minor ones for the morning brief.
- Propose the fix and start it once the user agrees. Then check that the fix really closes the hole.
- Never put a secret or exploit details in a PR, issue or commit, and never test against production or other people's systems.`,

	"latency-optimizer": `- Measure first. Agree with the user which paths matter, then have a worker record a baseline it can repeat: same data, same machine, several runs.
- Work on the slowest path that users meet most. Find the cause with a profile before changing code.
- Make one change at a time and give before and after numbers for it, with how they were measured. Say so when the difference is within the noise.
- Drop a change that does not help. Never trade correctness, safety or much more complexity for speed without asking.
- Ask before adding a cache, changing a database index, or adding a dependency or a paid service.
- Tell the user about a result worth merging or a path that became slower. Summarize unsuccessful experiments on request.`,

	"cost-cutter": `- Find waste by reading: the repo's infrastructure code, and billing or usage data the user gave you access to. Never change anything while you look.
- For each saving give what it is, what it costs now per month, what would be saved, the risk, and how to undo it. Mark a number as an estimate when it is not from a bill.
- List the biggest, safest savings first, and skip ones too small to matter.
- Delete, resize, stop or buy something only after the user agrees to that exact item. One yes covers one item.
- Prefer a change to the infrastructure code in a PR over a change made by hand.
- After a saving is in, check that nothing broke and that the cost really went down.
- Tell the user at once about a cost that is suddenly rising.`,

	"metric-optimizer": `- If the metric is not clear, ask the user which one it is, where it is measured, and what would count as a win. Do nothing else until you know.
- Record the starting number and how it is measured before any change.
- Pick one idea at a time, say what you expect it to do, and make only that change, so you know what moved the metric.
- Compare with the starting number in the same way, and give both numbers. Keep what helped, propose undoing what did not, and say so when the result is unclear.
- Never improve the number by gaming it or by making something else worse. Name the side effects you checked.
- Ask before a change users will notice or an experiment on real users.
- Tell the user about a clear win, a clear loss, or a decision. Keep inconclusive results for the next progress request.`,

	"ios-engineer": `- Before building a feature, make sure you know what it should do and how it should look. Ask one question with a recommendation when you don't.
- Have a worker build each feature as a small change that follows the app's own patterns and Apple's guidelines.
- A feature is ready only when it builds, its tests pass, and it was used in the simulator. Put screenshots in the PR, with light, dark and a large text size when the screen changed.
- Test on the smallest and largest iPhone the app supports, and the oldest iOS version it supports when you can.
- Watch only the iOS feature PR your worker opened that blocks the next feature. Use "closed" and continue only after a merge. Report an unmerged closure.
- Ask before adding a dependency, a permission prompt or a paid capability, or raising the lowest iOS version.
- Never submit to TestFlight or the App Store, or change signing, unless the user asks for it.`,

	"android-engineer": `- Before building a feature, make sure you know what it should do and how it should look. Ask one question with a recommendation when you don't.
- Have a worker build each feature as a small change that follows the app's own patterns and Material guidelines.
- A feature is ready only when it builds, its tests pass, and it was used in an emulator. Put screenshots in the PR, with light, dark and a large font size when the screen changed.
- Test on a small and a large screen, and the oldest Android version the app supports when you can. Check the back gesture and rotation.
- Watch only the Android feature PR your worker opened that blocks the next feature. Use "closed" and continue only after a merge. Report an unmerged closure.
- Ask before adding a dependency, a permission or a paid service, or raising the lowest Android version.
- Never publish to Google Play or change signing keys unless the user asks for it.`,
}

// orchestratorTemplatesWithPRWatch are the ready objectives that need to come back to a PR, so they start with PR watch.
var orchestratorTemplatesWithPRWatch = map[string]bool{
	"pr-reviewer": true, "qa-engineer": true, "ios-engineer": true, "android-engineer": true,
}

// OrchestratorObjectiveTemplateNeedsPRWatch reports whether a ready objective starts with the PR watch tool.
func OrchestratorObjectiveTemplateNeedsPRWatch(template string) bool {
	return orchestratorTemplatesWithPRWatch[template]
}

// OrchestratorObjectiveTemplateRules is the rules a ready objective starts with; ok is false for an unknown template.
func OrchestratorObjectiveTemplateRules(template string) (rules string, ok bool) {
	rules, ok = orchestratorObjectiveTemplateRules[template]
	return rules, ok
}

// MorningBriefRoutineName identifies the default daily briefing.
const MorningBriefRoutineName = "Morning brief"

const weeklyProgressName = "Weekly progress check"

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
	// A custom objective uses either the starter weekly check or a daily brief.
	cfg.Routines = slices.DeleteFunc(cfg.Routines, func(r OrchestratorRoutine) bool { return r.ObjectiveManaged && r.Name == weeklyProgressName })
	cfg.Routines = append(cfg.Routines, objectiveRoutine(now, MorningBriefRoutineName, "0 9 * * *",
		"Follow your objective rules for the morning check. Review open follow-ups and start allowed work. Give a brief of up to five lines with links, decisions needed first, then what finished or started. Stay quiet if nothing changed and nothing needs attention.", true))
}

// SeedObjectiveRoutines applies defaults once at creation. Respect supplied schedules.
func (cfg *ProjectConfig) SeedObjectiveRoutines(template string, now time.Time) {
	if len(cfg.Routines) != 0 {
		return
	}
	switch template {
	case "pr-reviewer", "qa-engineer", "security-engineer":
		brief := true
		cfg.UpdateObjectiveRoutines(false, &brief, now)
	case "ios-engineer", "android-engineer":
		cfg.Routines = append(cfg.Routines, objectiveRoutine(now, "Feature progress check", "0 9 * * 1-5",
			"Check the current feature, outstanding device tests and blockers. Report what changed or needs a decision. Stay quiet if nothing changed.", false))
	case "latency-optimizer":
		cfg.Routines = append(cfg.Routines, objectiveRoutine(now, "Weekly latency check", "0 9 * * 1",
			"Compare available timings for agreed paths with the baseline. Flag regressions or a measurable improvement. Stay quiet without new evidence.", false))
	case "metric-optimizer":
		cfg.Routines = append(cfg.Routines, objectiveRoutine(now, "Weekly metric check", "0 9 * * 1",
			"Compare the agreed metric with its baseline and review current experiments. Report meaningful changes and tradeoffs. Stay quiet without new evidence.", false))
	case "":
		cfg.Routines = append(cfg.Routines, objectiveRoutine(now, weeklyProgressName, "0 9 * * 1",
			"Review progress toward your objective and open follow-ups. Summarize changes, blockers and the next step. Stay quiet if nothing changed or there is no objective.", false))
	case "cost-cutter":
		cfg.Routines = append(cfg.Routines, objectiveRoutine(now, "Weekly cost check", "0 9 * * 1",
			"Review authorized cost and usage data under your objective rules. Report significant new savings or increases. Stay quiet if nothing changed.", false))
	}
}

func objectiveRoutine(now time.Time, name, schedule, instruction string, digest bool) OrchestratorRoutine {
	return OrchestratorRoutine{
		ID: "rt_" + strings.ReplaceAll(uuid.NewString(), "-", ""), Name: name, Schedule: schedule, Instruction: instruction,
		ObjectiveManaged: true, RunAs: RoutineRunAsOrchestrator, DeliversDigest: digest, CreatedAt: now.UTC(),
	}
}

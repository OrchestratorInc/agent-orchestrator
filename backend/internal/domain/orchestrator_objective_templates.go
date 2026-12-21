package domain

import (
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// orchestratorObjectiveTemplateRules holds the objective rules a ready objective starts with, by template id. The ids
// are the ones in frontend projectbots/orchestrator-objectives.ts. Only PR Reviewer comes set up so far; the other
// ready objectives start like one the user wrote.
var orchestratorObjectiveTemplateRules = map[string]string{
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

// orchestratorObjectiveTemplateBriefs is what a ready objective's morning brief does, by template id, in place of the
// general brief.
var orchestratorObjectiveTemplateBriefs = map[string]string{
	"pr-reviewer": "List every open PR in your repos that waits on the user's review, following your rules to get the whole queue. " +
		"Start worker reviews for the PRs that are new or changed since your last brief: right away when they are 5 or fewer, and after asking the user when there are more, as your rules say. " +
		"Then give the user one line per reviewed PR waiting on them: " +
		"the verdict, the reason and a link, those only they can judge first, and the total count. Add any PR you follow whose comments were answered. " +
		"Stay quiet if nothing waits on them and nothing changed.",
}

// orchestratorTemplatesWithPRWatch are the ready objectives that need to come back to a PR, so they start with PR watch.
var orchestratorTemplatesWithPRWatch = map[string]bool{
	"pr-reviewer": true,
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

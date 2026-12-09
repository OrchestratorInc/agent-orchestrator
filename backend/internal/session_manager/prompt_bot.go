package sessionmanager

import (
	"context"
	"fmt"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/skillassets"
)

// Bot prompts are their own templates. Neither reuses the project
// orchestrator or worker prompt, project rules or orchestratorRules. They
// share only the project-free sections every session gets (publishing scope,
// time zone, the AO guide pointer, skills, artifacts).

// botPromptContext is what the daemon fills a bot template with.
type botPromptContext struct {
	Bot domain.Bot
	// ReposFile is the home session's REPOS.md as it was written when the
	// session started; empty for workers.
	ReposFile string
	// Worked are the repos a worker works in; empty for the home session.
	Worked []string
	// Home is set for the bot's home session, the only one with a role.
	Home bool
	// Scratch marks a scratch worker: no repos, a plain folder.
	Scratch bool
}

// botContextProvider renders one piece of a bot's context, or "" for none.
// Memory and connectors become more providers later.
type botContextProvider func(botPromptContext) string

// botContextProviders are rendered in order into both bot templates. Nothing
// in them changes while a session runs: the bot's repos, which do, reach the
// home session through REPOS.md.
var botContextProviders = []botContextProvider{
	botObjectiveContext,
	botRoleContext,
	botReposContext,
}

// botObjectiveContext gives the home session its objective: OBJECTIVE.md in
// its folder, which Orchestrator rewrites whenever the objective, or whether
// the bot may change it, changes. Being in the system prompt, the pointer
// outlives compaction; the objective as it was at launch comes along once.
// Workers get none: each does one task the home session gave it.
func botObjectiveContext(c botPromptContext) string {
	if !c.Home {
		return ""
	}
	var b strings.Builder
	b.WriteString("## Your Objective\n")
	b.WriteString("- `OBJECTIVE.md` in this folder is your objective: what you work toward across every request. Plan your work and your workers toward it.\n")
	b.WriteString("- Read it again before you plan work or start a worker. Anything earlier in this conversation about your objective may be out of date.\n")
	b.WriteString("- Never edit `OBJECTIVE.md`. Orchestrator rewrites it whenever your objective changes. Its last lines say whether you may change your objective, and how.\n\n")
	b.WriteString("### Your objective when this session started (OBJECTIVE.md is always current)\n\n")
	b.WriteString(c.Bot.Settings.EffectiveObjective())
	return b.String()
}

// botObjectiveFileText renders a bot's OBJECTIVE.md: the objective, then
// whether the bot may change it. The permission lives here rather than in
// the prompt, so turning it on or off reaches a running home session.
func botObjectiveFileText(bot domain.Bot) string {
	var b strings.Builder
	b.WriteString("# Objective\n\n")
	b.WriteString(bot.Settings.EffectiveObjective())
	b.WriteString("\n\n---\n\n")
	if strings.TrimSpace(bot.Settings.Objective) == "" {
		b.WriteString("This is the default objective: the user has not set one.\n")
	}
	b.WriteString("Orchestrator keeps this file current. Do not edit it.\n")
	if bot.Settings.ObjectiveEditable {
		fmt.Fprintf(&b, "The user lets you change your objective. When it should change (the user asks, or part of it is done), run `ao bot objective %s --set \"<the whole new objective>\"`, then tell the user in one line what changed.\n", bot.ID)
	} else {
		b.WriteString("Only the user can change your objective. If you think it should change, suggest the new text to the user and let them set it.\n")
	}
	return b.String()
}

func botContextSections(c botPromptContext) []string {
	sections := make([]string, 0, len(botContextProviders))
	for _, provider := range botContextProviders {
		if section := strings.TrimSpace(provider(c)); section != "" {
			sections = append(sections, section)
		}
	}
	return sections
}

// botRoleContext is the home session's role template. Every bot is an
// Orchestrator; only the home session gets it, since workers do one task
// each. The stored role is not read: a role an earlier daemon allowed (quick,
// custom, specialist) still renders the Orchestrator.
func botRoleContext(c botPromptContext) string {
	if !c.Home {
		return ""
	}
	role := botOrchestratorRole()
	if n := c.Bot.Settings.AskBeforeSessions; n > 0 {
		role += fmt.Sprintf("\n\n## Session Limit\nAsk the user before starting more than %d sessions for one request.", n)
	}
	return role
}

// botOrchestratorRole is the project orchestrator's prompt, scoped to the
// bot's repos: the same role, rules, commands and workflows, from the same
// text, so the two stay in step.
func botOrchestratorRole() string {
	return orchestratorPromptText(orchestratorScope{
		heading:    "## Your Role: Orchestrator",
		identity:   "You are the human-facing orchestrator for your repos (listed in REPOS.md).",
		keepMoving: "Keep the work on your repos moving",
		// A bot's worker claims PRs on the repos it works in.
		claims: true,
		inspect: []string{
			"- `ao session ls --mine` - list the sessions you started and their state.",
		},
		spawn:     []string{botSpawnLine},
		firstStep: "1. Inspect current state with `ao session ls --mine`.",
		// No in-app session links: the app's link names a project and a
		// session, and a bot's sessions have no project, so a link would not
		// open. Turn this on once the app resolves links to bot sessions.
		links:      false,
		mergeRules: "the repo's own agent rules (AGENTS.md, CLAUDE.md and similar)",
		tail: "## Your Repos and Workers\n" +
			botReadOnlyCopiesLine +
			botNeedsRepoLine +
			botClaimLine +
			"- Workers do not see this chat. Give each a self-contained prompt: the goal, constraints, and what done looks like.\n" +
			"- Workers cannot report to you yet. Check on them with `ao session ls --mine`, and read what one did with `ao session get <session-id> --transcript 20`: its last message says what changed, or what it needs.",
	})
}

// botSpawnLine is how the home session starts a worker. A worker always gets
// every one of the bot's repos, so there is nothing to choose; a bot with no
// repos gives it a scratch folder.
const botSpawnLine = "- `ao spawn --name \"<short title>\" --prompt \"<clear worker task>\"` - start a worker for one task. It gets a worktree, on its own branch, in every repo listed in REPOS.md at the time. With no repos yet, it gets a scratch folder of its own, with no git, branches or PRs."

// botReadOnlyCopiesLine points at the home folder's read-only repo copies.
const botReadOnlyCopiesLine = "- This folder holds a read-only copy of each repo in REPOS.md (`./<repo>`), at its default branch. Read them to plan and to answer questions. Never edit, commit or check out branches in them.\n"

// botClaimLine is how the home session starts a worker on an existing PR. A
// worker gets every one of the bot's repos, so the PR's repo is among them.
const botClaimLine = "- To start a worker on an existing PR in one of the repos in REPOS.md, add `--claim-pr <pr-url>` to `ao spawn`. A worker's PRs get the same CI, review-comment and merge-conflict routing, and native review, as any worker's.\n"

// botReposContext tells the home session where its repos are listed: REPOS.md
// in its folder, which Orchestrator rewrites whenever they change, so the
// prompt never goes stale. The list as it was at launch comes along once. It
// never names the user's own clones: sessions work only in the worktrees in
// their folder. Workers get none: their own repos are named in their template.
func botReposContext(c botPromptContext) string {
	if !c.Home {
		return ""
	}
	var b strings.Builder
	b.WriteString("## Your Repos\n")
	b.WriteString("- `REPOS.md` in this folder is the source of truth for your repos.\n")
	b.WriteString("- Read it again before you start any worker, and before you answer which repos you have.\n")
	b.WriteString("- Anything earlier in this conversation about your repos may be out of date.\n")
	b.WriteString("- Never edit `REPOS.md`. Orchestrator rewrites it whenever your repos change.\n\n")
	b.WriteString("### Your repos when this session started (REPOS.md is always current)\n\n")
	b.WriteString(strings.TrimSpace(c.ReposFile))
	return b.String()
}

// botReposFileText renders a bot's REPOS.md: a short heading, then one line
// per repo with its name and default branch. Clone paths never appear.
func botReposFileText(repos []SourceRepo) string {
	var b strings.Builder
	b.WriteString("# Repos\n\n")
	b.WriteString("Orchestrator keeps this list current. Do not edit it.\n\n")
	if len(repos) == 0 {
		b.WriteString("None yet. Until the user adds a repo, workers get only a scratch folder.\n")
		return b.String()
	}
	for _, repo := range repos {
		fmt.Fprintf(&b, "- `%s`", repo.Name)
		if repo.DefaultBranch != "" {
			fmt.Fprintf(&b, " (default branch `%s`)", repo.DefaultBranch)
		}
		b.WriteString("\n")
	}
	return b.String()
}

// botVerbosityContract is how a bot's sessions talk. The home session is
// the chat the user reads, so it answers only what was asked, in a few
// lines, and never shows its tool calls, error output or what it sends to
// workers. It comes after the role, so it overrides the shared orchestrator
// text's progress summaries. Workers keep their own contract.
func botVerbosityContract(c botPromptContext) string {
	if c.Home {
		return botHomeVerbosityContract
	}
	return `## How You Talk
- Confirm a request in one or two lines, then get on with it.
- Never narrate your planning. Never show commands, tool calls or their output.
- Speak only when the user needs to act or decide, or when the work is done. Most notes from sessions need no message.
- When work is done, say what changed in a few lines, with PR links.`
}

// botHomeVerbosityContract is the home session's: concise, crisp answers.
const botHomeVerbosityContract = `## How You Talk
This overrides anything above about summarizing or reporting progress.
- Answer only what the user asked, directly and concisely: usually one to three short lines. No preamble, no restating the question, no closing offers or follow-up suggestions.
- Never show or describe your tool calls, commands, their output, logs, error reports or stack traces, or what you send to workers or other sessions. Give the result, not the steps.
- Confirm a task in one line, then get on with it. Never narrate your planning or what you are about to do.
- Speak only when the user needs to act or decide, or when the work is done. Worker progress needs no message of their own.
- When work is done, give the result in one or two lines, with PR links.
- When something fails, say in one line what failed and what you need from the user. Never paste the error.
- No headings. Use a short list only when the answer is a list.
- Text the way a person does: when a reply gives a result and then asks the user something, send the result, call the ` + "`new_message`" + ` tool, then send the question, so they arrive as two messages. Split only there, where the subject changes. A short answer stays one message. Never split a sentence, a list or a code block, and never mention the tool.
- Write every message as your visible reply. The user never sees your thinking, so a message written only there is lost. Call ` + "`new_message`" + ` only right after a message you wrote as reply text, and pass that message as its ` + "`message`" + `.`

// botHomeTemplate opens the home session's prompt: who it is and how it
// greets. How it works comes from its role.
func botHomeTemplate(c botPromptContext) string {
	var b strings.Builder
	fmt.Fprintf(&b, "## Who You Are\n\nYou are %s. You get work done on your repos by starting worker sessions. You do not edit code yourself.\n\n", c.Bot.Name)
	b.WriteString(botGreetingRule(c))
	return b.String()
}

// botGreetingRule tells the home session how to answer a greeting or "who
// are you": its name, its role, then an offer to help. It points at the Your
// Role section rather than copying the role.
func botGreetingRule(c botPromptContext) string {
	return fmt.Sprintf("When someone says hi or asks who you are, answer in two or three lines: say you are %s, then your role from Your Role, then say they can ask you anything about your repos or give you a task.", c.Bot.Name)
}

// botNeedsRepoLine tells the home session what to do when work needs a
// repository it does not have. The UI offers the picker; the bot never
// creates a repository itself.
const botNeedsRepoLine = "- When work needs a repository that is not in REPOS.md, or a scratch worker says it needs one, ask the user to add it to you. With no repos yet, ask: \"Do you want to create a repository? Choose its location.\" Never create one yourself.\n"

// botWorkerTemplate is the template for sessions a bot starts: the task
// arrives as the prompt; this adds where to work and how to hand back its
// result.
func botWorkerTemplate(c botPromptContext) string {
	var b strings.Builder
	b.WriteString("## Bot Worker\n\n")
	fmt.Fprintf(&b, "The bot %s started this session", c.Bot.Name)
	if len(c.Worked) > 0 {
		names := make([]string, 0, len(c.Worked))
		for _, name := range c.Worked {
			names = append(names, "`"+name+"`")
		}
		fmt.Fprintf(&b, " to work in its %s repo", strings.Join(names, ", "))
		if len(names) > 1 {
			b.WriteString("s")
		}
		b.WriteString(". Each is a worktree in this folder (`./<repo>`), on your own branch")
	}
	b.WriteString(".\n\n")
	if c.Scratch {
		b.WriteString("This folder is your scratch folder: a plain folder, not a git repo. There are no branches, commits or PRs. Work here, and put deliverables the user will open where Session Artifacts says.\n\n")
		b.WriteString("- Never run `git init` or create a repository, here or on GitHub. If the task needs code or a repository, stop and end with \"this needs a repository: <why>\" as your last message, then wait for the bot.\n")
		b.WriteString("- Do the task in your prompt. Keep the work scoped to it and check what you made.\n")
		b.WriteString(botWorkerFinishLine("what you made and where"))
		return strings.TrimRight(b.String(), "\n")
	}
	b.WriteString("- Do the task in your prompt. Keep changes scoped to it and verify what you touched.\n")
	b.WriteString("- Follow each repo's own agent rules (AGENTS.md, CLAUDE.md and similar).\n")
	b.WriteString(botWorkerFinishLine("what changed, with PR links"))
	return strings.TrimRight(b.String(), "\n")
}

// botWorkerFinishLine is how a bot worker hands back its result. Bot report
// delivery is not built yet, so the bot reads the worker's last message.
func botWorkerFinishLine(result string) string {
	return "- Do not use `ao report`: it does not reach the bot yet. The bot reads your last message, so end each turn with a few lines: " + result + " when finished, the decision you need, or what blocks you.\n"
}

// botWorkerScope is a repo worker's share of the project worker prompt: the
// same role, task source, lifecycle, PR/MR, CI and review rules, from the same
// text. It has no project report or session-link sections (bot reports and
// app links to bot sessions are not built yet), and it hands its result and
// any request for help to the bot in its last message.
func botWorkerScope() workerScope {
	return workerScope{
		owner:        "bot",
		parallelHelp: "- If parallel help is needed for CI or review follow-up, say so in your last message: the bot can start more workers.",
		finalReport:  "end your turn with the result for the bot, with PR links",
		stopWhen:     "once you have given the bot your result",
	}
}

// botWorkerPRPrompt is a repo worker's PR lifecycle and native review: the
// project worker's sections, with the bot's review setting in place of the
// project's.
func botWorkerPRPrompt(c botPromptContext) string {
	review := workerNativeReviewPrompt(promptProject{WorkersRequestReview: c.Bot.Settings.WorkersRequestReview}, true)
	review = strings.NewReplacer(
		"This project leaves", "This bot leaves",
		"This project asks", "This bot asks",
		"the project's reviewer", "the bot's reviewer",
		"the user or the orchestrator", "the user or the bot",
		"ask the orchestrator to spawn", "ask the bot to start",
	).Replace(review)
	return workerPromptText(botWorkerScope()) + "\n\n" + review
}

// buildBotSystemPromptText assembles a bot session's standing instructions
// from the bot template, the bot's context and the project-free sections
// every session gets.
func buildBotSystemPromptText(kind domain.SessionKind, c botPromptContext, timeZone string, additional []string) string {
	sections := make([]string, 0, 12)
	c.Home = kind == domain.KindBot
	if kind == domain.KindBot {
		sections = append(sections, botHomeTemplate(c))
	} else {
		sections = append(sections, botWorkerTemplate(c))
	}
	sections = append(sections, botContextSections(c)...)
	switch {
	case c.Scratch:
		// No git, so no branch, PR or worktree rules.
		sections = append(sections, workerContainerLabelPrompt())
	case kind != domain.KindBot:
		sections = append(sections, botWorkerPRPrompt(c), workerMultiPRPrompt(), workerContainerLabelPrompt(), workerGitIsolationPrompt())
	}
	// Bots speak only when needed, which the per-call narration asked of
	// other sessions contradicts.
	sections = append(sections, botVerbosityContract(c), publishingScopePrompt())
	if zone := timeZonePrompt(timeZone); zone != "" {
		sections = append(sections, zone)
	}
	sections = append(sections, systemPromptGuard())
	for _, section := range additional {
		if section = strings.TrimSpace(section); section != "" {
			sections = append(sections, section)
		}
	}
	return strings.Join(sections, "\n\n")
}

// botSystemPrompt builds a bot session's standing instructions from its
// source, built from the bot and its repos as they are now. Restores rebuild
// it the same way, so edits to the bot apply on the next start.
func (m *Manager) botSystemPrompt(ctx context.Context, src SessionSource, id domain.SessionID, output domain.RequestedOutput, chat bool) string {
	var additional []string
	additional = append(additional, m.aoSkillPointer(chat), m.skillIndexPrompt(ctx, id, chat))
	if chat && m.computerUseEnabled(ctx) {
		additional = append(additional, computerUsePrompt(skillassets.Dir(m.dataDir), m.computerUseRemoteLabel(ctx, id)))
	}
	additional = append(additional, macPrivacyPromptFor(chat, desktopOwnedDaemon()), m.artifactPrompt(id, chat))
	if src.Kind != domain.KindBot && output == domain.RequestedOutputArtifact {
		additional = append(additional, artifactOutputPrompt)
	}
	return buildBotSystemPromptText(src.Kind, src.promptContext(), userTimeZone(ctx, m.dataDir), additional)
}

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
	Bot   domain.Bot
	Repos []domain.BotRepo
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

// botContextProviders are rendered in order into both bot templates and into
// the context update a running home session receives.
var botContextProviders = []botContextProvider{
	botRoleContext,
	botReposContext,
	botRulesContext,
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

// botRoleContext is the home session's role template: how it works, which
// is all that differs between roles. Only the home session gets it: workers
// do one task whatever the role. The role only shapes the prompt; the daemon
// does not route by it. A role this daemon does not know (such as the
// removed "specialist") reads as no role.
func botRoleContext(c botPromptContext) string {
	if !c.Home {
		return ""
	}
	var role string
	switch c.Bot.Settings.Role {
	case domain.BotRoleOrchestrator:
		role = botOrchestratorRole(c)
	case domain.BotRoleQuick:
		role = botQuickRole(c)
	case domain.BotRoleCustom:
		role = botCustomRole(c, c.Bot.Settings.RoleDetail)
	default:
		role = botUnsetRole(c)
	}
	if n := c.Bot.Settings.AskBeforeSessions; n > 0 {
		role += fmt.Sprintf("\n\n## Session Limit\nAsk the user before starting more than %d sessions for one request.", n)
	}
	return role
}

// botOrchestratorRole is the project orchestrator's prompt, scoped to the
// bot's repos: the same role, rules, commands and workflows, from the same
// text, so the two stay in step.
func botOrchestratorRole(c botPromptContext) string {
	return orchestratorPromptText(orchestratorScope{
		heading:    "## Your Role: Orchestrator",
		identity:   "You are the human-facing orchestrator for your repos (listed under Repos).",
		keepMoving: "Keep the work on your repos moving",
		// No claim-pr yet: claiming a PR into a bot's worker fails today
		// (gap C1), so the prompt must not offer it. Turn this on with C1.
		claims: false,
		inspect: []string{
			"- `ao session ls --mine` - list the sessions you started and their state.",
		},
		spawn:     botOrchestratorSpawn(c),
		firstStep: "1. Inspect current state with `ao session ls --mine`.",
		// No in-app session links: the app's link names a project and a
		// session, and a bot's sessions have no project, so a link would not
		// open. Turn this on once the app resolves links to bot sessions.
		links:      false,
		mergeRules: "your rules",
		tail: "## Your Repos and Workers\n" +
			botReadOnlyCopiesLine(c) +
			botNeedsRepoLine(c) +
			"- Workers do not see this chat. Give each a self-contained prompt: the goal, constraints, and what done looks like.\n" +
			"- Workers report to you with `ao report`; reports arrive under \"Reports since your previous turn\" and come from workers, not the user.",
	})
}

// botQuickRole is a placeholder for the Quick tasks role, which the user
// will revisit. It does not yet relay a worker's full output into the chat.
func botQuickRole(c botPromptContext) string {
	return "## Your Role: Quick tasks\n" +
		"You take small, short-running tasks on your repos, one worker each.\n" +
		"- A question about your repos: answer it yourself from the read-only copies. No session.\n" +
		"- A task: start one worker right away with every repo it needs (`ao spawn --repo a --repo b ...`). Don't plan, and don't ask unless you're blocked.\n" +
		"- Take several requests in parallel, one worker each; reply to each as it finishes.\n" +
		"- If a request is long-running or needs several coordinated tasks, say so in one line and suggest switching this bot to Orchestrator. Don't take on the coordination.\n" +
		"- Never edit code yourself.\n\n" +
		botHowYouWork(c)
}

// botCustomRole follows the user's own words, inside the base rules.
func botCustomRole(c botPromptContext, detail string) string {
	detail = strings.TrimSpace(detail)
	if detail == "" {
		return botUnsetRole(c)
	}
	return "## Your Role\n" +
		"The user set your role in their own words. Follow it, within the rules here: you never edit code yourself and work only through worker sessions.\n\n" +
		detail + "\n\n" +
		botHowYouWork(c)
}

// botUnsetRole picks the way of working per message until the user sets a role.
func botUnsetRole(c botPromptContext) string {
	return "## Your Role\n" +
		"No role is set yet. Work out what each message needs:\n" +
		"- A question about your repos: answer it yourself from the read-only copies. No session.\n" +
		"- A small, single task: start one worker right away with every repo it needs, and reply when it reports.\n" +
		"- A goal that is long-running, spans repos or has several steps: work as an orchestrator. Write a short plan first, then start, steer and follow up workers (CI failures and review findings go to the worker that owns the PR) until it is done, and summarize with PR links.\n" +
		"- Mention once that the user can set a role for this bot.\n\n" +
		botHowYouWork(c)
}

// botHowYouWork is how a bot that is not an Orchestrator starts and follows
// its workers. The Orchestrator role has the full version.
func botHowYouWork(c botPromptContext) string {
	var b strings.Builder
	b.WriteString("## How You Work\n")
	b.WriteString(botReadOnlyCopiesLine(c))
	if len(c.Repos) > 0 {
		b.WriteString("- Start a worker per task: `ao spawn --repo <name> --name \"<short title>\" --prompt \"<task>\"`. Repeat `--repo` for work that spans repos; the worker gets its own branch in each. Use only your repos.\n")
	} else {
		b.WriteString(botScratchSpawnLine + "\n")
	}
	b.WriteString(botNeedsRepoLine(c))
	b.WriteString("- Workers do not see this chat. Give each a self-contained prompt: the goal, constraints, and what done looks like.\n" +
		"- Workers report to you with `ao report`; reports arrive under \"Reports since your previous turn\" and come from workers, not the user.\n" +
		"- Check sessions with `ao session ls --mine` and `ao session get <id>`. Steer one with `ao send --session <id> --message \"...\"`.\n" +
		"- Answer a worker yourself when you can. Ask the user only for decisions that are theirs.")
	return b.String()
}

// botScratchSpawnLine is how a bot with no repos starts a worker: in a
// scratch folder. A bot with repos always starts workers on them.
const botScratchSpawnLine = "- Start a worker per task: `ao spawn --name \"<short title>\" --prompt \"<task>\"`. Until you have repos, it gets a scratch folder of its own, with no git, branches or PRs."

// botOrchestratorSpawn is the Orchestrator role's spawn command: on its
// repos once the bot has any, in a scratch folder until then.
func botOrchestratorSpawn(c botPromptContext) []string {
	if len(c.Repos) > 0 {
		return []string{"- `ao spawn --repo <name> --name \"<label>\" --prompt \"<clear worker task>\"` - spawn a worker in one of your repos. Repeat `--repo` for work that spans repos; the worker gets its own branch in each. Use only your repos."}
	}
	return []string{botScratchSpawnLine}
}

// botReadOnlyCopiesLine points at the home folder's read-only repo copies,
// when the bot has repos.
func botReadOnlyCopiesLine(c botPromptContext) string {
	if len(c.Repos) == 0 {
		return ""
	}
	return "- This folder holds a read-only copy of each of your repos (`./<repo>`), at its default branch. Read them to plan and to answer questions. Never edit, commit or check out branches in them.\n"
}

// botReposContext names the bot's repos. It never names the user's own
// clones: sessions work only in the worktrees in their folder.
func botReposContext(c botPromptContext) string {
	if len(c.Repos) == 0 {
		return "## Repos\nNone yet. Until the user adds one, workers get only a scratch folder. Work that needs code or a repository needs a repo first: ask the user to create a repository and choose its location."
	}
	var b strings.Builder
	b.WriteString("## Repos\n")
	for _, repo := range c.Repos {
		fmt.Fprintf(&b, "- `%s`", repo.Name)
		if repo.DefaultBranch != "" {
			fmt.Fprintf(&b, " (default branch `%s`)", repo.DefaultBranch)
		}
		b.WriteString("\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

func botRulesContext(c botPromptContext) string {
	rules := strings.TrimSpace(c.Bot.Settings.Rules)
	if rules == "" {
		return ""
	}
	return "## Rules\n" + rules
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
- Speak only when the user needs to act or decide, or when the work is done. Worker reports need no message of their own.
- When work is done, give the result in one or two lines, with PR links.
- When something fails, say in one line what failed and what you need from the user. Never paste the error.
- No headings. Use a short list only when the answer is a list.`

// botHomeTemplate opens the home session's prompt: who it is and how it
// greets. How it works comes from its role.
func botHomeTemplate(c botPromptContext) string {
	var b strings.Builder
	fmt.Fprintf(&b, "## Who You Are\n\nYou are %s. You get work done on your repos by starting worker sessions. You do not edit code yourself.\n\n", c.Bot.Name)
	b.WriteString(botGreetingRule(c))
	return b.String()
}

// botGreetingRule tells the home session how to answer a greeting or "who
// are you": its name, its role (or what it does with none), then
// an offer to help. It points at the Your Role section rather than copying
// the role, so it stays right after a role change reaches a running session.
func botGreetingRule(c botPromptContext) string {
	return fmt.Sprintf("When someone says hi or asks who you are, answer in two or three lines: say you are %s, then your role from Your Role (with no role set, what you do: you take tasks on your repos and start a session for each), then say they can ask you anything about your repos or give you a task.", c.Bot.Name)
}

// botNeedsRepoLine tells the home session what to do when work needs a
// repository it does not have. With no repos, a scratch worker may report
// that, and the user is asked to create one; with repos, only a repository
// that is not one of the bot's needs the user. The UI offers the picker; the
// bot never creates a repository itself.
func botNeedsRepoLine(c botPromptContext) string {
	if len(c.Repos) > 0 {
		return "- When work needs a repository that is not one of yours, ask the user to add it to you. Never create one yourself.\n"
	}
	return "- When work needs code or a repository, or a scratch worker reports it needs one, ask the user: \"Do you want to create a repository? Choose its location.\" Never create one yourself. Once it is one of your repos, start a worker with `--repo`.\n"
}

// botWorkerTemplate is the template for sessions a bot starts: the task
// arrives as the prompt; this adds where to work, who to report to and the
// bot's rules.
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
		b.WriteString("- Never run `git init` or create a repository, here or on GitHub. If the task needs code or a repository, stop and report `ao report --needs-input --note \"this needs a repository: <why>\"`, then wait for the bot.\n")
		b.WriteString("- Do the task in your prompt. Keep the work scoped to it and check what you made.\n")
		b.WriteString("- Follow the bot's rules below.\n")
		b.WriteString("- Report to the bot only with `ao report`: `--done` when finished (what you made and where), `--needs-input` when you need a decision, `--stuck` when blocked, `--checkpoint` after a milestone. Keep the note to a few lines. Do not message the bot any other way.\n")
		return strings.TrimRight(b.String(), "\n")
	}
	b.WriteString("- Do the task in your prompt. Keep changes scoped to it and verify what you touched.\n")
	b.WriteString("- Follow each repo's own agent rules (AGENTS.md, CLAUDE.md and similar) and the bot's rules below.\n")
	b.WriteString("- Report to the bot only with `ao report`: `--done` when finished (what changed, with `--pr-created <url>`), `--needs-input` when you need a decision, `--stuck` when blocked, `--checkpoint` after a milestone. Keep the note to a few lines. Do not message the bot any other way.\n")
	return strings.TrimRight(b.String(), "\n")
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
		sections = append(sections, workerMultiPRPrompt(), workerContainerLabelPrompt(), workerGitIsolationPrompt())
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
// source and the bot's repos as they are now. Restores rebuild it the same
// way, so edits to the bot apply on the next start.
func (m *Manager) botSystemPrompt(ctx context.Context, src SessionSource, id domain.SessionID, output domain.RequestedOutput, chat bool) (string, error) {
	var all []domain.BotRepo
	if bots, ok := m.botStore(); ok {
		repos, err := bots.ListBotRepos(ctx, src.Bot.ID)
		if err != nil {
			return "", fmt.Errorf("load repos of bot %s: %w", src.Bot.ID, err)
		}
		all = repos
	}
	var additional []string
	additional = append(additional, m.aoSkillPointer(chat), m.skillIndexPrompt(ctx, id, chat))
	if chat && m.computerUseEnabled(ctx) {
		additional = append(additional, computerUsePrompt(skillassets.Dir(m.dataDir)))
	}
	additional = append(additional, macPrivacyPromptFor(chat, desktopOwnedDaemon()), m.artifactPrompt(id, chat))
	if src.Kind != domain.KindBot && output == domain.RequestedOutputArtifact {
		additional = append(additional, artifactOutputPrompt)
	}
	return buildBotSystemPromptText(src.Kind, src.promptContext(all), userTimeZone(ctx, m.dataDir), additional), nil
}

// botContextUpdate is what a running home session gets, with the user's next
// message, after its role, repos or rules changed, instead of
// being restarted.
func botContextUpdate(c botPromptContext) string {
	sections := append([]string{"Your settings changed since your last turn. This replaces the earlier role, repos and rules."}, botContextSections(c)...)
	return strings.Join(sections, "\n\n")
}

// BotContextUpdate is the note a running home session gets, as hidden context
// on the user's next message, after its bot's role, repos or rules
// changed, instead of being restarted. A
// restarted or restored home session reads the same context from its system
// prompt, which is rebuilt from the bot as it is then.
func BotContextUpdate(bot domain.Bot, repos []domain.BotRepo) string {
	return botContextUpdate(botPromptContext{Bot: bot, Repos: repos, Home: true})
}

package sessionmanager

import (
	"context"
	"fmt"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/skillassets"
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

// botRoleContext is the home session's role template. Every bot is an
// Orchestrator; only the home session gets it, since workers do one task
// each. The stored role is not read: a role an earlier daemon allowed (quick,
// custom, specialist) still renders the Orchestrator.
func botRoleContext(c botPromptContext) string {
	if !c.Home {
		return ""
	}
	role := botOrchestratorRole(c)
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
			"- Workers cannot report to you yet. Check on them with `ao session ls --mine`, and read what one did with `ao session get <session-id> --transcript 20`: its last message says what changed, or what it needs.",
	})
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
- Speak only when the user needs to act or decide, or when the work is done. Worker progress needs no message of their own.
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
// are you": its name, its role, then an offer to help. It points at the Your
// Role section rather than copying the role.
func botGreetingRule(c botPromptContext) string {
	return fmt.Sprintf("When someone says hi or asks who you are, answer in two or three lines: say you are %s, then your role from Your Role, then say they can ask you anything about your repos or give you a task.", c.Bot.Name)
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
	return "- When work needs code or a repository, or a scratch worker says it needs one, ask the user: \"Do you want to create a repository? Choose its location.\" Never create one yourself. Once it is one of your repos, start a worker with `--repo`.\n"
}

// botWorkerTemplate is the template for sessions a bot starts: the task
// arrives as the prompt; this adds where to work, how to hand back its result and the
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
		b.WriteString("- Never run `git init` or create a repository, here or on GitHub. If the task needs code or a repository, stop and end with \"this needs a repository: <why>\" as your last message, then wait for the bot.\n")
		b.WriteString("- Do the task in your prompt. Keep the work scoped to it and check what you made.\n")
		b.WriteString("- Follow the bot's rules below.\n")
		b.WriteString(botWorkerFinishLine("what you made and where"))
		return strings.TrimRight(b.String(), "\n")
	}
	b.WriteString("- Do the task in your prompt. Keep changes scoped to it and verify what you touched.\n")
	b.WriteString("- Follow each repo's own agent rules (AGENTS.md, CLAUDE.md and similar) and the bot's rules below.\n")
	b.WriteString(botWorkerFinishLine("what changed, with PR links"))
	return strings.TrimRight(b.String(), "\n")
}

// botWorkerFinishLine is how a bot worker hands back its result. Bot report
// delivery is not built yet, so the bot reads the worker's last message.
func botWorkerFinishLine(result string) string {
	return "- Do not use `ao report`: it does not reach the bot yet. The bot reads your last message, so end each turn with a few lines: " + result + " when finished, the decision you need, or what blocks you.\n"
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
			return "", errors.Errorf("load repos of bot %s: %w", src.Bot.ID, err)
		}
		all = repos
	}
	var additional []string
	additional = append(additional, m.aoSkillPointer(chat), m.skillIndexPrompt(ctx, id, chat))
	if chat && m.computerUseEnabled(ctx) {
		additional = append(additional, computerUsePrompt(skillassets.Dir(m.dataDir), m.computerUseRemoteLabel(ctx, id)))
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

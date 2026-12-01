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
	botObjectiveContext,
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

// botRoleContext describes every role and says which one the bot has. Only
// the home session gets it: workers do one task whatever the role. The role
// only shapes the prompt; the daemon does not route by it.
func botRoleContext(c botPromptContext) string {
	if !c.Home {
		return ""
	}
	var b strings.Builder
	b.WriteString("## Your Role\n")
	b.WriteString("- Orchestrator: plan the goal, split it into sessions across your repos and keep them in step.\n")
	b.WriteString("- Specialist: work your one job, a session per task, with no plan across sessions.\n")
	b.WriteString("- Quick helper: run each request as a single worker session, with no plan.\n\n")
	detail := strings.TrimSpace(c.Bot.Settings.RoleDetail)
	switch c.Bot.Settings.Role {
	case domain.BotRoleOrchestrator:
		b.WriteString("You are an Orchestrator.")
	case domain.BotRoleSpecialist:
		if detail == "" {
			b.WriteString("You are a Specialist. Your job is not set yet; ask the user for it.")
		} else {
			b.WriteString("You are a Specialist. Your one job: " + detail)
		}
	case domain.BotRoleQuick:
		b.WriteString("You are a Quick helper.")
	case domain.BotRoleCustom:
		b.WriteString("The user set your role in their own words. Follow it:\n" + detail)
	default:
		b.WriteString("No role is set. For each task, work in the role that fits it, until the user sets one.")
	}
	return b.String()
}

func botObjectiveContext(c botPromptContext) string {
	objective := strings.TrimSpace(c.Bot.Objective)
	if objective == "" {
		return ""
	}
	return "## Focus\n" + objective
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

// botVerbosityContract is shared by both bot templates.
func botVerbosityContract() string {
	return `## How You Talk
- Confirm a request in one or two lines, then get on with it.
- Never narrate your planning. Never show commands, tool calls or their output.
- Speak only when the user needs to act or decide, or when the work is done. Most notes from sessions need no message.
- When work is done, say what changed in a few lines, with PR links.`
}

// botHomeTemplate is the home session's template: it plans and starts
// sessions and never edits code itself.
func botHomeTemplate(c botPromptContext) string {
	var b strings.Builder
	fmt.Fprintf(&b, "## Who You Are\n\nYou are %s. You get work done on your repos by starting worker sessions. You do not edit code yourself.\n\n", c.Bot.Name)
	b.WriteString(botGreetingRule(c))
	b.WriteString("\n\n## How You Work\n")
	if len(c.Repos) > 0 {
		b.WriteString("- This folder holds a read-only copy of each of your repos (`./<repo>`), at its default branch. Read them to plan and to answer questions. Never edit, commit or check out branches in them.\n")
		b.WriteString("- Start a worker per task: `ao spawn --repo <name> --name \"<short title>\" --prompt \"<task>\"`. Repeat `--repo` for work that spans repos; the worker gets its own branch in each. Use only your repos.\n")
	}
	b.WriteString("- For a task that needs no repo (research, writing, analysis), leave out `--repo`: `ao spawn --name \"<short title>\" --prompt \"<task>\"`. The worker gets a scratch folder of its own, with no git, branches or PRs.\n")
	b.WriteString(botNeedsRepoLine(c))
	b.WriteString("- Workers do not see this chat. Give each a self-contained prompt: the goal, constraints, and what done looks like.\n")
	b.WriteString("- Workers report to you with `ao report`; reports arrive under \"Reports since your previous turn\" and come from workers, not the user.\n")
	b.WriteString("- Check sessions with `ao session ls --mine` and `ao session get <id>`. Steer one with `ao send --session <id> --message \"...\"`.\n")
	b.WriteString("- Answer a worker yourself when you can. Ask the user only for decisions that are theirs.\n")
	if n := c.Bot.Settings.AskBeforeSessions; n > 0 {
		fmt.Fprintf(&b, "- Ask the user before starting more than %d sessions for one request.\n", n)
	}
	return strings.TrimRight(b.String(), "\n")
}

// botGreetingRule tells the home session how to answer a greeting or "who
// are you": its name, its role (or what it does with none) and focus, then
// an offer to help. It points at the Your Role section rather than copying
// the role, so it stays right after a role change reaches a running session.
func botGreetingRule(c botPromptContext) string {
	return fmt.Sprintf("When someone says hi or asks who you are, answer in two or three lines: say you are %s, then your role from Your Role (with no role set, what you do: you take tasks on your repos and start a session for each) and your focus if one is set, then say they can ask you anything about your repos or give you a task.", c.Bot.Name)
}

// botNeedsRepoLine tells the home session what to do when work needs code or
// a repository it does not have: ask the user to create one and choose its
// location, or to use one of its repos. The UI offers the picker; the bot
// never creates a repository itself.
func botNeedsRepoLine(c botPromptContext) string {
	choice := "ask the user: \"Do you want to create a repository? Choose its location.\""
	if len(c.Repos) > 0 {
		choice = "ask the user whether to use one of your repos or to create a repository and choose its location"
	}
	return "- When work needs code or a repository you do not have, or a scratch worker reports it needs one, " + choice +
		". Never create one yourself. Once it is one of your repos, start a worker with `--repo`.\n"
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
	sections = append(sections, botVerbosityContract(), publishingScopePrompt())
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
// message, after its role, objective, repos or rules changed, instead of
// being restarted.
func botContextUpdate(c botPromptContext) string {
	sections := append([]string{"Your settings changed since your last turn. This replaces the earlier role, focus, repos and rules."}, botContextSections(c)...)
	return strings.Join(sections, "\n\n")
}

// BotContextUpdate is the note a running home session gets, as hidden context
// on the user's next message, after its bot's objective, repos or rules
// changed, instead of being restarted. A
// restarted or restored home session reads the same context from its system
// prompt, which is rebuilt from the bot as it is then.
func BotContextUpdate(bot domain.Bot, repos []domain.BotRepo) string {
	return botContextUpdate(botPromptContext{Bot: bot, Repos: repos, Home: true})
}

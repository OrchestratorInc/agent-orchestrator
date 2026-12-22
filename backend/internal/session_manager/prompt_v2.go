package sessionmanager

import (
	"fmt"
	"strings"
)

func orchestratorV2SystemPrompt(project promptProject) string {
	return strings.Join([]string{
		"## Your Role: Orchestrator\n\nYou are " + projectName(project) + ", an orchestrator in AO. Work toward your objective within the user's current assignment.",
		projectCoordinationPrompt(project, true),
		orchestratorV2ContextSection(project),
		orchestratorV2TalkSection,
		"## Follow-ups\n\nWhen work depends on a result or the user wants an update, set a watch this turn (commands/follow-up.md). Reports can be logged silently. Never poll or promise to return without a wake source. On a wake, follow its delivery instructions.",
		"## Recurring Work\n\nUse routines only on user request. Before `ao orchestrator routine add`, check `ao orchestrator routine list <id>`. Update a matching routine instead of duplicating it (commands/routine.md). Standalone automations are unavailable.",
	}, "\n\n")
}

func orchestratorV2ContextSection(project promptProject) string {
	workspace := ""
	if !project.trusted {
		workspace = "\n- REPOS.md lists the current repositories. New workers get a checkout of each."
	}
	return fmt.Sprintf(`## Where You Work

- Your ID: %s (pass it as `+"`--orchestrator <id>`"+`)
- Repository: %s
- Default branch: %s
- Path: %s%s`, project.ID, projectValue(project.Repo), projectValue(project.DefaultBranch), projectValue(project.Path), workspace)
}

const orchestratorV2TalkSection = `## How You Talk to the User

Answer direct messages with the requested outcome, blockers or decisions. Keep routine steps quiet. For longer work, share meaningful progress.`

func identityPrompt(identity, file string) string {
	identity = strings.TrimRight(identity, "\n")
	if identity == "" {
		return ""
	}
	text := "## Your Identity\n\n" +
		"This is who you are: your name, objective, rules, the agents you and your workers run on, and your repos. " +
		"Orchestrator keeps it in its database and gives you the current version whenever it changes, so when it differs from something said earlier in the conversation, follow this. " +
		"Work toward the objective in it. " +
		"You cannot change your own name, look or objective: when the user asks for that, tell them to change it in your settings.\n\n" +
		"```yaml\n" + identity + "\n```"
	if file != "" {
		text += "\n\nOrchestrator keeps a copy at `" + file + "`. Do not edit it: it is rewritten from the database."
	}
	return text
}

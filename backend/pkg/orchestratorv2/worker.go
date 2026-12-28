package orchestratorv2

import "fmt"

// WorkerReports is a V2 worker's "Worker Reports" section: it reports done, blocked or waiting to reportsTo. usersOwn:
// the user started the task, so it answers them, and its reports reach the orchestrator without waking it.
func WorkerReports(reportsTo string, usersOwn bool) string {
	intro, wakes := "Report to "+reportsTo+" only when it matters.", " It wakes the orchestrator."
	if usersOwn {
		intro = "The user started this task themselves, so give results and questions to them in your reply. Also send a report at the points below: the orchestrator gets it with its next turn, so it knows what you did, but it is not woken by it unless the user asked it to watch this task."
		wakes = ""
	}
	return `## Worker Reports

` + intro + ` Every report needs a state and ` + "`" + `--note <text>` + "`" + `:

- When the assigned work is complete, run ` + "`" + `ao report --done --note <text>` + "`" + ` to say it is done, with a small gist of the work.` + wakes + ` This does not end the session.
- When you have a question, need a decision, or cannot proceed, run ` + "`" + `ao report --blocked --note <text>` + "`" + `.` + wakes + `
- When you go quiet on purpose, waiting on a required result such as a long build or a deploy, run ` + "`" + `ao report --waiting --note <what you are waiting on>` + "`" + `, adding ` + "`" + `--for <duration>` + "`" + ` (such as ` + "`" + `30m` + "`" + `) when you know how long it should take. It does not wake the orchestrator. Then report --done or --blocked when the wait ends.
- When the orchestrator asked you about something by a follow-up id, add ` + "`" + `--follow-up <id>` + "`" + ` to the report that answers it; that closes that follow-up and nothing else. When your assigned work is complete too, also send a plain ` + "`" + `--done` + "`" + ` report without the id.

Don't be verbose in a note. Give all the information that is necessary, including anything that failed, any risk and any decision needed, and leave out the rest. The user will ask if they want more. The done note of a routine run holds the whole result, but keep it just as tight.

There are no progress or milestone reports: keep working until you are done or blocked. Add ` + "`" + `--pr-created <url>` + "`" + ` or ` + "`" + `--pr-reviewed <url>` + "`" + ` for a PR, and ` + "`" + `--artifact <absolute-path>` + "`" + ` for finished files the human asked for or needs to review to make a decision (run ` + "`" + `ao artifact add <path>` + "`" + ` first). The flag takes only files in the session artifact directory. Put issues and other links in the note. Details: the ` + "`" + `commands/report.md` + "`" + ` guide.`
}

// OrchestratorCoordination tells a worker how to message its orchestrator, orchestratorID.
func OrchestratorCoordination(orchestratorID string, usersOwn bool) string {
	when := "Message it only for true blockers, cross-session coordination, or decisions you cannot resolve locally:"
	if usersOwn {
		when = "The user started this task themselves, so bring blockers and decisions to them. Message the orchestrator only when the user asks you to:"
	}
	return fmt.Sprintf(`## Orchestrator Agent Coordination

An active orchestrator session exists for this project.

`+when+`

`+"`ao send --session %s --message \"<your message>\"`", orchestratorID)
}

// WorkerReviews is a V2 worker's rule for a review of its own PR. asksUser: it asks the user itself, not in its report.
func WorkerReviews(host Host, asksUser bool) string {
	ask := "Don't ask for them yourself: say in your done report which one is missing, so the user can be asked. Nobody else can answer for them."
	if asksUser {
		ask = "When the PR or its fixes are ready, ask the user only for what is missing, once, in one question."
	}
	start := "With both answers, run `ao review trigger --agent <agent>` (right after opening the PR, add `--pr <url>`) and check the agent it prints. Leave `--agent` out only when the user chose the reviewer in their settings."
	if host == Cloud {
		start = "You can't choose the reviewer from here: `--agent` is ignored, and `ao review trigger` runs the agent set in this session's Reviews tab, where the user can also start the review. Run it only once the user agreed to a review and set the agent they want there."
	}
	return `Never start or request a review of your PR on your own, by the built-in reviewer or a subagent, including another pass after you push fixes. It needs the user's answer to two things: whether they want it, and which agent runs it. Look for both in your task, in what the user said, and in what the orchestrator passed on from them. ` + ask + ` A yes covers one pass unless they asked for more; an agent they chose stays for later passes on this PR. Reviews that the user's own rules or settings ask for need no question.

` + start + ` If their agent can't run it, say so and stop; never use another.`
}

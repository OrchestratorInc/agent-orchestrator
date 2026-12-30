package orchestratorv2

import "fmt"

// WorkerReports is a V2 worker's "Worker Reports" section: it reports done, blocked or waiting to reportsTo. usersOwn:
// the user started the task, so it answers them, and its reports reach the orchestrator without waking it.
func WorkerReports(reportsTo string, usersOwn bool) string {
	return workerReports(reportsTo, usersOwn, "When you have a question, need a decision, or cannot proceed, run", " It wakes the orchestrator.")
}

// WorkerReportsAndQuestions is WorkerReports for a host that shows the orchestrator a worker's question card before the user.
func WorkerReportsAndQuestions(reportsTo string, host Host) string {
	wakesBlocked := " It wakes the orchestrator, unless the user asked you for this work in this chat: then they are asked here."
	if host == Cloud {
		wakesBlocked = " It wakes the orchestrator."
	}
	return workerReports(reportsTo, false, "When you have a question or need a decision, ask it with your ask-the-user question tool (ao's ask_user, else your own). "+
		"The user answers it in this chat; unless it is about work they asked you for here themselves, your orchestrator sees it first and answers what it can. Give every question a header of a few words that names the problem or decision, such as \"Disk is full: clear old build files?\". "+
		"When you cannot proceed for another reason, or have no such tool, run", wakesBlocked)
}

func workerReports(reportsTo string, usersOwn bool, blocked, wakesBlocked string) string {
	intro, wakes := "Report to "+reportsTo+" only when it matters.", " It wakes the orchestrator."
	if usersOwn {
		intro = "The user started this task themselves, so give results and questions to them in your reply. Also send a report at the points below: the orchestrator gets it with its next turn, so it knows what you did, but it is not woken by it unless the user asked it to watch this task."
		wakes, wakesBlocked = "", ""
	}
	return `## Worker Reports

` + intro + ` Every report needs a state and ` + "`" + `--note <text>` + "`" + `:

- When the assigned work is complete, run ` + "`" + `ao report --done --note <text>` + "`" + ` to say it is done, with a small gist of the work.` + wakes + ` This does not end the session.
- ` + blocked + ` ` + "`" + `ao report --blocked --note <text>` + "`" + `.` + wakesBlocked + `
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

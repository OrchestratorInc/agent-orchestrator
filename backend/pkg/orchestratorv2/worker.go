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

// reviewYes is what the user's yes to a review covers.
const reviewYes = "A yes covers one pass, on that PR, by that agent. Another PR or another agent needs a new yes, and so does another pass, unless they asked for more. " +
	"Reviews that the user's own rules or settings ask for need no question, but what they said about one PR comes first."

// askReview is how to ask the user about a review of a ready PR. AO Cloud can't tell who usually reviews their PRs, so
// there nobody asks unless the user wants one.
func askReview(host Host) string {
	if host == Cloud {
		return "Don't ask whether they want one. If they ask for a review without naming the agent, ask only for that, once."
	}
	return "When the PR or its fixes are ready and they haven't said, call `ask_user` once with `reviewPr` set to its URL: \"The date filter [PR](link) is ready. Want it reviewed, and by which agent?\" " +
		"Only users who usually review their PRs see that card. It lets them pick the agent and model, and starts that review itself, so don't start it again; if they only say yes, as on a phone, start it as below. " +
		"If you can't ask that way, or are told the user was not asked, start nothing and don't ask in another way. " +
		"If they asked for a review without naming the agent, add `reviewAsked`, which always shows the card; without the card, ask them for the agent in your reply."
}

// startReview is how to start a review the user agreed to with command, or, on a host that can't keep it to the PR and
// agent they named (PromptInput.ExactReviews), who starts it instead: the user, in the Reviews tab of whose session.
func startReview(host Host, exact bool, command, whose string) string {
	if !exact {
		return "This version of AO Cloud can't keep a review to one PR and one agent: `ao review trigger` and the `review_trigger` tool can review every open PR, on another agent. " +
			"So never use either for a review the user agreed to, or ask anyone else to. Tell them they can start it in " + whose + " Reviews tab, with the agent they want."
	}
	agents := "`ao agent ls` shows which agents are ready. "
	if host == Cloud {
		agents = "`ao agent ls` lists the agents, but not which have a working account. "
	}
	return "With both answers, run `" + command + " --pr <url> --agent <agent>`. Always give both, with the PR's full URL: without them it can review other PRs or use another agent. " +
		"Add `--model` and `--effort` only if the user named them, exactly as they did. The `review_trigger` tool needs the same, as `prUrl` and `agent`. " +
		agents + "If the user wants the agent from their settings, find out which it is and name it. " +
		"If the review is refused, tell them why and ask; never try again with less, or with another PR, agent, model or effort. If it reports another PR or agent than you gave, tell them at once."
}

// WorkerReviews is a V2 worker's rule for a review of its own PR. exact is PromptInput.ExactReviews; asksUser: it asks
// the user itself, not through its orchestrator.
func WorkerReviews(host Host, exact, asksUser bool) string {
	exact = exact || host == Local
	ask := "Don't ask for them yourself: if they want a review but the agent is missing, say so in your done report. Nobody else can answer for them."
	if asksUser {
		ask = askReview(host)
	}
	return "Never start or request a review of your PR on your own, by the built-in reviewer or a subagent, including another pass after you push fixes. " +
		"It needs the user's yes for that exact PR, and the agent they choose to run it. Look for both in your task, in what the user said, and in what the orchestrator passed on from them. " +
		ask + " " + reviewYes + "\n\n" + startReview(host, exact, "ao review trigger", "this session's")
}

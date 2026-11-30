package agenttools

import "github.com/aoagents/agent-orchestrator/backend/internal/domain"

// Instructions is returned by initialize to orient a client's model.
const Instructions = "Orchestrator runs coding agents in sessions, grouped by project. " +
	"Each project has an orchestrator session that plans work and starts workers. " +
	"Start with project_list. To get work done, either ask the project's orchestrator (orchestrator_ask) " +
	"or start your own worker (worker_spawn), then follow it with wait_for_event and session_get. " +
	"Use session_search to find past work, and automation_create to run a prompt on a schedule. " +
	"IDs are opaque: pass them back exactly as a tool returned them. " +
	"Every session comes with a link (ao-app://…) that opens it in the Orchestrator desktop app: " +
	"whenever you show sessions or workers to the user, write each one as a Markdown link, [name or id](link), so they can click through."

func (t *toolset) all() []Tool {
	read, full := domain.MCPScopeRead, domain.MCPScopeFull
	session := map[string]any{"session": str("Session id, as returned by another tool.")}
	automation := map[string]any{"automation": str("Automation id from automation_list.")}
	return []Tool{
		{
			Name: "status", Title: "Orchestrator status", Scope: read, RemoteSafe: true,
			Description: "Check that Orchestrator is running, and see this app's access (read or full).",
			InputSchema: schema(nil), Call: t.status,
		},
		{
			Name: "project_list", Title: "List projects", Scope: read, RemoteSafe: true,
			Description: "List Orchestrator projects with each one's orchestrator session id and number of live workers.",
			InputSchema: schema(nil), Call: t.projectList,
		},
		{
			Name: "project_get", Title: "Get a project", Scope: read, RemoteSafe: true,
			Description: "Show one project: its repository, default branch, role agents, orchestrator session and live workers.",
			InputSchema: schema(map[string]any{"project": str("Project id from project_list.")}, "project"),
			Call:        t.projectGet,
		},
		{
			Name: "session_list", Title: "List sessions", Scope: read, RemoteSafe: true,
			Description: "List agent sessions, newest activity first. By default only sessions that have not finished.",
			InputSchema: schema(map[string]any{
				"project":      str("Only this project's sessions."),
				"kind":         map[string]any{"type": "string", "enum": []string{"worker", "orchestrator"}, "description": "Only workers or only orchestrators."},
				"include_done": boolean("Include terminated sessions."),
				"limit":        integer("Most sessions to return (default 50).", 1, 100),
				"cursor":       str("nextCursor from an earlier call, for the next page."),
			}),
			Call: t.sessionList,
		},
		{
			Name: "session_get", Title: "Get a session", Scope: read, RemoteSafe: true,
			Description: "Show a session's status, activity, agent, branch and pull requests.",
			InputSchema: schema(session, "session"), Call: t.sessionGet,
		},
		{
			Name: "session_history", Title: "Read a session's conversation", Scope: read, RemoteSafe: true,
			Description: "Read a chat session's recent turns, newest first: each request and the agent's answer.",
			InputSchema: schema(map[string]any{
				"session": str("Session id."),
				"limit":   integer("Turns to return (default 10).", 1, 50),
				"offset":  integer("Turns to skip from the newest.", 0, 100000),
			}, "session"),
			Call: t.sessionHistory,
		},
		{
			Name: "review_list", Title: "List a session's reviews", Scope: read, RemoteSafe: true,
			Description: "List the code reviews of a session's pull requests and their verdicts.",
			InputSchema: schema(session, "session"), Call: t.reviewList,
		},
		{
			Name: "wait_for_event", Title: "Wait for changes", Scope: read, RemoteSafe: true,
			Description: "Wait until sessions, pull requests or reviews change, for up to timeout_s seconds. " +
				"Returns the changes and a cursor; pass the cursor as after on the next call so nothing is missed. " +
				"Without after, it waits for changes from now on.",
			InputSchema: schema(map[string]any{
				"after":     integer("Cursor from an earlier result.", 0, 1<<53),
				"sessions":  stringList("Only changes to these sessions."),
				"projects":  stringList("Only changes in these projects."),
				"types":     stringList("Only these change types, e.g. session_updated, pr_created, pr_updated, review_run_updated."),
				"timeout_s": integer("Seconds to wait (default 30).", 0, 50),
			}),
			Call: t.waitForEvent,
		},
		{
			Name: "session_search", Title: "Search sessions", Scope: read, RemoteSafe: true,
			Description: "Search every session's conversation, title and touched paths, best match first. " +
				"Without query, browse the most recent sessions by the filters. query accepts operators such as harness:, project:, before:, \"exact phrase\" and !exclude.",
			InputSchema: schema(map[string]any{
				"query":   str("Words to search for."),
				"project": str("Only this project's sessions."),
				"agent":   str("Only sessions run by this agent, e.g. claude-code."),
				"status":  map[string]any{"type": "string", "enum": []string{"live", "hibernated", "killed"}, "description": "Only sessions in this state."},
				"from":    str("Earliest match time, RFC 3339 date or date-time."),
				"to":      str("Latest match time, RFC 3339 date or date-time."),
				"group":   map[string]any{"type": "string", "enum": []string{"session", "message"}, "description": "One result per session (default) or one per matching message."},
				"limit":   integer("Results to return (default 20).", 1, 50),
				"offset":  integer("Results to skip.", 0, 100000),
			}),
			Call: t.sessionSearch,
		},
		{
			Name: "automation_list", Title: "List automations", Scope: read, RemoteSafe: true,
			Description: "List scheduled automations: each one's prompt, schedule, next run and latest run.",
			InputSchema: schema(map[string]any{
				"project": str("Only this project's automations."),
				"enabled": boolean("Only enabled (true) or only paused (false) automations."),
				"limit":   integer("Most automations to return (default 50).", 1, 100),
				"cursor":  str("nextCursor from an earlier call, for the next page."),
			}),
			Call: t.automationList,
		},
		{
			Name: "automation_get", Title: "Get an automation", Scope: read, RemoteSafe: true,
			Description: "Show one automation: its prompt, schedule, agent, next run and latest run.",
			InputSchema: schema(automation, "automation"), Call: t.automationGet,
		},
		{
			Name: "automation_runs", Title: "List an automation's runs", Scope: read, RemoteSafe: true,
			Description: "List an automation's runs, newest first, with each run's status and the session it started.",
			InputSchema: schema(map[string]any{
				"automation": str("Automation id."),
				"limit":      integer("Runs to return (default 20).", 1, 100),
				"cursor":     str("nextCursor from an earlier call, for the next page."),
			}, "automation"),
			Call: t.automationRuns,
		},
		{
			Name: "cue_list", Title: "List a project's cues", Scope: read, RemoteSafe: true,
			Description: "List a project's cues: saved quick actions that send a prompt to an agent or run a shell command.",
			InputSchema: schema(map[string]any{"project": str("Project id.")}, "project"),
			Call:        t.cueList,
		},
		{
			Name: "agent_list", Title: "List agents", Scope: read, RemoteSafe: true,
			Description: "List the coding agents Orchestrator can run (claude-code, codex, …) and whether each is installed and signed in.",
			InputSchema: schema(nil), Call: t.agentList,
		},
		{
			Name: "account_list", Title: "List agent accounts", Scope: read, RemoteSafe: true,
			Description: "List the Claude and Codex accounts agents run under, which one is the default, and whether each is logged in. Emails and keys are not included.",
			InputSchema: schema(nil), Call: t.accountList,
		},
		{
			Name: "orchestrator_ensure", Title: "Start a project's orchestrator", Scope: full, RemoteSafe: true,
			Description: "Return the project's orchestrator session, starting one if it has none.",
			InputSchema: schema(map[string]any{"project": str("Project id.")}, "project"),
			Call:        t.orchestratorEnsure,
		},
		{
			Name: "orchestrator_ask", Title: "Ask a project's orchestrator", Scope: full, RemoteSafe: true,
			Description: "Send a message to a project's orchestrator (starting it if needed) and wait up to wait_s seconds for its reply. " +
				"The orchestrator plans the work and starts workers itself. If it is still working, the result has a cursor for wait_for_event.",
			InputSchema: schema(map[string]any{
				"project": str("Project id."),
				"message": str("What to ask or tell the orchestrator."),
				"wait_s":  integer("Seconds to wait for the reply (default 45, 0 to not wait).", 0, 50),
			}, "project", "message"),
			Call: t.orchestratorAsk,
		},
		{
			Name: "worker_spawn", Title: "Start a worker", Scope: full, RemoteSafe: true,
			Description: "Start your own worker session in a project on a task, without involving the orchestrator. " +
				"Returns as soon as the session exists; follow it with wait_for_event or session_get.",
			InputSchema: schema(map[string]any{
				"project":  str("Project id."),
				"task":     str("What the worker should do."),
				"agent":    str("Agent to run, e.g. claude-code or codex. Default: the project's worker agent."),
				"model":    str("Model for the agent. Default: the agent's default."),
				"effort":   str("Reasoning effort, where the agent supports it."),
				"name":     str("Display name for the session."),
				"branch":   str("Branch to work on."),
				"base":     str("Base branch for a new branch."),
				"claim_pr": str("Pull request number or URL for the worker to take over."),
			}, "project", "task"),
			Call: t.workerSpawn,
		},
		{
			Name: "session_send", Title: "Message a session", Scope: full, RemoteSafe: true,
			Description: "Send a message to a running session's agent, as `ao send` does.",
			InputSchema: schema(map[string]any{
				"session": str("Session id."),
				"message": str("The message."),
			}, "session", "message"),
			Call: t.sessionSend,
		},
		{
			Name: "session_interrupt", Title: "Interrupt a session", Scope: full, RemoteSafe: true,
			Description: "Stop a chat session's current turn. The session stays open.",
			InputSchema: schema(session, "session"), Call: t.sessionAction("conversation/interrupt", "interrupted"),
		},
		{
			Name: "session_kill", Title: "End a session", Scope: full, RemoteSafe: true, Destructive: true,
			Description: "End a session and stop its agent, as `ao session kill` does.",
			InputSchema: schema(session, "session"), Call: t.sessionAction("kill", "terminated"),
		},
		{
			Name: "session_restore", Title: "Restore a session", Scope: full, RemoteSafe: true,
			Description: "Bring back a terminated or exited session.",
			InputSchema: schema(session, "session"), Call: t.sessionAction("restore", "restored"),
		},
		{
			Name: "session_rename", Title: "Rename a session", Scope: full, RemoteSafe: true,
			Description: "Change a session's display name.",
			InputSchema: schema(map[string]any{
				"session": str("Session id."),
				"name":    str("New name, up to 100 characters."),
			}, "session", "name"),
			Call: t.sessionRename,
		},
		{
			Name: "session_fork", Title: "Fork a session", Scope: full, RemoteSafe: true,
			Description: "Start a new session that continues from a copy of this session's conversation, as `ao session fork` does. The original is left untouched.",
			InputSchema: schema(session, "session"), Call: t.sessionFork,
		},
		{
			Name: "session_claim_pr", Title: "Attach a pull request", Scope: full, RemoteSafe: true,
			Description: "Attach a pull request to a session so it follows the PR's CI and reviews, switching the session to the PR's branch. " +
				"Refuses if another live session owns the PR unless allow_takeover is true.",
			InputSchema: schema(map[string]any{
				"session":        str("Session id."),
				"pr":             str("Pull request number or URL."),
				"allow_takeover": boolean("Take the PR from another session that owns it (default false)."),
			}, "session", "pr"),
			Call: t.sessionClaimPR,
		},
		{
			Name: "review_trigger", Title: "Start a code review", Scope: full, RemoteSafe: true,
			Description: "Start Orchestrator's code reviewer on a session's open pull requests, as `ao review trigger` does. " +
				"Its comments are delivered to the session. Fails if the current commit was already reviewed, unless rerun is true.",
			InputSchema: schema(map[string]any{
				"session": str("Worker session id."),
				"pr":      str("Review only this pull request URL. Default: every open PR on the session."),
				"agent":   str("Reviewer agent for this pass only, e.g. claude-code or codex."),
				"model":   str("Reviewer model for this pass only."),
				"effort":  str("Reviewer reasoning effort for this pass only."),
				"rerun":   boolean("Review a commit that already has a review again."),
			}, "session"),
			Call: t.reviewTrigger,
		},
		{
			Name: "review_cancel", Title: "Stop a code review", Scope: full, RemoteSafe: true,
			Description: "Stop the reviews running on a session's pull requests.",
			InputSchema: schema(session, "session"), Call: t.reviewCancel,
		},
		{
			Name: "automation_create", Title: "Create an automation", Scope: full, RemoteSafe: true,
			Description: "Schedule a prompt to run in a project on a recurring schedule: each run starts a new session. " +
				"Give exactly one of cron (e.g. \"0 9 * * 1-5\") or rrule (e.g. \"FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0\").",
			InputSchema: schema(map[string]any{
				"project":  str("Project id."),
				"name":     str("Display name for the automation."),
				"prompt":   str("What each run's agent should do."),
				"cron":     str("Five-field cron schedule."),
				"rrule":    str("iCalendar RRULE schedule, at most once a minute, without COUNT or UNTIL."),
				"timezone": str("IANA time zone the schedule runs in, e.g. Asia/Kolkata or UTC."),
				"kind":     map[string]any{"type": "string", "enum": []string{"worker", "orchestrator"}, "description": "Session each run starts (default worker)."},
				"agent":    str("Agent to run. Default: the project's agent for that kind."),
				"model":    str("Model for the agent."),
				"effort":   str("Reasoning effort, where the agent supports it."),
				"enabled":  boolean("Start enabled (default true)."),
			}, "project", "name", "prompt", "timezone"),
			Call: t.automationCreate,
		},
		{
			Name: "automation_update", Title: "Change an automation", Scope: full, RemoteSafe: true,
			Description: "Change an automation's prompt, schedule, agent or name, or pause it with enabled=false. Only the fields given change.",
			InputSchema: schema(map[string]any{
				"automation": str("Automation id."),
				"name":       str("New display name."),
				"prompt":     str("New prompt."),
				"cron":       str("New five-field cron schedule."),
				"rrule":      str("New iCalendar RRULE schedule."),
				"timezone":   str("New IANA time zone."),
				"kind":       map[string]any{"type": "string", "enum": []string{"worker", "orchestrator"}, "description": "Session each run starts."},
				"agent":      str("Agent to run."),
				"model":      str("Model for the agent."),
				"effort":     str("Reasoning effort."),
				"enabled":    boolean("Resume (true) or pause (false) the automation."),
			}, "automation"),
			Call: t.automationUpdate,
		},
		{
			Name: "automation_delete", Title: "Delete an automation", Scope: full, RemoteSafe: true, Destructive: true,
			Description: "Delete an automation and its schedule. Sessions its runs started are kept.",
			InputSchema: schema(automation, "automation"), Call: t.automationDelete,
		},
		{
			// A command cue is a shell command this machine runs when invoked.
			Name: "cue_create", Title: "Create a cue", Scope: full,
			Description: "Save a cue in a project: a quick action people run from the app. " +
				"An agent cue sends prompt to an agent; a command cue runs command in a shell terminal.",
			InputSchema: schema(map[string]any{
				"project": str("Project id."),
				"name":    str("Short name, unique within the project (up to 64 characters)."),
				"type":    map[string]any{"type": "string", "enum": []string{"agent", "command"}, "description": "agent sends a prompt; command runs a shell command."},
				"prompt":  str("The agent cue's instruction."),
				"command": str("The command cue's shell command."),
			}, "project", "name", "type"),
			Call: t.cueCreate,
		},
		{
			// Registers a folder on this machine.
			Name: "project_add", Title: "Add a project", Scope: full,
			Description: "Add a folder on this computer as an Orchestrator project, as `ao project add` does.",
			InputSchema: schema(map[string]any{
				"path": str("Absolute path of the folder or git repository."),
				"name": str("Display name. Default: the folder's name."),
				"id":   str("Project id. Default: derived from the name."),
			}, "path"),
			Call: t.projectAdd,
		},
	}
}

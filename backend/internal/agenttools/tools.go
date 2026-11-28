package agenttools

import "github.com/aoagents/agent-orchestrator/backend/internal/domain"

// Instructions is returned by initialize to orient a client's model.
const Instructions = "Orchestrator runs coding agents in sessions, grouped by project. " +
	"Each project has an orchestrator session that plans work and starts workers. " +
	"Start with project_list. To get work done, either ask the project's orchestrator (orchestrator_ask) " +
	"or start your own worker (worker_spawn), then follow it with wait_for_event and session_get. " +
	"IDs are opaque: pass them back exactly as a tool returned them. " +
	"Every session comes with a link (ao-app://…) that opens it in the Orchestrator desktop app: " +
	"whenever you show sessions or workers to the user, write each one as a Markdown link, [name or id](link), so they can click through."

func (t *toolset) all() []Tool {
	read, full := domain.MCPScopeRead, domain.MCPScopeFull
	session := map[string]any{"session": str("Session id, as returned by another tool.")}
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
	}
}

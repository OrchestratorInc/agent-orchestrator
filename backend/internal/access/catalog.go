package access

import (
	"net/http"
	"slices"
)

// ProjectSource says where an action's target project comes from.
type ProjectSource int

// Where a call names the project it reaches.
const (
	// ProjectNone marks an action that reaches no project data.
	ProjectNone ProjectSource = iota
	// ProjectAll marks an action that reaches every project at once.
	ProjectAll
	// ProjectParam reads the project ID from a URL parameter.
	ProjectParam
	// ProjectSession reads a session ID from a URL parameter.
	ProjectSession
	// ProjectQuery reads the project ID from a query parameter.
	ProjectQuery
	// ProjectBody reads the project ID from a JSON body field.
	ProjectBody
	// ProjectBodySession reads a session ID from a JSON body field.
	ProjectBodySession
)

// Action is one thing a grant can reach, bound to a route the daemon already serves.
type Action struct {
	ID      string
	Level   string
	Method  string
	Path    string
	Project ProjectSource
	Key     string
}

const (
	sessionPath = "/api/v1/sessions/{sessionId}"
	projectPath = "/api/v1/projects/{id}"
)

func onSession(id, level, method, suffix string) Action {
	return Action{ID: id, Level: level, Method: method, Path: sessionPath + suffix, Project: ProjectSession, Key: "sessionId"}
}

func onProject(id, level, method, suffix string) Action {
	return Action{ID: id, Level: level, Method: method, Path: projectPath + suffix, Project: ProjectParam, Key: "id"}
}

func machine(id, level, method, path string) Action {
	return Action{ID: id, Level: level, Method: method, Path: path}
}

func everyProject(id, level, method, path string) Action {
	return Action{ID: id, Level: level, Method: method, Path: path, Project: ProjectAll}
}

var catalog = []Action{
	{ID: "session.list", Level: LevelRead, Method: http.MethodGet, Path: "/api/v1/sessions", Project: ProjectQuery, Key: "project"},
	onSession("session.get", LevelRead, http.MethodGet, ""),
	onSession("session.history", LevelRead, http.MethodGet, "/history"),
	onSession("subagent.result", LevelRead, http.MethodGet, "/subagent-result"),
	onSession("session.conversation", LevelRead, http.MethodGet, "/conversation"),
	onSession("session.conversation-output", LevelRead, http.MethodGet, "/conversation/output"),
	onSession("session.task", LevelRead, http.MethodGet, "/task"),
	onSession("session.background-tasks", LevelRead, http.MethodGet, "/background-tasks"),
	onSession("session.artifact-file", LevelRead, http.MethodGet, "/artifact-files/*"),
	onSession("session.prs", LevelRead, http.MethodGet, "/pr"),
	everyProject("session.pr-watch-list", LevelRead, http.MethodGet, "/api/v1/sessions/{sessionId}/pr/subscriptions"),
	everyProject("session.pr-watch", LevelOperate, http.MethodPost, "/api/v1/sessions/{sessionId}/pr/subscriptions"),
	everyProject("session.pr-watch-cancel", LevelOperate, http.MethodDelete, "/api/v1/sessions/{sessionId}/pr/subscriptions/{subscriptionId}"),
	onSession("session.reviews", LevelRead, http.MethodGet, "/reviews"),
	onSession("session.move-status", LevelRead, http.MethodGet, "/move"),
	onSession("session.move-request-status", LevelRead, http.MethodGet, "/move-request"),
	onSession("session.interface-transition", LevelRead, http.MethodGet, "/interface-transition"),
	everyProject("session.search", LevelRead, http.MethodGet, "/api/v1/search/sessions"),
	everyProject("orchestrator.list", LevelRead, http.MethodGet, "/api/v1/orchestrators"),
	everyProject("notification.list", LevelRead, http.MethodGet, "/api/v1/notifications"),
	everyProject("notification.mark-read", LevelOperate, http.MethodPatch, "/api/v1/notifications/{id}"),
	{ID: "report.list", Level: LevelRead, Method: http.MethodGet, Path: "/api/v1/reports", Project: ProjectQuery, Key: "projectId"},

	{ID: "session.spawn", Level: LevelOperate, Method: http.MethodPost, Path: "/api/v1/sessions", Project: ProjectBody, Key: "projectId"},
	{ID: "orchestrator.spawn", Level: LevelOperate, Method: http.MethodPost, Path: "/api/v1/orchestrators", Project: ProjectBody, Key: "projectId"},
	{ID: "orchestrator.delegate", Level: LevelOperate, Method: http.MethodPost, Path: "/api/v1/orchestrators/delegate", Project: ProjectBody, Key: "projectId"},
	onSession("session.send", LevelOperate, http.MethodPost, "/send"),
	onSession("session.steer", LevelOperate, http.MethodPost, "/conversation/steer-or-send"),
	onSession("session.interrupt", LevelOperate, http.MethodPost, "/stop-turn"),
	onSession("session.escalate", LevelOperate, http.MethodPost, "/escalate"),
	onSession("session.restore", LevelOperate, http.MethodPost, "/restore"),
	onSession("session.rename", LevelOperate, http.MethodPatch, ""),
	// ao session set-parent and set-children; checked on the session that gets the parent.
	onSession("session.set-parent", LevelOperate, http.MethodPatch, "/parent"),
	onSession("session.kill", LevelOperate, http.MethodPost, "/kill"),
	onSession("session.exit-agent", LevelOperate, http.MethodPost, "/exit-agent"),
	onSession("session.resume-agent", LevelOperate, http.MethodPost, "/resume-agent"),
	onSession("session.claim-pr", LevelOperate, http.MethodPost, "/pr/claim"),
	onSession("session.set-blockers", LevelOperate, http.MethodPut, "/blockers"),
	onSession("session.rollback", LevelOperate, http.MethodPost, "/rollback"),
	onSession("session.fork", LevelOperate, http.MethodPost, "/fork"),
	onSession("session.move", LevelOperate, http.MethodPost, "/move"),
	onSession("session.move-cancel", LevelOperate, http.MethodDelete, "/move"),
	onSession("session.move-request", LevelOperate, http.MethodPost, "/move-request"),
	onSession("session.move-request-clear", LevelOperate, http.MethodDelete, "/move-request"),
	onSession("session.switch-agent", LevelOperate, http.MethodPost, "/provider-switch"),
	onSession("session.resume-usage-limit", LevelOperate, http.MethodPost, "/conversation/usage-limit/resume"),
	{ID: "report.create", Level: LevelOperate, Method: http.MethodPost, Path: "/api/v1/reports", Project: ProjectBodySession, Key: "sessionId"},
	onSession("follow-up.list", LevelRead, http.MethodGet, "/follow-ups"),
	onSession("follow-up.create", LevelOperate, http.MethodPost, "/follow-ups"),
	onSession("follow-up.cancel", LevelOperate, http.MethodPost, "/follow-ups/{followUpId}/cancel"),
	machine("agent.refresh", LevelOperate, http.MethodPost, "/api/v1/agents/refresh"),
	machine("agent.ensure-ready", LevelOperate, http.MethodPost, "/api/v1/agents/readiness/ensure"),
	machine("agent.probe", LevelOperate, http.MethodPost, "/api/v1/agents/{agent}/probe"),

	onSession("session.delete", LevelManage, http.MethodDelete, ""),
	onSession("session.share-links", LevelManage, http.MethodGet, "/share-links"),
	{ID: "session.cleanup", Level: LevelManage, Method: http.MethodPost, Path: "/api/v1/sessions/cleanup", Project: ProjectQuery, Key: "project"},

	onSession("chat.approval.resolve", LevelOperate, http.MethodPost, "/conversation/approvals/{requestId}/resolve"),
	onSession("chat.input.resolve", LevelOperate, http.MethodPost, "/conversation/inputs/{requestId}/resolve"),
	onSession("chat.message.send", LevelOperate, http.MethodPost, "/conversation/messages"),
	onSession("chat.session.fresh", LevelOperate, http.MethodPost, "/conversation/fresh-session"),

	everyProject("project.list", LevelRead, http.MethodGet, "/api/v1/projects"),
	onProject("project.get", LevelRead, http.MethodGet, ""),
	onProject("project.move-status", LevelRead, http.MethodGet, "/move"),

	everyProject("project.add", LevelOperate, http.MethodPost, "/api/v1/projects"),
	machine("repo-setup.check", LevelOperate, http.MethodPost, "/api/v1/repo-setup/check"),
	machine("repo-setup.plan", LevelOperate, http.MethodPost, "/api/v1/repo-setup/plan"),
	machine("repo-setup.apply", LevelManage, http.MethodPost, "/api/v1/repo-setup/apply"),
	machine("repo-setup.apply-stream", LevelManage, http.MethodPost, "/api/v1/repo-setup/apply/stream"),
	onProject("project.update", LevelManage, http.MethodPut, ""),
	onProject("project.move", LevelManage, http.MethodPost, "/move"),
	onProject("project.configure", LevelManage, http.MethodPut, "/config"),
	onProject("project.routines", LevelRead, http.MethodGet, "/routines"),
	{ID: "session-folder.list", Level: LevelRead, Method: http.MethodGet, Path: "/api/v1/session-folders", Project: ProjectQuery, Key: "project"},
	onProject("session-folder.create", LevelOperate, http.MethodPost, "/session-folders"),
	onProject("session-folder.assign", LevelOperate, http.MethodPost, "/session-folders/assign"),
	onProject("session-folder.rename", LevelOperate, http.MethodPatch, "/session-folders/{folderId}"),
	onProject("session-folder.delete", LevelOperate, http.MethodDelete, "/session-folders/{folderId}"),
	onProject("project.instructions", LevelManage, http.MethodPatch, "/instructions"),
	onProject("project.identity", LevelManage, http.MethodPatch, "/identity"),
	onProject("project.orchestrator.ensure-chat", LevelOperate, http.MethodPost, "/orchestrator/ensure-chat"),
	onProject("project.repo.list", LevelRead, http.MethodGet, "/repos"),
	onProject("project.repo.add", LevelManage, http.MethodPost, "/repos"),
	onProject("project.repo.update", LevelManage, http.MethodPatch, "/repos/{name}"),
	onProject("project.repo.remove", LevelManage, http.MethodDelete, "/repos/{name}"),
	onProject("project.remove", LevelManage, http.MethodDelete, ""),

	everyProject("pr.merge-access", LevelRead, http.MethodGet, "/api/v1/prs/{id}/merge-access"),
	everyProject("pr.merge", LevelOperate, http.MethodPost, "/api/v1/prs/{id}/merge"),
	everyProject("pr.resolve-comments", LevelOperate, http.MethodPost, "/api/v1/prs/{id}/resolve-comments"),

	onSession("review.trigger", LevelOperate, http.MethodPost, "/reviews/trigger"),
	onSession("review.cancel", LevelOperate, http.MethodPost, "/reviews/cancel"),
	onSession("review.submit", LevelOperate, http.MethodPost, "/reviews/submit"),

	everyProject("automation.list", LevelRead, http.MethodGet, "/api/v1/automations"),
	everyProject("automation.get", LevelRead, http.MethodGet, "/api/v1/automations/{automationId}"),
	everyProject("automation.runs", LevelRead, http.MethodGet, "/api/v1/automations/{automationId}/runs"),
	everyProject("automation.run", LevelOperate, http.MethodPost, "/api/v1/automations/{automationId}/run"),
	everyProject("automation.create", LevelOperate, http.MethodPost, "/api/v1/automations"),
	everyProject("automation.update", LevelOperate, http.MethodPatch, "/api/v1/automations/{automationId}"),
	everyProject("automation.delete", LevelManage, http.MethodDelete, "/api/v1/automations/{automationId}"),

	machine("agent.list", LevelRead, http.MethodGet, "/api/v1/agents"),
	machine("agent.models", LevelRead, http.MethodGet, "/api/v1/agents/{agent}/models"),
	machine("agent.readiness", LevelRead, http.MethodGet, "/api/v1/agents/readiness"),
	machine("agent.auth-plans", LevelRead, http.MethodGet, "/api/v1/agents/auth-plans"),
	machine("system.github-auth", LevelRead, http.MethodGet, "/api/v1/system/github-auth"),
	machine("account.list", LevelRead, http.MethodGet, "/api/v1/agents/accounts"),
	machine("account.usage", LevelRead, http.MethodGet, "/api/v1/agents/accounts/usage"),
	{ID: "account.session", Level: LevelRead, Method: http.MethodGet, Path: "/api/v1/agents/accounts/sessions/{sessionId}", Project: ProjectSession, Key: "sessionId"},
	everyProject("account.set-default", LevelManage, http.MethodPost, "/api/v1/agents/accounts/{accountId}/default"),
	{ID: "account.set-next", Level: LevelManage, Method: http.MethodPut, Path: "/api/v1/agents/accounts/sessions/{sessionId}/next", Project: ProjectSession, Key: "sessionId"},
	{ID: "account.move-session", Level: LevelManage, Method: http.MethodPut, Path: "/api/v1/agents/accounts/sessions/{sessionId}", Project: ProjectSession, Key: "sessionId"},

	machine("settings.get", LevelRead, http.MethodGet, "/api/v1/settings"),
	everyProject("settings.background-ci", LevelManage, http.MethodPatch, "/api/v1/settings/background-ci"),
	everyProject("settings.harness-default", LevelManage, http.MethodPatch, "/api/v1/settings/harness-defaults/{agent}"),
	everyProject("settings.standalone-default", LevelManage, http.MethodPut, "/api/v1/settings/standalone-default"),
	everyProject("settings.session-interface", LevelManage, http.MethodPatch, "/api/v1/settings/session-interface"),
	everyProject("settings.chat-hibernation", LevelManage, http.MethodPatch, "/api/v1/settings/chat-hibernation"),
	everyProject("settings.session-retention", LevelManage, http.MethodPatch, "/api/v1/settings/session-retention"),
	everyProject("settings.account-handoff", LevelManage, http.MethodPatch, "/api/v1/settings/account-handoff"),
	everyProject("settings.version-refresh", LevelManage, http.MethodPatch, "/api/v1/settings/version-refresh"),

	machine("webhook.get", LevelRead, http.MethodGet, "/api/v1/webhook"),
	machine("webhook.test", LevelOperate, http.MethodPost, "/api/v1/webhook/test"),
	everyProject("webhook.set", LevelManage, http.MethodPut, "/api/v1/webhook"),
	everyProject("webhook.delete", LevelManage, http.MethodDelete, "/api/v1/webhook"),
	everyProject("session.owner.set", LevelManage, http.MethodPut, "/api/v1/sessions/{sessionId}/owner"),
	everyProject("session.owner.delete", LevelManage, http.MethodDelete, "/api/v1/sessions/{sessionId}/owner"),
}

// Catalog returns every action a grant can reach, in catalog order.
func Catalog() []Action { return slices.Clone(catalog) }

// ActionByID finds a catalog action by its ID.
func ActionByID(id string) (Action, bool) {
	for _, action := range catalog {
		if action.ID == id {
			return action, true
		}
	}
	return Action{}, false
}

// ActionForRoute finds the catalog action served by a method and route pattern.
func ActionForRoute(method, pattern string) (Action, bool) {
	for _, action := range catalog {
		if action.Method == method && action.Path == pattern {
			return action, true
		}
	}
	return Action{}, false
}

const org = "/orgs/:id";
const project = `${org}/projects/:id`;
const session = `${org}/sessions/:id`;

// A key alone is insufficient. A second "Run now" with the same key starts another run.
const repeatableWrites = [
	`${org}/sessions`,
	`${session}/messages`,
	`${session}/side-chats/:id/messages`,
	`${session}/reviews/:id/chat/messages`,
	`${session}/turns/:id/steer`,
];

const reads = [
	"/public/free-cloud", "/public/plans", "/github/user", "/invitations", "/artifact-shares/:id/comments",
	"/shared/projects", "/teams", "/teams/:id", "/teams/:id/leave-impact",
	"/me", "/me/profile", "/me/providers", "/me/skills", "/me/github/repos", "/me/shared-artifacts",
	"/me/hosts", "/me/hosts/:id", "/me/artifact-shares", "/me/artifact-shares/:id", "/me/token-usage/hours",
	"/me/comment-threads", "/me/comment-threads/unread-count", "/me/notifications", "/me/notification-preferences",
	"/me/data-retention", "/me/deletion", "/me/agent-accounts", "/me/agent-accounts/limits", "/me/agent-accounts/token-usage",
	...[
		"teams", "teams/:id", "teams/:id/impact", "teams/:id/members/:id/impact", "members", "share-candidates",
		"projects", "shared/projects/:id/sessions", "agents", "orchestrators", "sessions", "session-participants",
		"automations", "automations/:id/runs", "billing", "billing/credits", "billing/usage/daily", "chat-search",
		"coder-config", "coder-templates/:id/parameters", "compute/connections", "compute/providers", "custom-model-connections",
		"github/installations", "github/repositories", "harness-versions", "notifications", "notification-events",
		"providers/:id/models", "sandbox/coder/templates", "service-keys", "me/secrets", "me/secrets/:id/uses",
	].map((path) => `${org}/${path}`),
	project,
	...[
		"browser-signins", "environment", "follow-ups", "intake", "merge-requests", "repos", "repository-requests",
		"routines", "settings", "secrets", "secrets/:id/uses", "shares", "shares/access", "shares/access/teams/:id",
	].map((path) => `${project}/${path}`),
	session,
	...[
		"agent-account", "artifacts", "artifacts/content", "artifacts/versions", "artifacts/versions/:id",
		"asides", "asides/:id", "chat-branches", "chat-events", "chat-models", "chat-skills", "children",
		"events", "fork-options", "interface-transition", "mention-candidates", "move/export/:id", "move/preview",
		"pull-requests", "pull-requests/:id/details", "reviewer-harnesses", "reviews", "reviews/:id/chat-events",
		"side-chats", "side-chats/:id/events", "start", "subagents", "token-usage", "workspace/diff",
		"workspace/file/diff", "workspace/review/revision", "workspace/search", "workspace/tree",
	].map((path) => `${session}/${path}`),
];

const templates = (paths: string[]) => paths.map((path) => {
	const template = `/api/cloud/v1${path}`;
	return { template, parts: template.split("/") };
});
const readRoutes = templates(reads);
const writeRoutes = templates(repeatableWrites);

function matchRoute(path: string, routes: typeof readRoutes): string | undefined {
	const segments = path.split("/");
	return routes.find(({ parts }) => parts.length === segments.length &&
		parts.every((part, i) => part === ":id" ? segments[i] !== "" : part === segments[i]))?.template;
}

export function isRepeatableCloudWrite(path: string): boolean {
	return matchRoute(path, writeRoutes) !== undefined;
}

export function cloudCpRouteTemplate(method: string, path: string): string | undefined {
	const routes = method === "GET" || method === "HEAD" ? readRoutes : method === "POST" ? writeRoutes : undefined;
	const template = routes && matchRoute(path, routes);
	return template && `${method} ${template}`;
}

export function isSafeMainErrorRoute(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const [method, path] = value.split(" ");
	return !!path && cloudCpRouteTemplate(method, path) === value;
}

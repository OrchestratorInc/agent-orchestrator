import type { ComputerRequest, ComputerSignInLink } from "../../../shared/cloud/computer-requests";
import { AoError } from "../../../shared/telemetry/ao-error";
import type { InputResponse } from "../chat/types";
import { noteRequestAnswered } from "../answeredRequests";
import { isTimeoutError, request } from "../request";
import { CLOUD_API_PREFIX, cloudAddressIsSafe, cloudWebSocketBase } from "./config";
import { CloudAuthError, CloudError, isPlanRefusal } from "./errors";
import { FREE_HOUR_USED_CODE, FREE_HOUR_USED_MESSAGE } from "./plan";
import type {
	CloudArtifact,
	CloudArtifactAccess,
	CloudArtifactShareAccess,
	CloudArtifactShareCompletedPart,
	CloudRenderAccess,
	CloudArtifactShareList,
	CloudArtifactSharePresignedPart,
	CloudArtifactSharePublishResult,
	CloudArtifactShareUpload,
	CloudSessionPageFilesResult,
	CloudSessionShareFile,
	CloudArtifactShare,
	CloudArtifactVersionSummary,
	CloudAttachment,
	CloudBillingSummary,
	CloudChatBranches,
	CloudChatEventsPage,
	CloudClientEvent,
	CloudInterfaceTransition,
	CloudInterfaceTransitionStatus,
	CloudChatModels,
	CloudGitHubInstallation,
	CloudGitHubRepository,
	CloudMe,
	CloudNotificationPage,
	CloudOrganization,
	CloudPage,
	CloudProject,
	CloudProjectConfig,
	CloudProjectRepository,
	CloudProjectRoutine,
	CloudProviderConnection,
	CloudMentionOrchestrator,
	CloudSendMessageInput,
	CloudSession,
	CloudSessionPin,
	CloudSessionPreferences,
	CloudSessionPullRequests,
	CloudSessionReviewState,
	CloudTerminalKind,
	CloudTerminalTicket,
	CloudWorkspaceFile,
	CloudWorkspaceReview,
	CloudWorkspaceRevision,
	CloudWorkspaceScope,
	CloudWorkspaceSearch,
	CloudWorkspaceTree,
	CreateCloudSessionInput,
	CreateCloudStandaloneAgentInput,
	CloudComposerAnswer,
	CloudMergeRequest,
	CloudSessionChatSettings,
	CloudSharedProject,
	CloudSharedSessionParticipants,
	CloudCreateShareGrantsRequest,
	CloudTeamDetail,
	CloudCreateShareLinkRequest,
	CloudShareAccess,
	CloudShareCandidate,
	CloudShareEntry,
	CloudShareLink,
	CloudShareModeCap,
	CloudShareRole,
} from "./types";

/** A list value repeats its key once per item (`sessionId=a&sessionId=b`). */
type Query = Record<string, string | number | boolean | readonly string[] | undefined>;

type SendOptions = {
	priority?: "prefetch";
	ifNoneMatch?: string;
	query?: Query;
	body?: unknown;
	idempotencyKey?: string;
	/** The sender's zone, which an orchestrator's new routines run in. */
	timeZone?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	/**
	 * A 403 here is this route's own answer (an action only owners and admins
	 * may take), not a sign the organization is stale: the owner isn't told.
	 */
	resourceForbidden?: boolean;
};

function deviceTimeZone(): string | undefined {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
	} catch {
		return undefined;
	}
}

export type CloudClientOptions = {
	baseUrl: string;
	appVersion?: string;
	/** The Orchestrator account access token. Fetched fresh for every request; null means signed out. */
	getToken: () => Promise<string | null>;
	fetch?: typeof fetch;
	/**
	 * expo/fetch on the phone: its response body streams (React Native's global
	 * fetch does not expose one under Hermes) and it sends raw bytes. The
	 * session event stream and attachment uploads use it.
	 */
	nativeFetch?: typeof fetch;
	/** A fresh Idempotency-Key. Injected so tests need no native crypto. */
	newKey: () => string;
	/** A 403 usually means the selected organization is stale; the owner re-resolves it. */
	onForbidden?: (url: string) => void;
	/**
	 * The organization's plan refused the request (402 PLAN_REQUIRED, a full
	 * slot, a usage limit). Wherever it came from, the owner explains it once.
	 */
	onPlanRefused?: (error: CloudError, url: string) => void;
};

/**
 * The organization a request's address names (…/orgs/{id}/…), if any: a
 * refusal from a session shared from another organization says nothing about
 * the one the phone works in.
 */
export function requestOrgId(url: string): string | undefined {
	const match = /\/api\/cloud\/v1\/orgs\/([^/?#]+)/.exec(url);
	if (!match) return undefined;
	try {
		return decodeURIComponent(match[1]!);
	} catch {
		return match[1];
	}
}

export type ListOptions = { cursor?: string; limit?: number; signal?: AbortSignal };

const DEFAULT_TIMEOUT_MS = 20_000;
/** The header an upload names its body's SHA-256 in (the control plane's artifact header). */
const ARTIFACT_SHA256_HEADER = "X-AO-Artifact-SHA256";
// The ticket route waits up to 8s for the agent terminal; the model list asks the live worker.
const WORKER_TIMEOUT_MS = 45_000;
/** Finalizing a link, or copying a Cloud session's file into one: Cloud may be moving a large file. */
const SHARE_PUBLISH_TIMEOUT_MS = 15 * 60_000;
// Until the event stream's headers arrive; the stream itself runs under its signal.
const STREAM_OPEN_TIMEOUT_MS = 30_000;
/**
 * How long an attachment may take to go up: by its size, at a weak phone
 * link's pace (about 400 kbit/s up) plus a minute to answer, never under two
 * minutes, and at most the daemon's own upload limit. A fixed limit failed a
 * large file on a slow link as "couldn't reach Orchestrator Cloud".
 */
export function uploadTimeoutMs(bytes: number): number {
	return Math.min(11 * 60_000, Math.max(2 * 60_000, 60_000 + Math.ceil(bytes / 50_000) * 1_000));
}

function seg(value: string): string {
	return encodeURIComponent(value);
}

function buildUrl(baseUrl: string, path: string, query?: Query): string {
	let url = `${baseUrl}${CLOUD_API_PREFIX}${path}`;
	const params = Object.entries(query ?? {}).flatMap(([key, value]): Array<[string, string | number | boolean]> =>
		value === undefined || value === "" ? []
			: Array.isArray(value) ? value.map((item): [string, string] => [key, item])
				: [[key, value as string | number | boolean]]);
	if (params.length) url += `?${params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join("&")}`;
	return url;
}

/** A Retry-After header (seconds, or an HTTP date) as milliseconds from `now`. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
	const header = value?.trim();
	if (!header) return undefined;
	if (/^\d+$/.test(header)) return Number(header) * 1_000;
	const at = Date.parse(header);
	return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * A refusal whose body never finished: its status and retry-after came with
 * the headers, so it is still that refusal (a 401 still the sign-in ending),
 * only without the body's message and code.
 */
function refusalWithoutBody(response: Response): CloudError {
	const message = `Orchestrator Cloud request failed (${response.status}).`;
	if (response.status === 401) return new CloudAuthError(message, { status: 401 });
	return new CloudError(message, { status: response.status, retryAfterMs: retryAfterMs(response.headers.get("retry-after")) });
}

async function errorFromResponse(response: Response): Promise<CloudError> {
	let message = `Orchestrator Cloud request failed (${response.status}).`;
	let code: string | undefined;
	let requestId: string | undefined;
	let details: Record<string, unknown> | undefined;
	let resetsAt: string | undefined;
	try {
		const body = JSON.parse(await response.text()) as Record<string, unknown> | null;
		if (typeof body?.message === "string" && body.message) message = body.message;
		else if (typeof body?.error === "string" && body.error) message = body.error;
		if (typeof body?.code === "string" && body.code) code = body.code;
		if (typeof body?.requestId === "string" && body.requestId) requestId = body.requestId;
		if (body?.details && typeof body.details === "object") details = body.details as Record<string, unknown>;
		// A plan refusal carries its limit's reset time beside the envelope.
		if (typeof body?.resetsAt === "string" && body.resetsAt) resetsAt = body.resetsAt;
	} catch {
		// Not JSON: keep the status message.
	}
	// Cloud's words for a used free hour ask to start a trial, which the phone
	// may not do (see plan.ts): it says the same thing without the ask.
	if (code === FREE_HOUR_USED_CODE) message = FREE_HOUR_USED_MESSAGE;
	if (response.status === 401) return new CloudAuthError(message, { status: 401, code, requestId });
	return new CloudError(message, { status: response.status, code, requestId, details, resetsAt, retryAfterMs: retryAfterMs(response.headers.get("retry-after")) });
}

/**
 * A small typed client for the control plane's user routes.
 *
 * Mirrors the desktop renderer's client (frontend/src/renderer/lib/cloud-cp/
 * client.ts) for the routes the phone uses. Request bodies carry only
 * documented fields: the control plane decodes them strictly and refuses any
 * unknown field.
 */
export function createCloudClient(options: CloudClientOptions) {
	const clientHeaders: Record<string, string> = options.appVersion && options.appVersion.length <= 64 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(options.appVersion)
		? { "X-AO-Client": `mobile/${options.appVersion}` } : {};
	const baseUrl = options.baseUrl.replace(/\/+$/, "");
	// Unset, lib/request.ts sends with the global fetch.
	const doFetch: typeof fetch | undefined = options.fetch;
	const sessionTags = new WeakMap<CloudPage<CloudSession>, { url: string; etag: string }>();

	// Checked once: the address is fixed for the client's life.
	const addressSafe = cloudAddressIsSafe(baseUrl);

	async function bearer(): Promise<string> {
		if (!addressSafe) throw new CloudError("Orchestrator Cloud's address must use https.", { status: 0, code: "insecure_address" });
		let token: string | null;
		try {
			token = await options.getToken();
		} catch (cause) {
			// A refused refresh signs the account out; anything else is the network.
			const message = cause instanceof Error ? cause.message : "";
			if (message.startsWith("Session expired")) throw new CloudAuthError(message, { status: 401, code: "session_expired" });
			throw new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0, cause });
		}
		if (!token) throw new CloudAuthError("Sign in to Orchestrator Cloud first.", { status: 401, code: "no_token" });
		return token;
	}

	async function openStream(path: string, query: Query, signal: AbortSignal): Promise<Response> {
		const token = await bearer();
		const nativeFetch = options.nativeFetch ?? doFetch;
		let answered = false;
		let answer: Response | undefined;
		const url = buildUrl(baseUrl, path, query);
		try {
			// Bounded until the stream opens, a refusal's body included; an
			// accepted stream's body then runs until `signal` aborts.
			return await request(url, {
				method: "GET",
				headers: { ...clientHeaders, Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
				signal,
				timeoutMs: STREAM_OPEN_TIMEOUT_MS,
				stream: true,
				fetch: nativeFetch,
			}, async (response) => {
				answered = true;
				answer = response;
				if (!response.ok) throw await refusal(response, url);
				return response;
			});
		} catch (cause) {
			if (signal.aborted) throw Object.assign(new Error("Request cancelled"), { name: "AbortError" });
			if (answered && !isTimeoutError(cause)) throw cause;
			// A refusal's headers settle what it was, whatever became of its body.
			if (answer && !answer.ok) throw refusalWithoutBody(answer);
			throw new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0, cause });
		}
	}

	// Bounded by lib/request.ts, reading the answer included when `read` reads it.
	async function send<T = Response>(method: string, path: string, init: SendOptions = {}, read?: (response: Response) => Promise<T>): Promise<T> {
		const token = await bearer();
		const headers: Record<string, string> = { ...clientHeaders, Authorization: `Bearer ${token}`, Accept: "application/json" };
		if (init.body !== undefined) headers["Content-Type"] = "application/json";
		if (init.idempotencyKey !== undefined) headers["Idempotency-Key"] = init.idempotencyKey;
		if (init.ifNoneMatch) headers["If-None-Match"] = init.ifNoneMatch;
		if (init.timeZone) headers["X-AO-Timezone"] = init.timeZone;
		const startedAt = Date.now();
		let answered = false;
		let answer: Response | undefined;
		const url = buildUrl(baseUrl, path, init.query);
		try {
			return await request(url, {
				method,
				lanePriority: init.priority,
				headers,
				body: init.body === undefined ? undefined : JSON.stringify(init.body),
				signal: init.signal,
				timeoutMs: init.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				fetch: doFetch,
			}, async (response) => {
				answered = true;
				answer = response;
				noteRequestAnswered(startedAt);
				if (!response.ok && !(init.ifNoneMatch && response.status === 304)) throw await refusal(response, url, init.resourceForbidden);
				return read ? read(response) : response as unknown as T;
			});
		} catch (cause) {
			if (init.signal?.aborted) throw Object.assign(new Error("Request cancelled"), { name: "AbortError" });
			// A refusal, or an answer that didn't parse, is the control plane's word.
			if (answered && !isTimeoutError(cause)) throw cause;
			// A refusal's headers settle what it was, whatever became of its body.
			if (answer && !answer.ok) throw refusalWithoutBody(answer);
			throw new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0, cause });
		}
	}

	/** A refused request's error, once the owner has heard of the refusals it acts on. */
	async function refusal(response: Response, url: string, resourceForbidden = false): Promise<CloudError> {
		if (response.status === 403 && !resourceForbidden) options.onForbidden?.(url);
		const error = await errorFromResponse(response);
		if (isPlanRefusal(error)) options.onPlanRefused?.(error, url);
		return error;
	}

	function json<T>(method: string, path: string, init?: SendOptions): Promise<T> {
		return send(method, path, init, async (response) => {
			const text = await response.text();
			return (text ? JSON.parse(text) : {}) as T;
		});
	}

	const org = (orgId: string) => `/orgs/${seg(orgId)}`;
	const session = (orgId: string, sessionId: string) => `${org(orgId)}/sessions/${seg(sessionId)}`;

	return {
		baseUrl,

		// ---- Account
		getMe: (signal?: AbortSignal) => json<CloudMe>("GET", "/me", { signal }),
		createOrganization: (displayName: string) =>
			json<{ organization: CloudOrganization }>("POST", "/orgs", { body: { displayName } }),
		/** Exact tasks Cloud sessions ask to run on the person's own machines. */
		listComputerRequests: (signal?: AbortSignal) =>
			json<{ requests: ComputerRequest[] }>("GET", "/me/computer-requests", { signal }),
		getComputerRequest: (id: string, signal?: AbortSignal) =>
			json<ComputerRequest>("GET", `/me/computer-requests/${seg(id)}`, { signal, timeoutMs: WORKER_TIMEOUT_MS }),
		answerComputerRequest: (id: string, digest: string, allow: boolean) =>
			json<{ told: boolean }>("POST", `/me/computer-requests/${seg(id)}`, { body: { allow, digest }, timeoutMs: WORKER_TIMEOUT_MS, resourceForbidden: true }),
		computerSignInLink: (id: string) =>
			json<ComputerSignInLink>("POST", `/me/computer-requests/${seg(id)}/sign-in`, { body: {}, timeoutMs: WORKER_TIMEOUT_MS, resourceForbidden: true }),

		// ---- Projects
		/**
		 * `standaloneAgents` reads the projects without the caller's standalone
		 * agents ("exclude") or those agents alone ("only"); omitted lists both. A
		 * control plane without agents ignores it and lists every project.
		 */
		listProjects: (orgId: string, list: ListOptions & { standaloneAgents?: "exclude" | "only" } = {}) =>
			json<CloudPage<CloudProject>>("GET", `${org(orgId)}/projects`, { query: { cursor: list.cursor, limit: list.limit ?? 100, standaloneAgents: list.standaloneAgents }, signal: list.signal }),
		getProject: (orgId: string, projectId: string) =>
			json<{ project: CloudProject }>("GET", `${org(orgId)}/projects/${seg(projectId)}`),
		createStandaloneProject: (orgId: string, input: { displayName: string; config?: CloudProjectConfig }, idempotencyKey = options.newKey()) =>
			json<{ project: CloudProject }>("POST", `${org(orgId)}/projects/standalone`, { body: input, idempotencyKey }),
		createGitHubProject: (orgId: string, input: { githubRepositoryId: string; displayName?: string; config?: CloudProjectConfig }, idempotencyKey = options.newKey()) =>
			json<{ project: CloudProject }>("POST", `${org(orgId)}/github/projects`, { body: input, idempotencyKey }),
		/** Offering orchestrators. A project with no repository yet, the caller's own, named and in its look. */
		createOrchestrator: (orgId: string, input: { name: string; color: string; objective?: string; objectiveTemplate?: string }, idempotencyKey = options.newKey()) =>
			json<{ project: CloudProject }>("POST", `${org(orgId)}/orchestrators`, { body: input, idempotencyKey }),
		setOrchestratorIdentity: (orgId: string, projectId: string, input: { name?: string; color?: string; objective?: string; objectiveRules?: string }) =>
			json<{ project: CloudProject }>("PATCH", `${org(orgId)}/projects/${seg(projectId)}/identity`, { body: input }),
		/** Which orchestrator the project runs, for everyone in it. Its creator's to choose, or an organization owner's or admin's. */
		setOrchestratorMode: (orgId: string, projectId: string, mode: "v1" | "v2") =>
			json<{ project: CloudProject }>("PATCH", `${org(orgId)}/projects/${seg(projectId)}/orchestrator-mode`, { body: { mode }, resourceForbidden: true }),
		/** Starts the orchestrator in Chat, or switches it there; asked again until it is ready. */
		ensureChatOrchestrator: (orgId: string, projectId: string, input: { harness?: string } = {}) =>
			json<unknown>("POST", `${org(orgId)}/projects/${seg(projectId)}/orchestrator/ensure-chat`, { body: input }),
		listProjectRepositories: (orgId: string, projectId: string) =>
			json<{ repositories: CloudProjectRepository[] }>("GET", `${org(orgId)}/projects/${seg(projectId)}/repos`),
		addProjectRepository: (orgId: string, projectId: string, githubRepositoryId: string) =>
			json<unknown>("POST", `${org(orgId)}/projects/${seg(projectId)}/repos`, { body: { githubRepositoryId } }),
		removeProjectRepository: (orgId: string, projectId: string, name: string) =>
			json<unknown>("DELETE", `${org(orgId)}/projects/${seg(projectId)}/repos/${seg(name)}`),
		listProjectRoutines: (orgId: string, projectId: string) =>
			json<{ routines: CloudProjectRoutine[] }>("GET", `${org(orgId)}/projects/${seg(projectId)}/routines`),
		pauseProjectRoutine: (orgId: string, projectId: string, routineId: string, paused: boolean) =>
			json<unknown>("POST", `${org(orgId)}/projects/${seg(projectId)}/routines/${seg(routineId)}/pause`, { body: { paused } }),
		deleteProject: (orgId: string, projectId: string) =>
			json<{ project: { id: string; deleted: boolean } }>("DELETE", `${org(orgId)}/projects/${seg(projectId)}`),

		// ---- Billing
		/** The organization's plan, its limits and usage. Any member may read it. */
		getBilling: (orgId: string, signal?: AbortSignal) =>
			json<CloudBillingSummary>("GET", `${org(orgId)}/billing`, { signal }),
		/**
		 * Turns running on credits past the plan's usage limits on or off. Owners
		 * and admins only (403 ORG_ADMIN_REQUIRED otherwise); 404 CREDITS_DISABLED
		 * where the control plane doesn't meter credits.
		 */
		setCreditOverflow: (orgId: string, enabled: boolean) =>
			json<{ enabled: boolean }>("PUT", `${org(orgId)}/billing/credits/overflow`, { body: { enabled }, resourceForbidden: true }),

		// ---- GitHub App
		listGitHubInstallations: (orgId: string) =>
			json<{ installations: CloudGitHubInstallation[] }>("GET", `${org(orgId)}/github/installations`),
		startGitHubInstallation: (orgId: string) =>
			json<{ installationUrl: string; expiresAt: string }>("POST", `${org(orgId)}/github/installations/start`),
		syncGitHubInstallation: (orgId: string, installationId: string) =>
			json<{ installation: CloudGitHubInstallation }>("POST", `${org(orgId)}/github/installations/${seg(installationId)}/sync`),
		listGitHubRepositories: (orgId: string, list: ListOptions = {}) =>
			json<CloudPage<CloudGitHubRepository>>("GET", `${org(orgId)}/github/repositories`, { query: { cursor: list.cursor, limit: list.limit ?? 100 }, signal: list.signal }),

		// ---- Sessions
		listSessions: (orgId: string, list: ListOptions & { projectId?: string; previous?: CloudPage<CloudSession> } = {}) => {
			const path = `${org(orgId)}/sessions`;
			const query = { projectId: list.projectId, cursor: list.cursor, limit: list.limit ?? 100 };
			const url = buildUrl(baseUrl, path, query);
			const previous = list.previous;
			const tag = previous && sessionTags.get(previous);
			const ifNoneMatch = tag?.url === url ? tag.etag : undefined;
			return send("GET", path, { query, signal: list.signal, ifNoneMatch }, async (response) => {
				if (response.status === 304 && previous) return previous;
				const page = await response.json() as CloudPage<CloudSession>;
				const etag = response.headers.get("etag");
				if (etag) sessionTags.set(page, { url, etag });
				return page;
			});
		},
		getSession: (orgId: string, sessionId: string, signal?: AbortSignal) =>
			json<{ session: CloudSession }>("GET", session(orgId, sessionId), { signal }),

		// ---- Shared with the caller
		/** Every project or session people in other organizations shared with the caller, by link, directly, or through a team. */
		listSharedProjects: (signal?: AbortSignal) =>
			json<{ shared: CloudSharedProject[] }>("GET", "/shared/projects", { signal }),
		/** The sessions of a project shared with the caller that their grants reach. */
		listSharedProjectSessions: (orgId: string, projectId: string, signal?: AbortSignal) =>
			json<{ sessions: CloudSession[] }>("GET", `${org(orgId)}/shared/projects/${seg(projectId)}/sessions`, { signal }),
		/**
		 * The people in each of these shared sessions, each with the role the
		 * control plane enforces for them; a session nobody shared is left out.
		 * At most MAX_PARTICIPANT_SESSIONS ids per call.
		 */
		listSessionParticipants: (orgId: string, sessionIds: readonly string[], signal?: AbortSignal) =>
			json<{ sessions: CloudSharedSessionParticipants[] }>("GET", `${org(orgId)}/session-participants`, { query: { sessionId: sessionIds }, signal }),
		/** Redeems a share link by its short code, or by the organization and token of a link from before codes. */
		redeemShareLink: (target: { code: string } | { orgId: string; token: string }) =>
			json<{ shared: CloudSharedProject }>("POST", "/share-links/redeem", { body: target }),

		// ---- Sharing a session of one's own (the desktop's Share session)
		/** Everyone with access to a session (sessionId) or a whole project: its owner and each grant. */
		getShareAccess: (orgId: string, projectId: string, sessionId: string | undefined, signal?: AbortSignal) =>
			json<CloudShareAccess>("GET", `${org(orgId)}/projects/${seg(projectId)}/shares/access`, { query: { sessionId: sessionId || undefined }, signal }),
		/** The workspace's teams and the people it knows that match what was typed. */
		listShareCandidates: (orgId: string, query: string, signal?: AbortSignal) =>
			json<{ candidates: CloudShareCandidate[] }>("GET", `${org(orgId)}/share-candidates`, { query: { q: query }, signal }),
		/** Shares a session or a whole project directly with teams and people by email. */
		createShareGrants: (orgId: string, projectId: string, body: CloudCreateShareGrantsRequest) =>
			json<{ entries: CloudShareEntry[] }>("POST", `${org(orgId)}/projects/${seg(projectId)}/shares/direct`, { body }),
		/** Makes a team the caller owns, with people by email; those Cloud doesn't know join when they sign in. */
		createTeam: (orgId: string, body: { name: string; members: Array<{ email: string }> }) =>
			json<CloudTeamDetail>("POST", `${org(orgId)}/teams`, { body }),
		updateShareEntry: (orgId: string, projectId: string, grantId: string, body: { role: CloudShareRole; modeCap?: CloudShareModeCap }) =>
			json<{ entry: CloudShareEntry }>("PATCH", `${org(orgId)}/projects/${seg(projectId)}/shares/access/${seg(grantId)}`, { body }),
		/** Stops a grant of any kind: a link redemption, a person, an email or a team. */
		revokeShareGrant: (orgId: string, projectId: string, grantId: string) =>
			send("POST", `${org(orgId)}/projects/${seg(projectId)}/shares/grants/${seg(grantId)}/revoke`).then(() => undefined),
		/** Makes a link; its URL is in this answer only (the control plane keeps a hash of its code). */
		createShareLink: (orgId: string, projectId: string, body: CloudCreateShareLinkRequest) =>
			json<{ link: CloudShareLink }>("POST", `${org(orgId)}/projects/${seg(projectId)}/shares`, { body }),
		listShareLinks: (orgId: string, projectId: string, signal?: AbortSignal) =>
			json<{ links: CloudShareLink[] }>("GET", `${org(orgId)}/projects/${seg(projectId)}/shares`, { signal }),
		/**
		 * Turns a link off. With removeJoined, the people who joined by it lose
		 * that access too, and the answer says how many grants that changed. A
		 * plain revoke, or an older control plane, answers 204: removedGrants is absent.
		 */
		revokeShareLink: (orgId: string, projectId: string, linkId: string, removeJoined = false) =>
			json<{ removedGrants?: unknown } | null>("POST", `${org(orgId)}/projects/${seg(projectId)}/shares/${seg(linkId)}/revoke`, removeJoined ? { body: { removeJoined: true } } : {})
				.then((body): { removedGrants?: number } => (typeof body?.removedGrants === "number" ? { removedGrants: body.removedGrants } : {})),

		// ---- A shared session's composer lease (only its holder may send or steer)
		acquireComposer: (orgId: string, sessionId: string) =>
			json<CloudComposerAnswer>("POST", `${session(orgId, sessionId)}/composer/acquire`),
		/** Keeps the lease; `typing` says whether there was a keystroke since the last renewal. */
		renewComposer: (orgId: string, sessionId: string, epoch: number, typing: boolean) =>
			json<CloudComposerAnswer>("POST", `${session(orgId, sessionId)}/composer/renew`, { body: { epoch, typing } }),
		releaseComposer: (orgId: string, sessionId: string, epoch: number) =>
			json<CloudComposerAnswer>("POST", `${session(orgId, sessionId)}/composer/release`, { body: { epoch } }),
		/** Gets in line for the lease. */
		requestComposerTurn: (orgId: string, sessionId: string) =>
			json<CloudComposerAnswer>("POST", `${session(orgId, sessionId)}/composer/queue`),
		leaveComposerQueue: (orgId: string, sessionId: string) =>
			json<CloudComposerAnswer>("DELETE", `${session(orgId, sessionId)}/composer/queue`),
		takeOverComposer: (orgId: string, sessionId: string) =>
			json<CloudComposerAnswer>("POST", `${session(orgId, sessionId)}/composer/takeover`),
		/** Shares the holder's draft and caret live; counts as a keystroke. */
		publishComposerDraft: (orgId: string, sessionId: string, epoch: number, text: string, cursor: number) =>
			json<CloudComposerAnswer>("POST", `${session(orgId, sessionId)}/composer/draft`, { body: { epoch, text, cursor } }),
		/** The owner's model and settings, which everyone's turns in the session run with. */
		setSessionChatSettings: (orgId: string, sessionId: string, settings: CloudSessionChatSettings) =>
			json<{ chatSettings: CloudSessionChatSettings }>("PUT", `${session(orgId, sessionId)}/chat-settings`, { body: settings }),

		// ---- Merge requests: a guest asks a shared project's owner to merge
		requestPullRequestMerge: (orgId: string, sessionId: string, number: number, prUrl: string) =>
			json<{ mergeRequest: CloudMergeRequest }>("POST", `${session(orgId, sessionId)}/pull-requests/${seg(String(number))}/merge-requests`, { body: { prUrl } }),
		/** All of a project's merge requests for its owner; a guest's own for a guest. */
		listProjectMergeRequests: (orgId: string, projectId: string, signal?: AbortSignal) =>
			json<{ mergeRequests: CloudMergeRequest[] }>("GET", `${org(orgId)}/projects/${seg(projectId)}/merge-requests`, { signal }),

		createSession: (orgId: string, input: CreateCloudSessionInput, idempotencyKey = options.newKey()) =>
			json<{ session: CloudSession }>("POST", `${org(orgId)}/sessions`, { body: input, idempotencyKey }),
		/** One worker with no repository and no orchestrator; its own project comes back with it. */
		createStandaloneAgent: (orgId: string, input: CreateCloudStandaloneAgentInput, idempotencyKey = options.newKey()) =>
			json<{ project: CloudProject; session: CloudSession }>("POST", `${org(orgId)}/standalone-agents`, { body: input, idempotencyKey }),
		/** Archive: stops the sandbox, keeps the history. */
		/**
		 * Opens the session's event stream (server-sent events): what it already
		 * holds after `after`, then each client event as it is committed. The body
		 * streams until `signal` aborts or the control plane ends it.
		 */
		/** With `live`, the stream also carries session.live frames and lists the reader as present. */
		openEventStream: (orgId: string, sessionId: string, input: { after: number; signal: AbortSignal; live?: boolean }): Promise<Response> =>
			openStream(`${session(orgId, sessionId)}/events`, { after: Math.max(0, input.after), ...(input.live ? { live: "1" } : {}) }, input.signal),
		/**
		 * The organization's notification stream, for its computer_requests.changed
		 * events alone: those cover every organization, and starting after the last
		 * possible sequence leaves the notifications out.
		 */
		openComputerRequestStream: (orgId: string, signal: AbortSignal): Promise<Response> =>
			openStream(`${org(orgId)}/notification-events`, { after: Number.MAX_SAFE_INTEGER, computerRequests: "1" }, signal),
		/**
		 * Uploads a file for a message to carry: its bytes, its plain file name,
		 * and their SHA-256, which the control plane checks before keeping it.
		 */
		uploadAttachment: async (orgId: string, sessionId: string, input: { name: string; bytes: Uint8Array; sha256: string; contentType: string; signal?: AbortSignal }): Promise<CloudAttachment> => {
			const token = await bearer();
			const nativeFetch = options.nativeFetch ?? doFetch;
			let answered = false;
			let answer: Response | undefined;
			const url = buildUrl(baseUrl, `${session(orgId, sessionId)}/attachments`, { name: input.name });
			try {
				// The answer, refusal or attachment, is read inside the upload's deadline.
				return await request(url, {
					method: "POST",
					headers: { ...clientHeaders, Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": input.contentType || "application/octet-stream", [ARTIFACT_SHA256_HEADER]: input.sha256 },
					body: input.bytes as unknown as BodyInit,
					signal: input.signal,
					timeoutMs: uploadTimeoutMs(input.bytes.byteLength),
					fetch: nativeFetch,
				}, async (response) => {
					answered = true;
					answer = response;
					if (!response.ok) throw await refusal(response, url);
					const { attachment } = JSON.parse(await response.text()) as { attachment: CloudAttachment };
					return attachment;
				});
			} catch (cause) {
				if (input.signal?.aborted) throw Object.assign(new Error("Request cancelled"), { name: "AbortError" });
				if (answered && !isTimeoutError(cause)) throw cause;
				// A refusal's headers settle what it was, whatever became of its body.
				if (answer && !answer.ok) throw refusalWithoutBody(answer);
				throw new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0, cause });
			}
		},
		/** Where an attachment's bytes download from, with the header that reads them. */
		attachmentRequest: async (orgId: string, sessionId: string, attachmentId: string): Promise<{ url: string; headers: Record<string, string> }> => ({
			url: buildUrl(baseUrl, `${session(orgId, sessionId)}/attachments/${seg(attachmentId)}`),
			headers: { ...clientHeaders, Authorization: `Bearer ${await bearer()}` },
		}),
		/** Retitles the session for every viewer; a viewer's own request is refused. */
		renameSession: (orgId: string, sessionId: string, displayName: string) =>
			json<{ session: CloudSession }>("PATCH", session(orgId, sessionId), { body: { displayName } }),
		/** Pins the session for the signed-in person only. */
		pinSession: (orgId: string, sessionId: string) =>
			json<CloudSessionPin>("POST", `${session(orgId, sessionId)}/pin`),
		unpinSession: (orgId: string, sessionId: string) =>
			json<CloudSessionPin>("DELETE", `${session(orgId, sessionId)}/pin`),
		/** How far the signed-in person read its chat, for all their devices. */
		markSessionRead: (orgId: string, sessionId: string, upTo: string) =>
			json<{ sessionId: string; readAt: string }>("POST", `${session(orgId, sessionId)}/read`, { body: { upTo } }),
		deleteSession: (orgId: string, sessionId: string) =>
			json<{ session: { id: string; desiredState?: string } }>("DELETE", session(orgId, sessionId)),
		restoreSession: (orgId: string, sessionId: string) =>
			json<{ session: { id: string } }>("POST", `${session(orgId, sessionId)}/restore`),
		/** Wake a paused sandbox. */
		resumeSession: (orgId: string, sessionId: string) =>
			json<{ session: { id: string; desiredState?: string; observedState?: string } }>("POST", `${session(orgId, sessionId)}/resume`),
		/**
		 * Start the agent again inside its live sandbox, after it exited or
		 * crashed: the desktop's Resume agent. `requested` is false when the
		 * worker found it already running.
		 */
		restartSessionAgent: (orgId: string, sessionId: string) =>
			json<{ requested: boolean }>("POST", `${session(orgId, sessionId)}/agent/restart`, { timeoutMs: WORKER_TIMEOUT_MS }),
		/** Heartbeat while a session is on screen, so reading keeps it from idle-pausing. */
		touchPresence: (orgId: string, sessionId: string) => send("POST", `${session(orgId, sessionId)}/presence`).then(() => undefined),
		retryStartup: (orgId: string, sessionId: string) =>
			json<{ session: CloudSession }>("POST", `${session(orgId, sessionId)}/startup-retry`),
		/**
		 * Ask the session's connected worker to prepare its workspace again: the
		 * Retry for a checkout, Setup or agent start that failed after it checked
		 * in. Refused with WORKER_UNAVAILABLE or WORKER_STARTING until a worker is up.
		 */
		requestWorkspaceCheckout: (orgId: string, sessionId: string) =>
			json<{ requested: boolean }>("POST", `${session(orgId, sessionId)}/workspace/checkout`, { timeoutMs: WORKER_TIMEOUT_MS }),

		// ---- Switching between Chat and Terminal UI
		getInterfaceTransition: (orgId: string, sessionId: string) =>
			json<CloudInterfaceTransitionStatus>("GET", `${session(orgId, sessionId)}/interface-transition`),
		/**
		 * `model` and `reasoningEffort` start a Chat session's Terminal UI on what its chat had chosen (Chat to terminal only),
		 * or the agent `targetHarness` names: that switches the session's agent, in `targetMode` (which may be its current one).
		 */
		startInterfaceTransition: (orgId: string, sessionId: string, input: { targetMode: "chat" | "tui"; policy: "drain" | "interrupt"; model?: string; reasoningEffort?: string; targetHarness?: string }, idempotencyKey = options.newKey()) =>
			json<{ transition: CloudInterfaceTransition }>("POST", `${session(orgId, sessionId)}/interface-transition`, { body: input, idempotencyKey }),
		cancelInterfaceTransition: (orgId: string, sessionId: string) =>
			json<{ ok: boolean }>("DELETE", `${session(orgId, sessionId)}/interface-transition`),
		acknowledgeInterfaceTransitionNotice: (orgId: string, sessionId: string, transitionId: string) =>
			json<{ ok: boolean }>("PUT", `${session(orgId, sessionId)}/interface-transition/${seg(transitionId)}/notice-acknowledgement`),

		// ---- Chat
		/**
		 * A page of the chat's events: forward from `after`, or, with `before`,
		 * the newest below it (see chatHistory.ts); `since` narrows a `before`
		 * read to events created at or after a time.
		 */
		listChatEvents: (orgId: string, sessionId: string, query: { after?: number; before?: number; since?: string; limit?: number; types?: string; signal?: AbortSignal; priority?: "prefetch" }) =>
			json<CloudChatEventsPage>("GET", `${session(orgId, sessionId)}/chat-events`, { query: { after: query.after, before: query.before, since: query.since, limit: query.limit ?? 500, types: query.types }, signal: query.signal, priority: query.priority }),
		sendMessage: (orgId: string, sessionId: string, input: CloudSendMessageInput, idempotencyKey = options.newKey(), quotesOthers = false) =>
			json<{ event: unknown }>("POST", `${session(orgId, sessionId)}/messages`, { query: { quotesOthers: quotesOthers || undefined }, body: input, idempotencyKey, timeZone: deviceTimeZone() }),
		/** Whom a message here can mention; the phone offers only the orchestrators. Read once per chat, so it asks for the most Cloud lists. */
		listMentionCandidates: (orgId: string, sessionId: string, signal?: AbortSignal) =>
			json<{ orchestrators?: CloudMentionOrchestrator[] }>("GET", `${session(orgId, sessionId)}/mention-candidates`, { query: { limit: 50 }, signal }),
		/** Sends a failed turn's message again (offering turn-retry). */
		retryTurn: (orgId: string, sessionId: string, turnId: string, composerEpoch?: number, idempotencyKey = options.newKey()) =>
			json<{ event: unknown }>("POST", `${session(orgId, sessionId)}/turns/${seg(turnId)}/retry`, { body: composerEpoch !== undefined ? { composerEpoch } : {}, idempotencyKey }),
		/** Which turns the shown conversation leaves out; read again after each chat.branch_activated. */
		getChatBranches: (orgId: string, sessionId: string, signal?: AbortSignal) =>
			json<CloudChatBranches>("GET", `${session(orgId, sessionId)}/chat-branches`, { signal }),
		/** Stop or turn back on the run, at its reset, of a turn its agent's own usage limit holds. */
		setAgentUsageLimitAutoResume: (orgId: string, sessionId: string, turnId: string, enabled: boolean) =>
			json<{ sessionId: string }>("PUT", `${session(orgId, sessionId)}/agent-usage-limit/auto-resume`, { body: { turnId, enabled } }),
		/** Run a turn its agent's own usage limit holds again now, ahead of the queue. */
		resumeAgentUsageLimit: (orgId: string, sessionId: string, turnId: string) =>
			json<{ sessionId: string }>("POST", `${session(orgId, sessionId)}/agent-usage-limit/resume`, { body: { turnId } }),
		cancelTurn: (orgId: string, sessionId: string, turnId: string) =>
			json<{ ok: boolean }>("POST", `${session(orgId, sessionId)}/turns/${seg(turnId)}/cancel`, { idempotencyKey: options.newKey() }),
		steerTurn: (orgId: string, sessionId: string, turnId: string, text: string, idempotencyKey = options.newKey(), composerEpoch?: number) =>
			json<{ event: unknown }>("POST", `${session(orgId, sessionId)}/turns/${seg(turnId)}/steer`, { body: { text, ...(composerEpoch !== undefined ? { composerEpoch } : {}) }, idempotencyKey }),
		/** Offering queued-steer. The answer is the steer request; chat.turn_steered or chat.turn_steer_failed follows. */
		steerQueuedMessage: (orgId: string, sessionId: string, turnId: string, composerEpoch?: number, idempotencyKey = options.newKey()) =>
			json<{ event: CloudClientEvent }>("POST", `${session(orgId, sessionId)}/turns/${seg(turnId)}/steer-queued`, { body: composerEpoch !== undefined ? { composerEpoch } : {}, idempotencyKey }),
		/** Offering queued-delete. `pending`: the agent is taking it as a steer, and its answer decides. */
		deleteQueuedMessage: (orgId: string, sessionId: string, turnId: string) =>
			json<{ ok: boolean; pending?: boolean }>("POST", `${session(orgId, sessionId)}/turns/${seg(turnId)}/delete`),
		decideApproval: (orgId: string, sessionId: string, requestId: string, decisionId: string) =>
			json<{ ok: boolean }>("POST", `${session(orgId, sessionId)}/approvals/${seg(requestId)}/decide`, { body: { decisionId } }),
		/** Answers a question the agent asked in its turn; chat.input_resolved follows. */
		resolveChatInput: (orgId: string, sessionId: string, requestId: string, answer: InputResponse) =>
			json<{ ok: boolean }>("POST", `${session(orgId, sessionId)}/inputs/${seg(requestId)}/resolve`, { body: answer }),
		listChatModels: (orgId: string, sessionId: string, signal?: AbortSignal) =>
			json<CloudChatModels>("GET", `${session(orgId, sessionId)}/chat-models`, { timeoutMs: WORKER_TIMEOUT_MS, signal }),
		/** The models a new task can pick for an agent, before any session exists. */
		listAgentModels: (orgId: string, agent: string) =>
			json<CloudChatModels>("GET", `${org(orgId)}/providers/${seg(agent)}/models`, { timeoutMs: WORKER_TIMEOUT_MS }),

		/** Reviewer agent, auto review, and whether review comments and CI failures go to the agent. */
		updateSessionPreferences: (orgId: string, sessionId: string, preferences: CloudSessionPreferences) =>
			json<{ session: CloudSession }>("PATCH", `${session(orgId, sessionId)}/preferences`, { body: preferences }),

		// ---- Pull requests and AO reviews
		listSessionPullRequests: (orgId: string, sessionId: string, signal?: AbortSignal) =>
			json<CloudSessionPullRequests>("GET", `${session(orgId, sessionId)}/pull-requests`, { signal }),
		/** Squash-merges, fenced to the head commit on screen so a newer push is never merged unseen. */
		mergePullRequest: (orgId: string, sessionId: string, number: number, prUrl: string, expectedHeadSha: string) =>
			json<{ status: string }>("POST", `${session(orgId, sessionId)}/pull-requests/${seg(String(number))}/merge`, { body: { prUrl, expectedHeadSha }, timeoutMs: WORKER_TIMEOUT_MS }),
		getSessionReviewState: (orgId: string, sessionId: string, signal?: AbortSignal) =>
			json<CloudSessionReviewState>("GET", `${session(orgId, sessionId)}/reviews`, { signal }),
		/** Starts a review of every open pull request; `created` is false when each head was already reviewed. */
		triggerSessionReviews: async (orgId: string, sessionId: string): Promise<CloudSessionReviewState & { created: boolean }> => {
			return send("POST", `${session(orgId, sessionId)}/reviews/trigger`, { timeoutMs: WORKER_TIMEOUT_MS }, async (response) => {
				const text = await response.text();
				return { ...(JSON.parse(text || "{}") as CloudSessionReviewState), created: response.status === 201 };
			});
		},
		cancelSessionReviews: (orgId: string, sessionId: string) =>
			json<CloudSessionReviewState>("POST", `${session(orgId, sessionId)}/reviews/cancel`),
		/** Sends a stored review run to the worker as the control plane writes it, and records that it went. */
		sendReviewToWorker: (orgId: string, sessionId: string, reviewRunId: string, idempotencyKey = options.newKey()) =>
			json<{ event: unknown }>("POST", `${session(orgId, sessionId)}/reviews/${seg(reviewRunId)}/send`, { idempotencyKey }),
		/** A review that runs in Chat: its conversation (review.* events), the person's messages, and stop. */
		listReviewChatEvents: (orgId: string, sessionId: string, reviewRunId: string, query: { after: number; limit?: number; signal?: AbortSignal }) =>
			json<CloudChatEventsPage>("GET", `${session(orgId, sessionId)}/reviews/${seg(reviewRunId)}/chat-events`, { query: { after: query.after, limit: query.limit ?? 500 }, signal: query.signal }),
		sendReviewChatMessage: (orgId: string, sessionId: string, reviewRunId: string, text: string, idempotencyKey = options.newKey()) =>
			json<{ event: unknown }>("POST", `${session(orgId, sessionId)}/reviews/${seg(reviewRunId)}/chat/messages`, { body: { text }, idempotencyKey }),
		interruptReviewChat: (orgId: string, sessionId: string, reviewRunId: string) =>
			send("POST", `${session(orgId, sessionId)}/reviews/${seg(reviewRunId)}/chat/interrupt`).then(() => undefined),

		// ---- The session's workspace, read through its worker (which a read wakes)
		getWorkspaceReview: (orgId: string, sessionId: string, signal?: AbortSignal) =>
			json<CloudWorkspaceReview>("GET", `${session(orgId, sessionId)}/workspace/review`, { signal, timeoutMs: WORKER_TIMEOUT_MS }),
		getWorkspaceReviewFile: (orgId: string, sessionId: string, query: { path: string; scope?: CloudWorkspaceScope }, signal?: AbortSignal) =>
			json<CloudWorkspaceFile>("GET", `${session(orgId, sessionId)}/workspace/review/file`, { query: { path: query.path, scope: query.scope }, signal, timeoutMs: WORKER_TIMEOUT_MS }),
		getWorkspaceTree: (orgId: string, sessionId: string, path: string, signal?: AbortSignal) =>
			json<CloudWorkspaceTree>("GET", `${session(orgId, sessionId)}/workspace/tree`, { query: { path: path || undefined }, signal, timeoutMs: WORKER_TIMEOUT_MS }),
		searchWorkspace: (orgId: string, sessionId: string, query: { query: string; limit?: number }, signal?: AbortSignal) =>
			json<CloudWorkspaceSearch>("GET", `${session(orgId, sessionId)}/workspace/search`, { query: { query: query.query, limit: query.limit }, signal, timeoutMs: WORKER_TIMEOUT_MS }),
		getWorkspaceRevision: (orgId: string, sessionId: string, query: { path: string; side: "before" | "after"; workspaceVersion?: string; scope?: CloudWorkspaceScope }, signal?: AbortSignal) =>
			json<CloudWorkspaceRevision>("GET", `${session(orgId, sessionId)}/workspace/review/revision`, { query, signal, timeoutMs: WORKER_TIMEOUT_MS }),

		// ---- Artifacts (present where the organization's offering has them)
		listSessionArtifacts: (orgId: string, sessionId: string, signal?: AbortSignal) =>
			json<{ artifacts: CloudArtifact[] }>("GET", `${session(orgId, sessionId)}/artifacts`, { signal }),
		/** The person's public links to files; 404 where the control plane serves none. */
		listArtifactShares: (signal?: AbortSignal) =>
			json<CloudArtifactShareList>("GET", "/me/artifact-shares", { signal }),

		// ---- Publishing a file as a share link. Only a person publishes: these
		// run on a tap in the Share page, with the person's own sign-in. A
		// machine's file is uploaded by its daemon to the presigned URLs these
		// return (lib/artifactPublish.ts); the daemon never sees this token.
		/** Starts a link's upload: a new document (project, feature, name) or an update of shareId. */
		startArtifactShareUpload: (input: { name: string; size: number; sha256: string; project?: string; feature?: string; shareId?: string }, signal?: AbortSignal) =>
			json<CloudArtifactShareUpload>("POST", "/me/artifact-shares/uploads", { body: input, signal }),
		/** Starts one file an HTML page uses, under the page's upload. 404 where the control plane predates them. */
		startArtifactShareFileUpload: (input: { uploadToken: string; path: string; size: number; sha256: string }, signal?: AbortSignal) =>
			json<CloudArtifactShareUpload>("POST", "/me/artifact-shares/uploads/files", { body: input, signal }),
		/** Presigns up to 100 parts; each URL signs its part's length and SHA-256. */
		presignArtifactShareParts: (input: { uploadToken: string; parts: Array<{ partNumber: number; sha256: string }> }, signal?: AbortSignal) =>
			json<{ parts: CloudArtifactSharePresignedPart[]; expiresAt: string }>("POST", "/me/artifact-shares/uploads/parts", { body: input, signal }),
		completeArtifactShareFileUpload: (input: { uploadToken: string; parts: CloudArtifactShareCompletedPart[] }, signal?: AbortSignal) =>
			json<{ fileToken: string; path: string; expiresAt: string }>("POST", "/me/artifact-shares/uploads/files/complete", { body: input, signal, timeoutMs: SHARE_PUBLISH_TIMEOUT_MS }),
		/** Finishes the upload and publishes it: the link goes live here. */
		finalizeArtifactShare: (input: { uploadToken: string; parts: CloudArtifactShareCompletedPart[]; access?: CloudArtifactShareAccess; files?: Array<{ fileToken: string }> }, signal?: AbortSignal) =>
			json<CloudArtifactSharePublishResult>("POST", "/me/artifact-shares/finalize", { body: input, signal, timeoutMs: SHARE_PUBLISH_TIMEOUT_MS }),
		/** Discards an upload that was never finalized. */
		abortArtifactShareUpload: (uploadToken: string) =>
			send("POST", "/me/artifact-shares/uploads/abort", { body: { uploadToken } }).then(() => undefined),
		/** Publishes a Cloud session's committed file: Cloud copies it, nothing is uploaded. Creator only. */
		shareSessionArtifact: (orgId: string, sessionId: string, input: { path: string; sha256: string; shareId?: string; access?: CloudArtifactShareAccess; privateOnly?: boolean; files?: CloudSessionShareFile[] }, signal?: AbortSignal) =>
			json<CloudArtifactSharePublishResult & { pageFiles?: CloudSessionPageFilesResult }>("POST", `${session(orgId, sessionId)}/artifacts/share`, { body: input, signal, timeoutMs: SHARE_PUBLISH_TIMEOUT_MS }),
		setArtifactShareAccess: (shareId: string, access: CloudArtifactShareAccess) =>
			json<CloudArtifactShare>("PATCH", `/me/artifact-shares/${seg(shareId)}`, { body: { access } }),
		/** Unpublishes a link: it stops serving at once. */
		deleteArtifactShare: (shareId: string) =>
			send("DELETE", `/me/artifact-shares/${seg(shareId)}`).then(() => undefined),
		/** The signed prefix the session's artifact files load from, with no header. */
		createArtifactAccess: (orgId: string, sessionId: string) =>
			json<CloudArtifactAccess>("POST", `${session(orgId, sessionId)}/artifacts/access`),
		/** A short-lived path that serves one of the session's chat renders, with no header. */
		createRenderAccess: (orgId: string, sessionId: string, renderId: string) =>
			json<CloudRenderAccess>("POST", `${session(orgId, sessionId)}/renders/${encodeURIComponent(renderId)}/access`),
		/** Deletes one artifact file; the session's creator only. */
		deleteSessionArtifact: (orgId: string, sessionId: string, path: string) =>
			send("DELETE", `${session(orgId, sessionId)}/artifacts`, { query: { path } }).then(() => undefined),
		listArtifactVersions: (orgId: string, sessionId: string, path: string, signal?: AbortSignal) =>
			json<{ versions: CloudArtifactVersionSummary[] }>("GET", `${session(orgId, sessionId)}/artifacts/versions`, { query: { path }, signal }),
		getArtifactVersion: (orgId: string, sessionId: string, path: string, version: number, signal?: AbortSignal) =>
			json<CloudArtifactVersionSummary & { path: string; content: string; truncated: boolean }>("GET", `${session(orgId, sessionId)}/artifacts/versions/${seg(String(version))}`, { query: { path }, signal }),
		/** Rewrites the file with an earlier version, keeping the one it replaces; the session's creator only. */
		restoreArtifactVersion: (orgId: string, sessionId: string, path: string, version: number) =>
			json<{ artifact: CloudArtifact }>("POST", `${session(orgId, sessionId)}/artifacts/versions/restore`, { body: { path, version } }),

		// ---- Terminal
		createTerminalTicket: (orgId: string, sessionId: string, kind: CloudTerminalKind) =>
			json<CloudTerminalTicket>("POST", `${session(orgId, sessionId)}/terminal-ticket`, { body: { kind }, timeoutMs: WORKER_TIMEOUT_MS }),
		/**
		 * The WebSocket address a ticket opens. Built by hand: React Native's URL
		 * polyfill has no working protocol setter. The single-use ticket is the
		 * only credential; the account token never goes on a WebSocket URL.
		 */
		terminalUrl: (ticket: string, kind: CloudTerminalKind, after = 0) =>
			`${cloudWebSocketBase(baseUrl)}${CLOUD_API_PREFIX}/terminal?ticket=${encodeURIComponent(ticket)}&kind=${kind}&after=${after}&protocol=2`,

		// ---- Personal coding-agent credentials
		listProviderConnections: () =>
			json<{ providerConnections: CloudProviderConnection[] }>("GET", "/me/providers"),
		putProviderConnection: (agent: string, credentialType: string, secret: string) =>
			json<{ providerConnection: CloudProviderConnection }>("PUT", `/me/providers/${seg(agent)}`, { body: { credentialType, secret }, timeoutMs: 30_000 }),
		deleteProviderConnection: (agent: string) => send("DELETE", `/me/providers/${seg(agent)}`).then(() => undefined),
		/**
		 * Finishes agy's Google sign-in, as the desktop does: the control plane
		 * exchanges the loopback code with agy's OAuth client secret, which only it
		 * holds, and answers with the google_oauth sign-in to save. Stores nothing.
		 */
		exchangeAgyGoogleSignIn: async (input: { code: string; codeVerifier: string; redirectUri: string }, signal?: AbortSignal) => {
			const answer = await json<{ secret?: unknown }>("POST", "/me/providers/agy/google-sign-in", { body: input, signal, timeoutMs: 30_000 });
			if (typeof answer.secret !== "string" || answer.secret === "") throw new AoError("AGY_SIGNIN_EXCHANGE_FAILED", "Orchestrator Cloud didn't return the Google sign-in. Try again.");
			return answer.secret;
		},

		// ---- Notifications
		listNotifications: (orgId: string, query: { status?: "unread" | "read" | "all"; cursor?: string; limit?: number } = {}) =>
			json<CloudNotificationPage>("GET", `${org(orgId)}/notifications`, { query: { status: query.status ?? "all", cursor: query.cursor, limit: query.limit ?? 50 } }),
		markNotificationRead: (orgId: string, notificationId: string) =>
			json<{ updated: number }>("PATCH", `${org(orgId)}/notifications/${seg(notificationId)}`, { body: { status: "read" } }),
		markAllNotificationsRead: (orgId: string) =>
			json<{ updated: number }>("POST", `${org(orgId)}/notifications/read-all`),

		// ---- Push devices: Orchestrator Cloud sends this phone its notifications.
		putPushDevice: (installId: string, input: { token: string; platform: string; deviceName?: string }) =>
			send("PUT", `/me/push-devices/${seg(installId)}`, { body: input }).then(() => undefined),
		deletePushDevice: (installId: string) =>
			send("DELETE", `/me/push-devices/${seg(installId)}`, { timeoutMs: 5_000 }).then(() => undefined),
	};
}

export type CloudClient = ReturnType<typeof createCloudClient>;

/** Page through a cursor-paginated list until it ends, with a ceiling against a server that never does. */
export async function collectPages<T>(fetchPage: (cursor?: string) => Promise<CloudPage<T>>, maxPages = 20): Promise<T[]> {
	const all: T[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < maxPages; page++) {
		const result = await fetchPage(cursor);
		all.push(...result.items);
		if (!result.page?.hasMore || !result.page.nextCursor) return all;
		cursor = result.page.nextCursor;
	}
	return all;
}

import { artifactFilePath, artifactFilesPath, contentRangeTotal, parseArtifacts, sortArtifacts, type SessionArtifact } from "./artifacts";
import type { FollowUp } from "./orchestrator/followUps";
import { parseOrchestratorIdentity, type OrchestratorIdentity } from "./orchestrator/identity";
import { parseEnsureChat, type EnsureChatAnswer } from "./orchestrator/ensureChat";
import { claimOrchestratorModeRefresh, parseOrchestratorMode, releaseOrchestratorModeRefresh, setOrchestratorMode, type OrchestratorMode } from "./orchestratorMode";
import { resolveArtifactReference } from "./artifactPageInliner";
import { parseVersion, parseVersionHistory, parseVersionSummaries, type ArtifactVersion, type ArtifactVersionSummary } from "./artifactVersions";
import type { ArchiveSummary } from "./archive/archiveSummary";
import type { PRCheck, PRCheckStatus, PRMergeQueueFacts } from "../../shared/pr/pr-readiness";
import { AoError } from "../../shared/telemetry/ao-error";
import { authHeaders, httpBase, normalizeServerHost, type ServerConfig } from "./config";
import type { DesktopTelemetryIdentity } from "./telemetry/telemetry";
import { cachedInstallId, getInstallId } from "./installId";
import { sameServerConfig } from "./sameConfig";
import { apiOperation } from "./apiOperation";
import { captureMobileApiError, httpCategory } from "./sentry";
import { reportRequestTimed, requestStartedIn, transportOf } from "./telemetry/uiUsageRegistry";
import { noteRequestAnswered } from "./answeredRequests";
import { isSessionGone, shouldKeepPolling, UnreachableError } from "./connectionError";
import type { AttentionLevel } from "./theme";
import type { ApprovalMode } from "./spawnApproval";
import type { ChatSkill } from "./chat/types";
import { isAbortError, isTimeoutError, request } from "./request";
import type { RequestPriority } from "./requestLanes";

// ---- Types (subset of AO's DashboardSession we use on the phone) ------------

export type SessionMode = "chat" | "tui";

export type DashboardPR = {
	number: number;
	url: string;
	title?: string;
	owner?: string;
	repo?: string;
	branch?: string;
	baseBranch?: string;
	isDraft?: boolean;
	state?: "open" | "merged" | "closed";
	additions?: number;
	deletions?: number;
	changedFiles?: number;
	ciStatus?: "pending" | "passing" | "failing" | "none";
	reviewDecision?: "approved" | "changes_requested" | "pending" | "none";
	mergeability?: {
		state?: "unknown" | "mergeable" | "conflicting" | "blocked" | "unstable";
		mergeable?: boolean;
		ciPassing?: boolean;
		approved?: boolean;
		noConflicts?: boolean;
		blockers?: string[];
	};
	unresolvedThreads?: number;
};

/**
 * Where the daemon placed a session in its delivery lifecycle, derived
 * server-side from durable facts and independently of `status`.
 *
 * Mirrors the desktop contract (backend/pkg/contract/kanban.go, surfaced to the
 * renderer as KANBAN_COLUMNS). The daemon has always sent this; mobile simply
 * discarded it and re-derived its own grouping, which is how the two boards
 * came to disagree about the same session.
 */
export const KANBAN_COLUMNS = ["building", "validating", "needs_review", "ready", "archive"] as const;
export type KanbanColumn = (typeof KANBAN_COLUMNS)[number];

export function isKanbanColumn(value: string | null | undefined): value is KanbanColumn {
	return !!value && (KANBAN_COLUMNS as readonly string[]).includes(value);
}

export type SessionProvisionStep = {
	id: "fetch" | "worktree" | "setup" | "agent";
	status: "pending" | "running" | "done";
	startedAt?: string;
	endedAt?: string;
};

export type DashboardSession = {
	id: string;
	projectId: string;
	/** The session that started this one: in Orchestrator V2, its project's orchestrator. */
	parentSessionId?: string;
	/** The chat's latest message, the person's or the agent's. */
	latestMessage?: string;
	/** Opaque daemon runtime handle used only for terminal mux operations. */
	terminalHandleId?: string;
	status: string | null;
	/** The daemon's own board placement. Absent on a daemon too old to send it. */
	kanbanColumn?: KanbanColumn | null;
	/**
	 * The daemon's phrase for what is happening inside that column — richer than
	 * `status` ("Awaiting review", "Fixing CI failures"), and already localized on the
	 * wire so clients print it without a mapping table.
	 */
	displayStatus?: string | null;
	attentionLevel?: AttentionLevel | string | null;
	activity?: string | null;
	// Which agent CLI drives this session (claude-code, codex, …). Parsed off the
	// wire but discarded until the orchestrator tab needed it for brand marks.
	harness?: string | null;
	reviewerHarness?: string | null;
	reviewerConfig?: ReviewerAgentConfig;
	/** Controller currently committed for this AO session. */
	mode: SessionMode;
	branch: string | null;
	issueId: string | null;
	issueUrl?: string | null;
	issueLabel?: string | null;
	issueTitle: string | null;
	userPrompt: string | null;
	displayName: string | null;
	summary: string | null;
	createdAt: string;
	lastActivityAt: string;
	/**
	 * When something a person would notice last happened (activity-state change,
	 * PR lifecycle or CI change, review). Absent from daemons that predate it;
	 * read it through `eventAtOf`, which falls back.
	 */
	lastEventAt?: string;
	/** When a person or the project's orchestrator last messaged the worker: the board's order, as on desktop. */
	lastInteractionAt?: string | null;
	lastUserMessageAt?: string | null;
	/** When the agent last finished a turn; read state from the daemon, absent on older ones. */
	replyAt?: string | null;
	readAt?: string | null;
	unread?: boolean;
	pr?: DashboardPR | null;
	prs?: DashboardPR[];
	metadata?: Record<string, string>;
	// Browser-preview target the daemon detected/served for this session (e.g. a
	// dist/index.html entrypoint). Consumed by the in-app browser.
	previewUrl?: string | null;
	// Whether the runtime is dead. The board archives on this rather than on a
	// finished status: a merged session whose agent is still running belongs on
	// the board, only a terminated one belongs in the archive.
	isTerminated?: boolean;
	/**
	 * False when the daemon recorded no workspace for this session: its spawn
	 * failed before one existed, so a restore has nothing to bring back and the
	 * daemon refuses it every time. Absent (unknown) from daemons before 0.15.
	 */
	workspacePublished?: boolean;
	/**
	 * An imported chat not opened yet: it has no workspace until its first open,
	 * and the daemon restores it without one. Absent from daemons before 0.15.
	 */
	needsResume?: boolean;
	provisionState?: "provisioning" | "ready" | "failed";
	provisionError?: string;
	/** The daemon's start-up stages while a Chat session provisions. Absent from older daemons. */
	provisionSteps?: SessionProvisionStep[];
	/** Set while the task's generated branch name is on the way; keep `branch` private meanwhile. */
	branchNaming?: boolean;
	/** worker or orchestrator. Absent from rows built before the daemon named kinds. */
	kind?: string;
	/** When the stored row last changed. The archive is ordered by it, as on desktop. */
	updatedAt?: string;
	isPinned?: boolean;
	pinnedAt?: string | null;
	/** Automatically review each new pull-request head. */
	autoReviewEnabled?: boolean;
	/** Automatically deliver completed review feedback to the worker. */
	autoInjectReview?: boolean;
	/** Automatically deliver failing CI checks to the worker. */
	autoInjectCI?: boolean;
	/** Files in the session's artifact directory, newest first. */
	artifacts?: SessionArtifact[];
	/**
	 * Set on an Orchestrator Cloud session someone in another organization
	 * shared with this person: the organization it lives in, and what they may
	 * do in it (once read) and the team it reached them through.
	 */
	cloudShare?: { orgId: string; role?: "viewer" | "editor"; via?: string };
};

export type OrchestratorLink = {
	id: string;
	projectId: string;
	/** Opaque daemon runtime handle used only for terminal mux operations. */
	terminalHandleId?: string;
	projectName: string;
	status?: string | null;
	activity?: string | null;
	/** Agent CLI driving this orchestrator — drives its brand mark. */
	harness?: string | null;
	mode: SessionMode;
	updatedAt?: string | null;
	runtimeState?: string | null;
	hasRuntime?: boolean;
	isTerminal?: boolean;
	isRestorable?: boolean;
	/** Its project's Orchestrator V2 identity; absent from a daemon before V2. */
	identity?: OrchestratorIdentity;
	/** The chat's latest message, the person's or the agent's. */
	latestMessage?: string;
	/** A reply the person hasn't read yet. */
	unread?: boolean;
	replyAt?: string | null;
	/** The reply position a client last reported as read. */
	readAt?: string | null;
	/** When the chat last moved: its latest message either way, else its last event. */
	activityAt?: string | null;
};

export type ProjectInfo = {
	id: string;
	name: string;
	kind?: "single_repo" | "workspace" | "scratch";
	sessionPrefix?: string;
	/** The checkout's git origin URL (https or ssh). Cloud projects carry it in the list; a machine's only in the detail. */
	repo?: string;
	/** How Orchestrator V2 shows the project; absent from a daemon before V2. */
	identity?: OrchestratorIdentity;
	/** The folder is Orchestrator's own (a V2-made orchestrator's), holding no repo. */
	rootManaged?: boolean;
	/** The caller's own Cloud orchestrator, still run as V1: opening it in Orchestrator V2 switches it. */
	opensInV2?: boolean;
	/** The project's folder on its machine; absent for one Orchestrator owns. */
	path?: string;
};

export type ProjectDetail = ProjectInfo & {
	/** GitHub's current owner/name for a github.com repo, after any rename or transfer. */
	canonicalRepo?: string;
	/** GitHub's id-based picture for the canonical repo's owner. */
	canonicalOwnerAvatarUrl?: string;
	agent?: string;
	config?: {
		agentConfig?: { model?: string; mode?: string; effort?: string; permissions?: string };
		worker?: { agent?: string; agentConfig?: { model?: string; mode?: string; effort?: string; permissions?: string } };
		reviewers?: { harness?: string; agentConfig?: { model?: string; mode?: string; effort?: string } }[];
	};
	/** The repos a workspace project's agents work in. */
	workspaceRepos?: { name: string; sourcePath?: string; repo?: string }[];
};

export type DashboardStats = {
	totalSessions?: number;
	workingSessions?: number;
	openPRs?: number;
	needsReview?: number;
};

export type SessionsResponse = {
	sessions: DashboardSession[];
	orchestrators: OrchestratorLink[];
	orchestratorId: string | null;
	stats: DashboardStats;
	// Returned here so callers don't fetch /projects a second time — getSessions
	// already needs it to label orchestrators.
	//
	// Null when the /projects request itself failed, which is NOT the same fact
	// as an empty list: the board judges a saved project filter against this, so
	// folding a failure into [] told it every project was gone (#5058 review).
	projects: ProjectInfo[] | null;
	/**
	 * The archive's size, when the daemon pages it: `sessions` then holds live
	 * workers only and archived ones are fetched with getArchivedSessions. Null on
	 * (or absent on) a daemon that predates paging, whose `sessions` still carries
	 * the archive.
	 */
	archive?: ArchiveSummary | null;
};


export type { ArchiveSummary } from "./archive/archiveSummary";

/** One page of a machine's archive, in the daemon's order (pinned, then most recently updated). */
export type ArchivePage = { sessions: DashboardSession[]; nextCursor: string | null };

/** Archived workers fetched per page when Archive is opened. */
export const ARCHIVE_PAGE_SIZE = 50;

// Machines whose daemon answered the live-only poll without an archive summary.
// They predate paging, so they are polled for the full list as before. Checked
// again now and then, so a daemon upgraded under a running app is picked up.
const legacyArchiveHosts = new Map<string, number | symbol>();
const LEGACY_ARCHIVE_RECHECK_MS = 15 * 60_000;

/** Forget which machines answered like an older daemon. For tests. */
export function resetArchivePagingProbes(): void {
	legacyArchiveHosts.clear();
}

function archiveHostKey(cfg: ServerConfig): string {
	return cfg.hostId ?? `${cfg.host}:${cfg.httpPort}`;
}

function wireArchiveSummary(raw: unknown): ArchiveSummary | null {
	if (!raw || typeof raw !== "object") return null;
	const { total, byProject } = raw as { total?: unknown; byProject?: unknown };
	if (typeof total !== "number") return null;
	const counts: Record<string, number> = {};
	if (byProject && typeof byProject === "object") {
		for (const [project, count] of Object.entries(byProject)) if (typeof count === "number") counts[project] = count;
	}
	return { total, byProject: counts };
}

// ---- Wire types (this repo's Go daemon, /api/v1/*) --------------------------
//
// The app UI speaks AO's OG "DashboardSession" shape; this daemon speaks a
// leaner read model. The maps below translate the daemon's SessionView/PR facts
// into the shapes the screens expect, so the rest of the app is unchanged.

const API = "/api/v1";

type WirePR = {
	url: string;
	number: number;
	state?: string; // draft | open | merged | closed
	ci?: string; // unknown | pending | passing | failing
	review?: string; // none | approved | changes_requested | review_required
	mergeability?: "unknown" | "mergeable" | "conflicting" | "blocked" | "unstable";
	reviewComments?: boolean;
};

type WireSession = {
	id: string;
	// Absent for a standalone agent session: the daemon marks the field
	// omitempty and a standalone session has no project to name.
	projectId?: string;
	parentSessionId?: string;
	terminalHandleId?: string;
	issueId?: string;
	kind?: string; // worker | orchestrator
	harness?: string;
	reviewerHarness?: string;
	reviewerConfig?: ReviewerAgentConfig;
	mode?: SessionMode;
	displayName?: string;
	activity?: unknown;
	isTerminated?: boolean;
	workspacePublished?: boolean;
	needsResume?: boolean;
	provisionState?: "provisioning" | "ready" | "failed";
	provisionError?: string;
	provisionSteps?: SessionProvisionStep[];
	branchNaming?: boolean;
	status?: string | null;
	kanbanColumn?: string | null;
	displayStatus?: string | null;
	branch?: string;
	createdAt?: string;
	updatedAt?: string;
	lastEventAt?: string;
	lastInteractionAt?: string | null;
	lastUserMessageAt?: string | null;
	replyAt?: string | null;
	readAt?: string | null;
	unread?: boolean;
	/** The chat's latest message, the person's or the agent's. */
	latestMessage?: string;
	previewUrl?: string;
	isPinned?: boolean;
	pinnedAt?: string | null;
	autoReviewEnabled?: boolean;
	autoInjectReview?: boolean;
	autoInjectCI?: boolean;
	prs?: WirePR[];
	/** SessionArtifactView[]; read through parseArtifacts. */
	artifactFiles?: unknown;
};

type WireProject = {
	id: string;
	name: string;
	kind?: string;
	sessionPrefix?: string;
	identity?: unknown;
	rootManaged?: boolean;
	path?: string;
};

function mapProjectKind(kind?: string): ProjectInfo["kind"] {
	switch (kind) {
		case "single_repo":
		case "workspace":
		case "scratch":
			return kind;
		default:
			return undefined;
	}
}

function mapPR(pr: WirePR): DashboardPR {
	const ci = pr.ci === "passing" || pr.ci === "failing" || pr.ci === "pending" ? pr.ci : "none";
	const mergeability = pr.mergeability ?? "unknown";
	const review =
		pr.review === "approved"
			? "approved"
			: pr.review === "changes_requested"
				? "changes_requested"
				: pr.review === "review_required"
					? "pending"
					: "none";
	const state = pr.state === "merged" ? "merged" : pr.state === "closed" ? "closed" : "open";
	return {
		number: pr.number,
		url: pr.url,
		state,
		isDraft: pr.state === "draft",
		ciStatus: ci,
		reviewDecision: review,
		mergeability: { state: mergeability, mergeable: mergeability === "mergeable" },
		unresolvedThreads: pr.reviewComments ? 1 : 0,
	};
}

function activityString(a: unknown): string | null {
	if (typeof a === "string") return a || null;
	if (a && typeof a === "object" && "state" in a && typeof (a as { state: unknown }).state === "string") {
		return (a as { state: string }).state || null;
	}
	return null;
}

function activityLastAt(a: unknown): string | undefined {
	if (!a || typeof a !== "object" || !("lastActivityAt" in a)) return undefined;
	const value = (a as { lastActivityAt: unknown }).lastActivityAt;
	return typeof value === "string" && value ? value : undefined;
}

function mapSession(s: WireSession): DashboardSession {
	const prs = (s.prs ?? []).map(mapPR);
	return {
		id: s.id,
		// "" rather than undefined: every consumer treats the id as a string, and
		// `shortLabel(undefined)` threw inside render and took the whole board down.
		projectId: s.projectId ?? "",
		...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
		...(s.latestMessage?.trim() ? { latestMessage: s.latestMessage.trim() } : {}),
		terminalHandleId: s.terminalHandleId,
		status: s.status ?? null,
		kanbanColumn: isKanbanColumn(s.kanbanColumn) ? s.kanbanColumn : null,
		displayStatus: s.displayStatus?.trim() || null,
		activity: activityString(s.activity),
		harness: s.harness ?? null,
		reviewerHarness: s.reviewerHarness ?? null,
		reviewerConfig: s.reviewerConfig,
		mode: s.mode === "chat" ? "chat" : "tui",
		branch: s.branch ?? null,
		issueId: s.issueId ?? null,
		issueTitle: null,
		userPrompt: null,
		displayName: s.displayName ?? null,
		summary: null,
		createdAt: s.createdAt ?? "",
		lastActivityAt: activityLastAt(s.activity) ?? s.updatedAt ?? s.createdAt ?? "",
		lastEventAt: s.lastEventAt || undefined,
		lastInteractionAt: s.lastInteractionAt || null,
		lastUserMessageAt: s.lastUserMessageAt || null,
		replyAt: s.replyAt || null,
		readAt: s.readAt || null,
		...(typeof s.unread === "boolean" ? { unread: s.unread } : {}),
		pr: prs[0] ?? null,
		prs,
		previewUrl: s.previewUrl ?? null,
		isTerminated: !!s.isTerminated,
		...(typeof s.workspacePublished === "boolean" ? { workspacePublished: s.workspacePublished } : {}),
		...(s.needsResume === true ? { needsResume: true } : {}),
		provisionState: s.provisionState,
		provisionError: s.provisionError,
		provisionSteps: s.provisionSteps?.length ? s.provisionSteps : undefined,
		branchNaming: !!s.branchNaming,
		isPinned: !!s.isPinned,
		pinnedAt: s.pinnedAt ?? null,
		kind: s.kind || undefined,
		updatedAt: s.updatedAt || undefined,
		autoReviewEnabled: !!s.autoReviewEnabled,
		autoInjectReview: s.autoInjectReview ?? true,
		autoInjectCI: s.autoInjectCI ?? true,
		artifacts: sortArtifacts(parseArtifacts(s.artifactFiles)),
	};
}

function mapOrchestrator(s: WireSession, projectName: string, identity?: OrchestratorIdentity): OrchestratorLink {
	return {
		...(identity ? { identity } : {}),
		id: s.id,
		projectId: s.projectId ?? "",
		terminalHandleId: s.terminalHandleId,
		projectName,
		status: s.status ?? null,
		activity: activityString(s.activity),
		harness: s.harness ?? null,
		mode: s.mode === "chat" ? "chat" : "tui",
		updatedAt: s.updatedAt ?? null,
		hasRuntime: !s.isTerminated,
		isTerminal: !!s.isTerminated,
		isRestorable: !!s.isTerminated,
		...(s.latestMessage?.trim() ? { latestMessage: s.latestMessage.trim() } : {}),
		...(typeof s.unread === "boolean" ? { unread: s.unread } : {}),
		replyAt: s.replyAt || null,
		readAt: s.readAt || null,
		// Messages first: a restart or a status change moves its event times, not its conversation.
		activityAt: latestOf(s.replyAt, s.lastInteractionAt, s.lastUserMessageAt) ?? latestOf(s.lastEventAt, s.updatedAt),
	};
}

/** The newest of some ISO times, or null when none is set. */
function latestOf(...times: Array<string | null | undefined>): string | null {
	let best: string | null = null;
	let bestAt = -Infinity;
	for (const time of times) {
		const at = time ? Date.parse(time) : NaN;
		if (!Number.isNaN(at) && at > bestAt) { best = time as string; bestAt = at; }
	}
	return best;
}

// ---- Low-level fetch with friendly errors ----------------------------------

const REQUEST_TIMEOUT_MS = 12000;
const DISCONNECT_REQUEST_TIMEOUT_MS = 2000;
// The daemon gives attachment uploads 10 minutes; allow time for its response.
export const ATTACHMENT_REQUEST_TIMEOUT_MS = 11 * 60_000;
// Opening a device can boot it after shutting idle ones down to make room:
// outlast the daemon's caps, up to 4 min to make a new one and 4 min to boot
// it, so a slow one is not read as a failure.
export const DEVICE_OPEN_TIMEOUT_MS = 10 * 60_000;
export const SESSION_SWITCH_TIMEOUT_MS = 45_000;
// A spawn, an orchestrator start, a restore and a resume run the project's
// Setup inside the request, and the daemon bounds them by Setup's own step
// limits (30 minutes each by default) on top of a 2-minute base. Hanging up
// first is not a harmless client timeout: the daemon cancels the operation and
// kills the Setup step it was running. So the phone waits as long as the
// daemon would for a one-step Setup, and leaves the real bound to the daemon.
export const SETUP_REQUEST_TIMEOUT_MS = 32 * 60_000;
// That long wait is only for a machine that is still there. While a Setup
// request is pending the phone asks the machine who it is; a machine busy
// running Setup still answers at once. A sleeping Mac or a dead link leaves the
// request on a socket that never errors, so two unanswered checks give up on it
// as unreachable instead of holding the screen (and any retry) for 32 minutes.
export const SETUP_LIVENESS_INTERVAL_MS = 10_000;
export const SETUP_LIVENESS_TIMEOUT_MS = 8_000;
export const SETUP_LIVENESS_MISSES = 2;

/**
 * Whether the daemon itself answered a liveness check. Only its identity
 * counts: a tunnel's own 502/503/504 proves the tunnel is up, not the machine.
 * Every daemon the phone connects to serves this (the endpoint race requires
 * it), so a refusal here is never a supported daemon's "not found".
 */
// One check per machine at a time: every Setup running on it asks the same
// question, and a check each would crowd the connections the Setups leave.
const hostChecksInFlight = new Map<string, Promise<boolean>>();

function hostAnswers(cfg: ServerConfig): Promise<boolean> {
	const key = `${httpBase(cfg)}\n${cfg.hostId ?? ""}`;
	const pending = hostChecksInFlight.get(key);
	if (pending) return pending;
	const check = askHost(cfg).finally(() => hostChecksInFlight.delete(key));
	hostChecksInFlight.set(key, check);
	return check;
}

async function askHost(cfg: ServerConfig): Promise<boolean> {
	try {
		// The answer, body included, inside the liveness timeout (lib/request.ts).
		// Out at once whatever the lane holds (counted, like the endpoint race's
		// identity probes): queued behind reads, a sleeping machine was never noticed.
		return await request(`${httpBase(cfg)}${API}/identity`, { method: "GET", timeoutMs: SETUP_LIVENESS_TIMEOUT_MS, lanePriority: "immediate" }, async (res) => {
			if (!res.ok) return false;
			const body = await res.json() as { hostId?: unknown };
			const hostId = typeof body?.hostId === "string" ? body.hostId : "";
			// The same machine, when the phone knows which one it is talking to.
			return hostId !== "" && (!cfg.hostId || hostId === cfg.hostId);
		});
	} catch {
		return false;
	}
}

/** Watches the machine while a long request runs; calls lost() once it stops answering. Returns the stop function. */
function watchHost(cfg: ServerConfig, lost: () => void): () => void {
	let stopped = false;
	let misses = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const schedule = () => {
		timer = setTimeout(() => {
			void hostAnswers(cfg).then((answered) => {
				if (stopped) return;
				misses = answered ? 0 : misses + 1;
				if (misses >= SETUP_LIVENESS_MISSES) lost();
				else schedule();
			});
		}, SETUP_LIVENESS_INTERVAL_MS);
	};
	schedule();
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
	};
}

// The server answered, but with an error status. Distinct from the errors fetch
// itself throws (DNS/refused/timeout), which mean the server was never reached —
// a difference callers must be able to act on, since "wrong password" and "your
// server is unreachable" need very different advice. The message keeps the
// `${status} ${statusText}` prefix that call sites already match on.
export class ApiError extends Error {
	readonly telemetryCode: string = "API_ERROR";
	constructor(
		readonly status: number,
		message: string,
		// The daemon's machine-readable error code (e.g. SESSION_AWAITING_DECISION).
		// Carried separately from `message` so callers can branch on the exact
		// condition instead of pattern-matching human-facing prose.
		readonly code?: string,
		// Correlates a client-visible failure with daemon logs. The daemon's error
		// envelope guarantees this field, so mobile must not discard it.
		readonly requestId?: string,
		// The daemon's human-readable message alone, without the status prefix.
		// Screens render this (via userFacingError), never `message`.
		readonly detail?: string,
	) {
		super(message);
		this.name = "ApiError";
	}
}

function abortError(): Error {
	return Object.assign(new Error("Request cancelled"), { name: "AbortError" });
}

/** A request's place in its host's lane (requestLanes.ts); see req. */
export type RequestLaneOptions = { priority?: RequestPriority | "long" | "upload"; whileHostAnswers?: boolean };

// `priority` overrides the method's place in the host's lane (requestLanes.ts):
// a POST the app makes on its own, such as the chat's viewing heartbeat, is
// "background" and leaves the slot kept for what the user does. "long" is for
// a request that runs for minutes (a Setup, a device boot, a clone, a message
// with images): it goes out at once, counted so the native stack is not asked
// for more than it runs, but never holding a slot reads need (requestLanes.ts).
// `whileHostAnswers` gives up on it once the machine stops answering.
async function req(cfg: ServerConfig, path: string, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS, options?: RequestLaneOptions & { ifNoneMatch?: string }): Promise<Response> {
	const url = `${httpBase(cfg)}${path}`;
	// Without a timeout a sleeping/unreachable host (common over Tailscale) hangs
	// the call for the OS TCP timeout (~75-120s), or forever on Android, freezing
	// Kill/send and the poll. lib/request.ts bounds it and honours init.signal.
	if (init?.signal?.aborted) throw abortError();
	// The request's one signal: the caller leaving, or (whileHostAnswers) losing
	// the machine, which ends the request the way its timeout would: unreachable.
	const controller = new AbortController();
	const cancel = () => controller.abort();
	init?.signal?.addEventListener("abort", cancel);
	const stopWatching = options?.whileHostAnswers ? watchHost(cfg, cancel) : undefined;
	let received: Response | undefined;
	let bodyText = "";
	// Time to the answer's headers, reported once the request's outcome is known.
	let headersMs = 0;
	// A background while this is in flight leaves it out of the timings. Both
	// are taken again when the request leaves its lane: time in the queue is
	// not the machine's.
	let startedIn = requestStartedIn();
	try {
		const installId = cachedInstallId();
		let startedAt = Date.now();
		await request(url, {
			...init,
			signal: controller.signal,
			timeoutMs,
			lanePriority: options?.priority,
			onDispatch: () => { startedAt = Date.now(); startedIn = requestStartedIn(); },
			headers: {
				...authHeaders(cfg),
				"Content-Type": "application/json",
				...(installId ? { "X-AO-Install-Id": installId } : {}),
				...(init?.headers ?? {}),
				...(options?.ifNoneMatch ? { "If-None-Match": options.ifNoneMatch } : {}),
			},
		}, async (response) => {
			received = response;
			noteRequestAnswered(startedAt);
			headersMs = Date.now() - startedAt;
			// This boundary serves finite JSON responses, not SSE or downloads.
			// Finish loading here so writes with no body consumer also release their
			// timer, and /sessions cannot fan out while its body is still stalled.
			bodyText = await response.text();
		});
	} catch (e) {
		// Leaving a screen/host is not a connectivity failure. The poll owner
		// invalidates its result before cancelling the shared request lifecycle.
		if (init?.signal?.aborted) throw abortError();
		if (received && !received.ok) {
			// Headers already prove an auth/contract failure even if its optional
			// error envelope stalls. Never turn a 401 into a retryable timeout.
		} else if (isTimeoutError(e) || isAbortError(e)) {
			// Timed out reaching the host (commonly a sleeping Tailscale peer).
			captureMobileApiError(apiOperation(init?.method, path), "timeout", undefined, undefined, undefined, cfg.hostId, transportOf(cfg.endpointKind));
			reportRequestTimed(null, transportOf(cfg.endpointKind), false, startedIn);
			throw new UnreachableError("timeout", { cause: e });
		} else {
			captureMobileApiError(apiOperation(init?.method, path), "offline", undefined, undefined, undefined, cfg.hostId, transportOf(cfg.endpointKind));
			reportRequestTimed(null, transportOf(cfg.endpointKind), false, startedIn);
			throw new UnreachableError("offline", { cause: e });
		}
	} finally {
		stopWatching?.();
		init?.signal?.removeEventListener("abort", cancel);
	}
	const res = received!;
	// Once per answered request, by the kind of connection it went over. Timeouts
	// and network failures were reported above; a cancelled request never is.
	const ok = res.ok || (res.status === 304 && !!options?.ifNoneMatch);
	reportRequestTimed(headersMs, transportOf(cfg.endpointKind), ok, startedIn);
	if (!ok) {
		// The daemon returns a locked JSON envelope: { error, code, message, requestId }.
		let detail = "";
		let code: string | undefined;
		let requestId: string | undefined;
		try {
			const body = JSON.parse(bodyText);
			detail = body?.message ?? body?.error ?? "";
			code = typeof body?.code === "string" ? body.code : undefined;
			requestId = typeof body?.requestId === "string" ? body.requestId : undefined;
		} catch {
			/* ignore */
		}
		// Server answered with an error: classify by status + daemon code, named
		// by its route. The requestId stays on ApiError; the daemon's Sentry does
		// not tag it, so sending it would correlate with nothing.
		captureMobileApiError(apiOperation(init?.method, path), httpCategory(res.status), res.status, code, detail, cfg.hostId, transportOf(cfg.endpointKind));
		throw new ApiError(
			res.status,
			`${res.status} ${res.statusText}${detail ? ` - ${detail}` : ""}`,
			code,
			requestId,
			detail || undefined,
		);
	}
	// Keep the existing Response interface for callers; the network body is
	// already complete. Empty-response statuses cannot carry a Response body.
	return new Response([204, 205, 304].includes(res.status) ? null : bodyText, {
		status: res.status, statusText: res.statusText, headers: res.headers,
	});
}

/** A request that runs the project's Setup: waits as long as the daemon does, while the machine answers. */
function setupReq(cfg: ServerConfig, path: string, init?: RequestInit): Promise<Response> {
	return req(cfg, path, init, SETUP_REQUEST_TIMEOUT_MS, { whileHostAnswers: true, priority: "long" });
}

/** Shared authenticated JSON request boundary for focused mobile feature modules. */
export function apiRequest(cfg: ServerConfig, path: string, init?: RequestInit, timeoutMs?: number, options?: RequestLaneOptions): Promise<Response> {
	return req(cfg, path, init, timeoutMs, options);
}

// ---- Reads ------------------------------------------------------------------

export async function getProjects(cfg: ServerConfig, init?: Pick<RequestInit, "signal">): Promise<ProjectInfo[]> {
	const res = await req(cfg, `${API}/projects`, init);
	const data = await res.json();
	return mapProjects(Array.isArray(data?.projects) ? data.projects : []);
}

function mapProjects(projects: WireProject[]): ProjectInfo[] {
	return projects.map((p) => {
		const identity = parseOrchestratorIdentity(p.identity);
		return {
			id: p.id,
			name: p.name,
			kind: mapProjectKind(p.kind),
			sessionPrefix: p.sessionPrefix,
			...(identity ? { identity } : {}),
			...(p.rootManaged ? { rootManaged: true } : {}),
			...(typeof p.path === "string" && p.path && !p.rootManaged ? { path: p.path } : {}),
		};
	});
}

export async function getProject(cfg: ServerConfig, id: string): Promise<ProjectDetail> {
	const res = await req(cfg, `${API}/projects/${encodeURIComponent(id)}`);
	const data = await res.json();
	const project = (data?.project ?? data) as ProjectDetail & { identity?: unknown };
	if (!project || typeof project !== "object") return project;
	const identity = parseOrchestratorIdentity(project.identity);
	const { identity: _raw, ...rest } = project;
	return identity ? { ...rest, identity } : rest;
}

/**
 * Asks the machine which way it shows its projects (see orchestratorMode.ts),
 * at most once a minute. Never fails the poll: a machine that cannot answer
 * keeps the mode it had.
 */
async function refreshOrchestratorMode(cfg: ServerConfig): Promise<void> {
	const hostId = cfg.hostId;
	if (!hostId || !claimOrchestratorModeRefresh(hostId)) return;
	try {
		const settings = await getSettings(cfg);
		setOrchestratorMode(hostId, settings.orchestratorMode ?? "v1");
	} catch {
		releaseOrchestratorModeRefresh(hostId);
	}
}

type WorkerPage = { sessions: DashboardSession[]; archive: ArchiveSummary | null };
type BoardPage<T> = { value: T; etag?: string; body?: string };
type BoardResponse = { sessions?: WireSession[]; projects?: WireProject[]; archived?: unknown };
type BoardPoll = {
	config: ServerConfig;
	installId: string | null;
	latest: symbol;
	workers?: BoardPage<WorkerPage>;
	projects?: BoardPage<ProjectInfo[]>;
	orchestrators?: BoardPage<WireSession[]>;
};
const MAX_BOARD_BODY_CHARS = 128 * 1024;
const boardPolls = new WeakMap<ServerConfig, BoardPoll>();

function boardETag(response: Response): string | null {
	const tag = response.headers.get("ETag");
	if (!tag || !/^(?:W\/)?"[!#-~]*"$/.test(tag)) return null;
	return response.headers.get("Cache-Control")?.split(",").some((rule) => rule.trim().toLowerCase() === "no-store") ? null : tag;
}

function startBoardPoll(cfg: ServerConfig, init?: Pick<RequestInit, "signal">) {
	if (init?.signal?.aborted) throw abortError();
	const latest = Symbol();
	const installId = cachedInstallId();
	const previous = boardPolls.get(cfg);
	const poll: BoardPoll = previous && previous.installId === installId && sameServerConfig(previous.config, cfg)
		? previous
		: { config: { ...cfg }, installId, latest };
	poll.latest = latest;
	boardPolls.set(cfg, poll);
	function check() {
		if (init?.signal?.aborted || boardPolls.get(cfg) !== poll || !sameServerConfig(poll.config, cfg)) throw abortError();
		if (installId !== null && installId !== cachedInstallId()) throw abortError();
	}
	async function read<T>(
		path: string,
		cached: BoardPage<T> | undefined,
		decode: (data: BoardResponse) => Promise<{ value: T; cacheable: boolean }>,
	): Promise<BoardPage<T>> {
		check();
		let response = await req(cfg, path, init, undefined, { ifNoneMatch: cached?.etag });
		check();
		if (cached?.etag && response.status === 304) {
			if (boardETag(response)?.replace(/^W\//, "") === cached.etag.replace(/^W\//, "")) {
				return { value: cached.value, etag: cached.etag };
			}
			response = await req(cfg, path, init);
		}
		const body = await response.text();
		check();
		const etag = response.status === 200 ? boardETag(response) : null;
		if (etag && cached?.etag === etag && cached.body === body) return cached;
		const { value, cacheable } = await decode(JSON.parse(body));
		check();
		if (!etag || !cacheable) return { value };
		// URLSession can return a revalidated 304 as a full 200 with the cached body.
		const nativeReplay = cached?.etag === etag || cached?.body !== undefined;
		return { value, etag, body: nativeReplay && body.length <= MAX_BOARD_BODY_CHARS ? body : undefined };
	}
	return { latest, poll, check, read };
}

async function getWorkerPage(cfg: ServerConfig, init: Pick<RequestInit, "signal"> | undefined, board: ReturnType<typeof startBoardPoll>) {
	const { latest, poll, check, read } = board;
	// The poll asks for live workers only, with the archive's size: the archive is
	// most of a long-running machine's sessions, and over a tunnel the poll runs
	// every two seconds. A daemon that predates paging leaves the summary out;
	// that machine is then polled for everything, as before.
	const hostKey = archiveHostKey(cfg);
	const legacySince = legacyArchiveHosts.get(hostKey);
	const tryPaged = typeof legacySince !== "number" || Date.now() - legacySince > LEGACY_ARCHIVE_RECHECK_MS;
	const path = tryPaged ? `${API}/sessions?active=true&kind=worker` : `${API}/sessions`;
	if (tryPaged) legacyArchiveHosts.set(hostKey, latest);
	try {
		return await read(path, tryPaged ? poll.workers : undefined, async (data) => {
			const archive = tryPaged ? wireArchiveSummary(data?.archived) : null;
			if (tryPaged && !archive) {
				if (legacyArchiveHosts.get(hostKey) === latest) legacyArchiveHosts.set(hostKey, Date.now());
				// A daemon older still ignores `active` and has already sent everything,
				// archived rows included; only one that filtered must be asked again.
				const ignoredFilter = Array.isArray(data?.sessions) && data.sessions.some((s) => s.isTerminated);
				if (!ignoredFilter) {
					data = await (await req(cfg, `${API}/sessions`, init)).json();
					check();
				}
			}
			const raw = Array.isArray(data?.sessions) ? data.sessions : [];
			const page = { sessions: raw.filter((s) => s.kind !== "orchestrator").map(mapSession), archive };
			return { value: page, cacheable: !!archive && Array.isArray(data?.sessions) };
		});
	} finally {
		if (legacyArchiveHosts.get(hostKey) === latest) legacyArchiveHosts.delete(hostKey);
	}
}

function boardOrchestrators(rawOrchestrators: WireSession[]) {
	// The daemon returns EVERY orchestrator session per project (one per past
	// kill/respawn), so pick a single one per project - preferring the live
	// (non-terminated) one, else the most recent. Otherwise the screen would
	// grab a stale terminated orchestrator and show "Restart" while a live one
	// is actually running.
	const bestByProject = new Map<string, WireSession>();
	for (const s of rawOrchestrators) {
		// An orchestrator belongs to a project by definition; one without is not
		// something this screen can show or restart.
		if (!s.projectId) continue;
		const cur = bestByProject.get(s.projectId);
		// Keep a live orchestrator once found; otherwise take the later entry
		// (the daemon lists them oldest to newest).
		if (!cur || cur.isTerminated) bestByProject.set(s.projectId, s);
	}
	return [...bestByProject.values()];
}

export async function getSessions(cfg: ServerConfig, _projectId?: string, init?: Pick<RequestInit, "signal">): Promise<SessionsResponse> {
	const board = startBoardPoll(cfg, init);
	const { latest, poll, check, read } = board;
	try {
		// The daemon exposes sessions and orchestrators as two lists. Fetch both,
		// keep worker sessions for the board, and map orchestrators for their screen.
		//
		// /sessions is probed FIRST, alone, rather than fanning out in one Promise.all.
		// The daemon locks a device out for a minute after 5 failed auths, so a stale
		// password used to cost 4 failures per poll tick (this call's three requests
		// plus the caller's own /projects) — enough to arm the lockout in one or two
		// ticks and make the user's next action, typically scanning a fresh pairing
		// code, fail with 429 before the new password was ever checked. Probing first
		// caps a bad-credential tick at a single failed attempt.
		const workers = await getWorkerPage(cfg, init, board);
		check();
		// A missing or temporarily unavailable /projects leaves project names unknown.
		const [orchestrators, projects] = await Promise.all([
			read(`${API}/orchestrators`, poll.orchestrators, async (data) => {
				const rows = data?.sessions;
				return { value: boardOrchestrators(Array.isArray(rows) ? rows : []), cacheable: Array.isArray(rows) };
			}),
			read(`${API}/projects`, poll.projects, async (data) => {
				const rows = data?.projects;
				return { value: mapProjects(Array.isArray(rows) ? rows : []), cacheable: Array.isArray(rows) };
			}).catch((error) => {
				if (error instanceof ApiError && (!shouldKeepPolling(error.status) || error.status === 421)) throw error;
				return null;
			}),
			refreshOrchestratorMode(cfg),
		]);
		check();
		if (poll.latest === latest) {
			poll.workers = workers.etag ? workers : undefined;
			poll.orchestrators = orchestrators.etag ? orchestrators : undefined;
			poll.projects = projects?.etag ? projects : undefined;
		}
		const projectList = projects?.value ?? null;
		const byId = new Map((projectList ?? []).map((p) => [p.id, p]));
		const links = orchestrators.value.map((session) => {
			const projectId = session.projectId ?? "";
			const project = byId.get(projectId);
			return mapOrchestrator(session, project?.name ?? projectId, project?.identity);
		});
		return { ...workers.value, projects: projectList, orchestrators: links, orchestratorId: null, stats: {} };
	} catch (error) {
		if (poll.latest === latest && boardPolls.get(cfg) === poll) {
			poll.workers = undefined;
			poll.orchestrators = undefined;
			poll.projects = undefined;
			if (error instanceof ApiError && (!shouldKeepPolling(error.status) || error.status === 421 || isSessionGone(error.status))) {
				boardPolls.delete(cfg);
			}
		}
		throw error;
	}
}

/**
 * One page of a machine's archived workers. Only for a daemon whose poll
 * reported an archive summary (see getSessions); an older one carries its
 * archive in the poll itself.
 */
export async function getArchivedSessions(
	cfg: ServerConfig,
	options: { cursor?: string | null; projectId?: string; limit?: number } = {},
	init?: Pick<RequestInit, "signal">,
): Promise<ArchivePage> {
	const query = new URLSearchParams({ active: "false", kind: "worker", limit: String(options.limit ?? ARCHIVE_PAGE_SIZE) });
	if (options.cursor) query.set("cursor", options.cursor);
	if (options.projectId) query.set("project", options.projectId);
	const res = await req(cfg, `${API}/sessions?${query}`, init);
	const data = await res.json();
	const raw: WireSession[] = Array.isArray(data?.sessions) ? data.sessions : [];
	return {
		// The daemon has already filtered these; kept defensively so a row that is
		// live by the time it lands can never be drawn as archived.
		sessions: raw.filter((s) => s.kind !== "orchestrator" && s.isTerminated).map(mapSession),
		nextCursor: typeof data?.nextCursor === "string" && data.nextCursor ? data.nextCursor : null,
	};
}

/** The PR states an ended session's pull requests are read back in. */
export type ArchivedPRState = "merged" | "closed";

/** Archived workers owning a pull request in one state, a page at a time. */
export type PRStatePage = ArchivePage & {
	/** How many archived workers match, across every page. */
	total: number;
	/** Names the whole filtered list; equal versions mean the same list. Null from a daemon that sends none. */
	version: string | null;
};

/** Pages of archived workers by PR state are larger than the archive's: they are read to the end. */
export const PR_STATE_PAGE_SIZE = 100;

/**
 * One page of a machine's archived workers that own a PR in `prState`, newest
 * state change first. Null from a daemon that predates the filter: it ignores
 * the parameter and so does not echo it, and its page is the plain archive.
 */
export async function getArchivedPRSessions(
	cfg: ServerConfig,
	options: { prState: ArchivedPRState; cursor?: string | null; projectId?: string },
	init?: Pick<RequestInit, "signal">,
): Promise<PRStatePage | null> {
	const query = new URLSearchParams({ active: "false", kind: "worker", prState: options.prState, limit: String(PR_STATE_PAGE_SIZE) });
	if (options.cursor) query.set("cursor", options.cursor);
	if (options.projectId) query.set("project", options.projectId);
	const res = await req(cfg, `${API}/sessions?${query}`, init);
	const data = await res.json();
	if (data?.prState !== options.prState) return null;
	const raw: WireSession[] = Array.isArray(data?.sessions) ? data.sessions : [];
	return {
		sessions: raw.filter((s) => s.kind !== "orchestrator" && s.isTerminated).map(mapSession),
		nextCursor: typeof data?.nextCursor === "string" && data.nextCursor ? data.nextCursor : null,
		total: typeof data?.total === "number" ? data.total : raw.length,
		version: typeof data?.version === "string" && data.version ? data.version : null,
	};
}

// ---- Preview (in-app browser) ----------------------------------------------

// Load the session's selected app preview, never a discovered repository file.
// Build static URLs from our configured base so TLS tunnels stay on HTTPS.
/**
 * The daemon's preview-files route for a workspace path, each segment escaped.
 * Shared by the preview button and chat attachment images so the route shape
 * lives in one place.
 */
export function previewFilePath(sessionId: string, path: string): string {
	return `${API}/sessions/${encodeURIComponent(sessionId)}/preview/files/${path.split("/").map(encodeURIComponent).join("/")}`;
}

export type SessionDeviceLease = {
	sessionId: string;
	provider: string;
	reason: string;
	device: {
		id: string;
		name: string;
		platform: "ios" | "android";
		version?: string;
		booted: boolean;
		/** A real phone connected to the desktop, not a simulator or emulator: never started or shut down from AO. */
		physical?: boolean;
		problem?: "unauthorized" | "offline" | "disconnected" | "no_permission";
	};
	/** The device was shut down after going unused; the lease still holds it, and opening it starts it again. */
	suspended?: boolean;
	/** AO is booting the device now. */
	starting?: boolean;
	/** When the session opened it: of two, the newer is shown first. */
	openedAt?: string;
};

/**
 * The session's devices, at most one per platform: the one a viewer shows first
 * (the only one, or the most recently opened) and every one, oldest first.
 */
export type SessionDevices = { lease: SessionDeviceLease | null; leases: SessionDeviceLease[] };

/**
 * The session's devices with one just opened in them: in place of the lease of
 * its platform (a wake keeps its place), or added as the newest, which is the
 * one the daemon answers as `lease`.
 */
export function withOpenedLease(held: SessionDevices | undefined, opened: SessionDeviceLease): SessionDevices {
	const leases = held?.leases ?? [];
	const at = leases.findIndex((l) => l.device.platform === opened.device.platform);
	// A newer device of the platform, read while the open was on its way
	// (opened elsewhere), stays: this answer is the older one.
	if (at >= 0 && openedMs(leases[at]) > openedMs(opened)) return { lease: held?.lease ?? null, leases };
	// Oldest first by when each was opened, as the daemon answers: a wake keeps
	// its place, and a device opened in place of another is the newest.
	const next = (at >= 0 ? leases.map((l, i) => (i === at ? opened : l)) : [...leases, opened]).sort((a, b) => openedMs(a) - openedMs(b));
	return { lease: next.at(-1) ?? null, leases: next };
}

/** When a lease was opened, in ms; one without a time counts as the oldest. */
function openedMs(lease: SessionDeviceLease): number {
	const ms = lease.openedAt ? Date.parse(lease.openedAt) : Number.NaN;
	return Number.isNaN(ms) ? Number.MIN_SAFE_INTEGER : ms;
}

export type DeviceSummary = SessionDeviceLease["device"];

/** The machine's device support: whether it is on, its devices, and which sessions hold which. */
export type DeviceStatus = {
	/** False while the desktop app's Developer mode is off: devices are a Developer mode preview. */
	available: boolean;
	enabled: boolean;
	state: "off" | "installing" | "ready" | "error";
	error?: string;
	platforms: { platform: "ios" | "android"; available: boolean; reason?: string; phones?: boolean; canCreate?: boolean }[];
	/** `madeFor` is the session a device was made for. */
	devices: (DeviceSummary & { madeFor?: string })[];
	leases: { sessionId: string; device: { id: string } }[];
};

export async function getDeviceStatus(cfg: ServerConfig, init?: Pick<RequestInit, "signal">): Promise<DeviceStatus> {
	const res = await req(cfg, `${API}/devices`, init);
	return (await res.json()) as DeviceStatus;
}

/**
 * Whether device support is on, without platforms or the device list: the
 * daemon answers it without asking the device tools (most of a second). A
 * daemon from before the summary ignores it and sends the full status.
 */
export async function getDeviceSupport(cfg: ServerConfig, init?: Pick<RequestInit, "signal">): Promise<DeviceStatus> {
	const res = await req(cfg, `${API}/devices?summary=true`, init);
	return (await res.json()) as DeviceStatus;
}

/** The simulator or emulator this session holds, or null. */
export async function getSessionDevice(cfg: ServerConfig, id: string, init?: Pick<RequestInit, "signal">): Promise<SessionDeviceLease | null> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/device`, init);
	const data = await res.json();
	return (data?.lease ?? null) as SessionDeviceLease | null;
}

/** Every device the session holds; a daemon from before two per session reports its one. */
export async function getSessionDevices(cfg: ServerConfig, id: string, init?: Pick<RequestInit, "signal">): Promise<SessionDevices> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/device`, init);
	const data = await res.json();
	const lease = (data?.lease ?? null) as SessionDeviceLease | null;
	const leases = Array.isArray(data?.leases) ? (data.leases as SessionDeviceLease[]) : lease ? [lease] : [];
	return { lease, leases };
}

/** Leases (and boots, when it is off) a device for the session: a listed one, or one made for it (see `creatableDevices`). */
export async function openSessionDevice(cfg: ServerConfig, id: string, device: { deviceId: string; platform: "ios" | "android" } | { own: true; platform: "ios" | "android" }): Promise<SessionDeviceLease | null> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/device/open`, { method: "POST", body: JSON.stringify(device) }, DEVICE_OPEN_TIMEOUT_MS, { priority: "long" });
	const data = await res.json();
	return (data?.lease ?? null) as SessionDeviceLease | null;
}

/**
 * Releases the session's device; it keeps running unless `shutdown` powers it
 * off too. `platform` names which of two; it is sent only then, so a daemon
 * from before two devices per session never sees it.
 */
export async function closeSessionDevice(cfg: ServerConfig, id: string, options: { shutdown?: boolean; platform?: "ios" | "android" } = {}): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/device/close`, { method: "POST", body: JSON.stringify({ shutdown: Boolean(options.shutdown), ...(options.platform ? { platform: options.platform } : {}) }) });
}

/**
 * Presses a device button through the daemon's own driver. False when the
 * provider leaves that button to the input socket (the daemon answers 409
 * DEVICE_BUTTON_UNSUPPORTED), so the caller sends it there instead.
 */
export async function pressSessionDeviceButton(cfg: ServerConfig, id: string, button: "home" | "back" | "recents", platform?: "ios" | "android"): Promise<boolean> {
	try {
		await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/device/button`, { method: "POST", body: JSON.stringify(platform ? { button, platform } : { button }) });
		return true;
	} catch (cause) {
		if (cause instanceof ApiError && cause.code === "DEVICE_BUTTON_UNSUPPORTED") return false;
		throw cause;
	}
}

export type DeviceStreamQuality = "high" | "balanced" | "low";

/** Sets how much the session's device stream costs the link; the daemon resets it when the lease ends. */
export async function setSessionDeviceQuality(cfg: ServerConfig, id: string, quality: DeviceStreamQuality, platform?: "ios" | "android"): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/device/quality`, { method: "POST", body: JSON.stringify(platform ? { quality, platform } : { quality }) });
}

/** The daemon's route for a file in a session's artifact folder, each segment escaped. */
export function previewArtifactPath(sessionId: string, entry: string): string {
	return `${API}/sessions/${encodeURIComponent(sessionId)}/preview/artifacts/${entry.split("/").map(encodeURIComponent).join("/")}`;
}

export async function getPreview(cfg: ServerConfig, id: string): Promise<{ entry: string; url: string; authenticated: boolean } | null> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/preview`);
	const data = await res.json();
	const entry = typeof data?.entry === "string" ? data.entry.trim() : "";
	if (entry) {
		const path = data?.source === "artifact" ? previewArtifactPath(id, entry) : previewFilePath(id, entry);
		const url = `${httpBase(cfg)}${path}`;
		return { entry, url, authenticated: true };
	}
	const external = mobileReachablePreviewURL(typeof data?.previewUrl === "string" ? data.previewUrl : undefined, cfg.host);
	return external ? { entry: external.hostname, url: external.href, authenticated: false } : null;
}

// ---- Artifacts --------------------------------------------------------------

/** Full URL of one artifact's bytes, for a WebView or Image with auth headers. */
/** The URL a WebView loads one artifact from by itself, with the preview cookie (see artifactFilePath). */
export function artifactFileUrl(cfg: ServerConfig, sessionId: string, path: string): string | undefined {
	const route = artifactFilePath(sessionId, path);
	return route ? `${httpBase(cfg)}${route}` : undefined;
}

/**
 * An authenticated source for a native player or downloader: the preview-files
 * URL, which streams the file whatever its size and answers range requests,
 * with the Bearer header the native side sends on every request (a WebView
 * sends it only on the page load). `version` makes a rewritten file load again.
 */
export function artifactStreamSource(cfg: ServerConfig, sessionId: string, path: string, version?: string): { uri: string; headers: Record<string, string> } | undefined {
	const route = artifactFilePath(sessionId, path, { raw: true });
	if (!route) return undefined;
	return { uri: `${httpBase(cfg)}${route}${version ? `&v=${encodeURIComponent(version)}` : ""}`, headers: authHeaders(cfg) };
}

/** The first `bytes` of an artifact as text, to tell a large text file from a binary one. */
export async function getArtifactHead(cfg: ServerConfig, sessionId: string, path: string, bytes: number, init?: Pick<RequestInit, "signal">): Promise<string> {
	const route = artifactFilePath(sessionId, path, { raw: true });
	if (!route) throw new Error("This artifact's path can't be opened.");
	const res = await req(cfg, route, { ...init, headers: { Range: `bytes=0-${Math.max(0, bytes - 1)}` } });
	return res.text();
}

/**
 * An artifact's size, for a file the session does not list (whose size the list
 * would give): one byte is read, and the range response names the whole. An
 * empty file has no byte to send: the daemon answers it whole (200, length 0);
 * a server that refuses the range instead (416) is read as 0 bytes too.
 */
export async function getArtifactSize(cfg: ServerConfig, sessionId: string, path: string, init?: Pick<RequestInit, "signal">): Promise<number | undefined> {
	const route = artifactFilePath(sessionId, path, { raw: true });
	if (!route) return undefined;
	try {
		const res = await req(cfg, route, { ...init, headers: { Range: "bytes=0-0" } });
		if (res.status === 206) return contentRangeTotal(res.headers.get("content-range"));
		// No length (a chunked reply) is not "empty": the size is unknown, and the viewer falls back.
		const header = res.headers.get("content-length")?.trim();
		if (!header) return undefined;
		const length = Number(header);
		return Number.isInteger(length) && length >= 0 ? length : undefined;
	} catch (cause) {
		if (cause instanceof ApiError && cause.status === 416) return 0;
		throw cause;
	}
}

/**
 * The machine's stamp for an artifact (its ETag: size and modified time), which
 * changes whenever the file does: for a file the session does not list, whose
 * version the list would give. One byte is asked for, as getArtifactSize does.
 */
export async function getArtifactStamp(cfg: ServerConfig, sessionId: string, path: string, init?: Pick<RequestInit, "signal">): Promise<string | undefined> {
	const route = artifactFilePath(sessionId, path, { raw: true });
	if (!route) return undefined;
	try {
		const res = await req(cfg, route, { ...init, headers: { Range: "bytes=0-0" } });
		return res.headers.get("etag")?.trim() || undefined;
	} catch (cause) {
		if (cause instanceof ApiError && cause.status === 416) return undefined;
		throw cause;
	}
}

/** The URL the app reads one artifact's bytes from, with the Bearer header (see artifactFilesPath). */
export function artifactBytesUrl(cfg: ServerConfig, sessionId: string, path: string): string | undefined {
	const route = artifactFilesPath(sessionId, path);
	return route ? `${httpBase(cfg)}${route}` : undefined;
}

/**
 * An authenticated image source for one artifact file. `version` (its modified
 * time) busts the image cache when the agent rewrites the file. Pass it through
 * `imageSourceForPlatform` (lib/imageSource.ts): React Native's Android Image
 * forwards headers only for an array source.
 */
export function artifactImageSource(cfg: ServerConfig, sessionId: string, path: string, version?: string): { uri: string; headers: Record<string, string> } | undefined {
	const url = artifactBytesUrl(cfg, sessionId, path);
	if (!url) return undefined;
	return { uri: version ? `${url}?v=${encodeURIComponent(version)}` : url, headers: authHeaders(cfg) };
}

/**
 * What an image a markdown artifact names should load: a file of the artifact
 * folder (beside the document, or by its absolute path into the folder, as an
 * HTML page may name it), with the connection's credential, or a web image as
 * it is, with none. Undefined when it names neither. `versionOf` gives a
 * listed file's modified time, so a regenerated image is not served from the
 * image cache.
 */
export function artifactMarkdownImageSource(cfg: ServerConfig, sessionId: string, documentPath: string, url: string, versionOf?: (path: string) => string | undefined): { uri: string; headers?: Record<string, string> } | undefined {
	const trimmed = url.trim();
	if (/^(https?:|data:)/i.test(trimmed)) return { uri: trimmed };
	const path = resolveArtifactReference(documentPath, trimmed, sessionId);
	return path ? artifactImageSource(cfg, sessionId, path, versionOf?.(path)) : undefined;
}

/**
 * One artifact's contents as text. The caller decides whether it is really
 * text. A page is read raw from the preview route: the artifact-files route
 * would write AO's bootstrap into it.
 */
/** A text read stopped at its limit: the file is larger than the viewer loads. */
export class ArtifactTextTooLargeError extends Error {
	readonly code: string = "ARTIFACT_TEXT_TOO_LARGE_ERROR";
	constructor() {
		super("This file is too large to load as text.");
		this.name = "ArtifactTextTooLargeError";
	}
}

/**
 * An artifact's text, read only if it is at most `maxBytes`: the read asks for
 * one byte more than that (a range), so a file larger than the viewer loads
 * (even one that grew after its size was known) rejects with
 * ArtifactTextTooLargeError instead of being read whole.
 */
export async function getArtifactTextWithin(cfg: ServerConfig, sessionId: string, path: string, maxBytes: number, init?: Pick<RequestInit, "signal">): Promise<string> {
	const route = /\.html?$/i.test(path) ? artifactFilePath(sessionId, path, { raw: true }) : artifactFilesPath(sessionId, path);
	if (!route) throw new Error("This artifact's path can't be opened.");
	const res = await req(cfg, route, { ...init, headers: { Range: `bytes=0-${maxBytes}` } });
	const text = await res.text();
	const total = res.status === 206 ? contentRangeTotal(res.headers.get("content-range")) : undefined;
	// A server that ignores the range sends the whole file: its own length decides.
	const length = total ?? Number(res.headers.get("content-length") || new TextEncoder().encode(text).length);
	if (length > maxBytes) throw new ArtifactTextTooLargeError();
	return text;
}

export async function getArtifactText(cfg: ServerConfig, sessionId: string, path: string, init?: Pick<RequestInit, "signal">): Promise<string> {
	const route = /\.html?$/i.test(path) ? artifactFilePath(sessionId, path, { raw: true }) : artifactFilesPath(sessionId, path);
	if (!route) throw new Error("This artifact's path can't be opened.");
	const res = await req(cfg, route, init);
	return res.text();
}

/** An HTML artifact as a page, with AO's theme bootstrap written in (see artifactFilesPath). */
export async function getArtifactPage(cfg: ServerConfig, sessionId: string, path: string, init?: Pick<RequestInit, "signal">): Promise<string> {
	const route = artifactFilesPath(sessionId, path);
	if (!route) throw new Error("This artifact's path can't be opened.");
	const res = await req(cfg, route, init);
	return res.text();
}

/** Deletes one listed artifact file; returns the session with its refreshed list. */
export async function deleteArtifact(cfg: ServerConfig, sessionId: string, path: string): Promise<DashboardSession> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/artifact-files?path=${encodeURIComponent(path)}`, { method: "DELETE" });
	const data = await res.json();
	return mapSession(data?.session ?? data);
}

/**
 * A machine's artifact prepared for publishing (daemon: artifact-snapshots).
 * The daemon copied and hashed it, and for an HTML page the files it uses;
 * it uploads the parts the phone presigns. It never publishes: the phone
 * starts, presigns and finalizes the link with the person's Cloud sign-in.
 */
export type ArtifactSnapshot = {
	id: string;
	path: string;
	name: string;
	size: number;
	sha256: string;
	fingerprint: string;
	/** For an HTML page: the files it uses, by the path its link serves them at. */
	files: Array<{ path: string; artifactPath: string; size: number; sha256: string }>;
	skipped: Array<{ reference: string; reason: string }>;
	sentBytes: number;
	totalBytes: number;
	uploads: Array<{ file: string; partSize: number; parts: Array<{ partNumber: number; state: "pending" | "sending" | "done" | "failed"; etag?: string; error?: string }> }>;
};

/**
 * Copying and hashing a large file can take a while, but only a machine that
 * still answers is waited for: an unreachable one fails in seconds, as a
 * Setup's long request does.
 */
const SNAPSHOT_TIMEOUT_MS = 5 * 60_000;
const SNAPSHOT_LANE: RequestLaneOptions = { whileHostAnswers: true, priority: "long" };

function artifactSnapshotsPath(sessionId: string, id?: string): string {
	const base = `${API}/sessions/${encodeURIComponent(sessionId)}/artifact-snapshots`;
	return id ? `${base}/${encodeURIComponent(id)}` : base;
}

export async function prepareArtifactSnapshot(cfg: ServerConfig, sessionId: string, path: string, init?: Pick<RequestInit, "signal">): Promise<ArtifactSnapshot> {
	const res = await req(cfg, artifactSnapshotsPath(sessionId), { ...init, method: "POST", body: JSON.stringify({ path }) }, SNAPSHOT_TIMEOUT_MS, SNAPSHOT_LANE);
	return (await res.json()).snapshot as ArtifactSnapshot;
}

export async function getArtifactSnapshot(cfg: ServerConfig, sessionId: string, id: string, init?: Pick<RequestInit, "signal">): Promise<ArtifactSnapshot> {
	const res = await req(cfg, artifactSnapshotsPath(sessionId, id), init);
	return (await res.json()).snapshot as ArtifactSnapshot;
}

/** One file's part hashes, for the part size its upload was started with; `file` is "" for the published file. */
export async function artifactSnapshotPartHashes(cfg: ServerConfig, sessionId: string, id: string, file: string, partSize: number, init?: Pick<RequestInit, "signal">): Promise<Array<{ partNumber: number; sha256: string }>> {
	const res = await req(cfg, `${artifactSnapshotsPath(sessionId, id)}/part-hashes`, { ...init, method: "POST", body: JSON.stringify({ file, partSize }) }, SNAPSHOT_TIMEOUT_MS, SNAPSHOT_LANE);
	return (await res.json()).parts ?? [];
}

/** Hands the daemon presigned part URLs to send one file's parts to; it answers at once. */
export async function uploadArtifactSnapshot(cfg: ServerConfig, sessionId: string, id: string, file: string, parts: Array<{ partNumber: number; method: string; url: string; headers: Record<string, string>; size: number }>, init?: Pick<RequestInit, "signal">): Promise<ArtifactSnapshot> {
	const res = await req(cfg, `${artifactSnapshotsPath(sessionId, id)}/uploads`, { ...init, method: "POST", body: JSON.stringify({ file, parts }) });
	return (await res.json()).snapshot as ArtifactSnapshot;
}

export async function discardArtifactSnapshot(cfg: ServerConfig, sessionId: string, id: string): Promise<void> {
	await req(cfg, artifactSnapshotsPath(sessionId, id), { method: "DELETE" });
}

function artifactVersionsPath(sessionId: string): string {
	return `${API}/sessions/${encodeURIComponent(sessionId)}/artifact-versions`;
}

/** One file's kept versions, newest first; the first is current. Only reads. */
export async function listArtifactVersions(cfg: ServerConfig, sessionId: string, path: string, init?: Pick<RequestInit, "signal">): Promise<ArtifactVersionSummary[]> {
	return (await listArtifactVersionHistory(cfg, sessionId, path, init)).versions;
}

/** The versions, and whether this daemon keeps versions of media files too. */
export async function listArtifactVersionHistory(cfg: ServerConfig, sessionId: string, path: string, init?: Pick<RequestInit, "signal">): Promise<{ versions: ArtifactVersionSummary[]; media: boolean }> {
	const res = await req(cfg, `${artifactVersionsPath(sessionId)}?path=${encodeURIComponent(path)}`, init);
	return parseVersionHistory(await res.json());
}

/**
 * A kept version's bytes, for a media file's player or image, on a daemon that
 * keeps media versions: the preview route reads `artifactVersion`, as the
 * desktop's History preview loads it.
 */
export function artifactSavedVersionSource(cfg: ServerConfig, sessionId: string, path: string, version: number): { uri: string; headers: Record<string, string> } | undefined {
	const route = artifactFilePath(sessionId, path, { raw: true });
	if (!route) return undefined;
	return { uri: `${httpBase(cfg)}${route}&artifactVersion=${version}`, headers: authHeaders(cfg) };
}

/**
 * Records an edit of the file the daemon has not picked up yet, then lists the
 * file's versions like listArtifactVersions. The daemon waits for the file to
 * settle first, so this can take a couple of seconds.
 */
export async function syncArtifactVersions(cfg: ServerConfig, sessionId: string, path: string, init?: Pick<RequestInit, "signal">): Promise<ArtifactVersionSummary[]> {
	const res = await req(cfg, `${artifactVersionsPath(sessionId)}/sync`, { ...init, method: "POST", body: JSON.stringify({ path }) });
	const data = await res.json();
	return parseVersionSummaries(data?.versions);
}

/** One version's text. A saved version never changes. */
export async function getArtifactVersion(cfg: ServerConfig, sessionId: string, path: string, version: number, init?: Pick<RequestInit, "signal">): Promise<ArtifactVersion> {
	const res = await req(cfg, `${artifactVersionsPath(sessionId)}/${version}?path=${encodeURIComponent(path)}`, init);
	const parsed = parseVersion(await res.json());
	if (!parsed) throw new Error("This version couldn't be read.");
	return parsed;
}

/**
 * Rewrites the file with an earlier version. The content it replaces is kept
 * as a version first, so the restore itself can be undone.
 */
export async function restoreArtifactVersion(cfg: ServerConfig, sessionId: string, path: string, version: number): Promise<void> {
	await req(cfg, `${artifactVersionsPath(sessionId)}/restore`, { method: "POST", body: JSON.stringify({ path, version }) });
}

/** Rewrite host-loopback previews for the phone without ever forwarding AO auth. */
export function mobileReachablePreviewURL(raw: string | undefined, aoHost: string): URL | undefined {
	if (!raw) return undefined;
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		if (["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)) {
			const host = normalizeServerHost(aoHost);
			if (!host) return undefined;
			url.hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
		}
		return url;
	} catch {
		return undefined;
	}
}

// ---- Agent catalog ----------------------------------------------------------

export type AgentInfo = {
	id: string;
	label: string;
	authStatus?: "authorized" | "unauthorized" | "unknown" | "configured";
};

export type AgentCatalog = {
	supported: AgentInfo[];
	installed: AgentInfo[];
	authorized: AgentInfo[];
};

export type AgentModelInfo = {
	unavailableReason?: string;
	id: string;
	label: string;
	isDefault?: boolean;
	provider?: string;
	/** The effort levels this model takes, lowest first; absent for one that takes none. */
	efforts?: string[];
	defaultEffort?: string;
	/** The model can run on the provider's faster tier, so a new task may start in Fast mode. */
	supportsFast?: boolean;
};
export type AgentModelCatalog = {
	agentId: string;
	selectionMode: "catalog" | "text" | "mode";
	allowCustom: boolean;
	models: AgentModelInfo[];
	source: string;
	stale: boolean;
	fetchedAt: string;
	validatedAt?: string;
	refreshRecommended?: boolean;
	refreshState?: "idle" | "queued" | "refreshing" | "error";
	warning?: string;
	/** Cloud starts a session on the default row itself when none is sent. */
	cloudAppliesDefault?: boolean;
};

export type AOSettings = {
	defaultSessionMode: SessionMode;
	chatHarnesses: string[];
	/** Undefined for a machine from before Orchestrator V2. */
	orchestratorMode?: OrchestratorMode;
	/** What an orchestrator notifies about, on this machine. Undefined before V2. */
	orchestratorNotifications?: OrchestratorNotifications;
	/** The agent, model and effort Settings names as the machine's default; undefined where none is set. */
	standaloneDefault?: { agent: string; model?: string; effort?: string };
	/** Each agent's default permission mode from Settings, where one is set. */
	harnessPermissions?: Record<string, string>;
};

export type OrchestratorNotifications = { needsYou: boolean; routines: boolean };

export async function getSettings(cfg: ServerConfig): Promise<AOSettings> {
	const res = await req(cfg, `${API}/settings`);
	const data = await res.json();
	return {
		defaultSessionMode: data?.defaultSessionMode === "tui" ? "tui" : "chat",
		chatHarnesses: Array.isArray(data?.chatHarnesses) ? data.chatHarnesses.filter((value: unknown): value is string => typeof value === "string") : [],
		orchestratorMode: parseOrchestratorMode(data?.orchestratorMode),
		orchestratorNotifications: parseOrchestratorNotifications(data?.orchestratorNotifications),
		standaloneDefault: parseStandaloneDefault(data?.standaloneDefault),
		harnessPermissions: parseHarnessPermissions(data?.harnessDefaults),
	};
}

function parseHarnessPermissions(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== "object") return undefined;
	const entries = Object.entries(value as Record<string, { permissions?: unknown } | null>).flatMap(([agent, entry]) => (typeof entry?.permissions === "string" && entry.permissions ? [[agent, entry.permissions] as const] : []));
	return entries.length ? Object.fromEntries(entries) : undefined;
}

function parseStandaloneDefault(value: unknown): AOSettings["standaloneDefault"] {
	const raw = value as { agent?: unknown; model?: unknown; effort?: unknown } | null | undefined;
	if (typeof raw?.agent !== "string" || !raw.agent) return undefined;
	return { agent: raw.agent, ...(typeof raw.model === "string" && raw.model ? { model: raw.model } : {}), ...(typeof raw.effort === "string" && raw.effort ? { effort: raw.effort } : {}) };
}

function parseOrchestratorNotifications(value: unknown): OrchestratorNotifications | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as { needsYou?: unknown; routines?: unknown };
	return { needsYou: raw.needsYou !== false, routines: raw.routines === true };
}

/** Switches what this machine's orchestrators notify about; answers the saved choice. */
export async function setOrchestratorNotifications(cfg: ServerConfig, update: Partial<OrchestratorNotifications>): Promise<OrchestratorNotifications> {
	const res = await req(cfg, `${API}/settings/orchestrator-notifications`, { method: "PATCH", body: JSON.stringify(update) });
	const data = await res.json().catch(() => undefined);
	return parseOrchestratorNotifications(data?.orchestratorNotifications) ?? { needsYou: true, routines: false, ...update };
}

/**
 * The paired desktop's telemetry identity and opt-out. Older daemons without the
 * route answer 404 (ApiError); callers treat any failure as "no identity" and
 * keep the phone anonymous.
 */
export async function getTelemetryIdentity(cfg: ServerConfig): Promise<DesktopTelemetryIdentity> {
	const res = await req(cfg, `${API}/telemetry/identity`);
	const data = await res.json();
	const str = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
	return {
		distinctId: str(data?.distinctId),
		installId: str(data?.installId),
		cloudUserId: str(data?.cloudUserId),
		githubLogin: str(data?.githubLogin),
		optedOut: data?.optedOut === true,
		...(typeof data?.isSignedIn === "boolean" ? { isSignedIn: data.isSignedIn } : {}),
		...(typeof data?.lifetimeSessions === "number" ? { lifetimeSessions: data.lifetimeSessions } : {}),
		daemonVersion: str(data?.daemonVersion),
	};
}

export async function getAgents(cfg: ServerConfig): Promise<AgentCatalog> {
	const res = await req(cfg, `${API}/agents`);
	const data = await res.json();
	return {
		supported: Array.isArray(data?.supported) ? data.supported : [],
		installed: Array.isArray(data?.installed) ? data.installed : [],
		authorized: Array.isArray(data?.authorized) ? data.authorized : [],
	};
}

export async function refreshAgents(cfg: ServerConfig): Promise<AgentCatalog> {
	const res = await req(cfg, `${API}/agents/refresh`, { method: "POST" });
	const data = await res.json();
	return {
		supported: Array.isArray(data?.supported) ? data.supported : [],
		installed: Array.isArray(data?.installed) ? data.installed : [],
		authorized: Array.isArray(data?.authorized) ? data.authorized : [],
	};
}

// The daemon answers an agent it has never discovered with an empty catalog
// marked refreshing while discovery runs in the background, rather than making
// the picker wait. Re-read until the discovered list arrives.
const MODEL_CATALOG_REFRESH_POLL_MS = 1_500;

function pollDelay(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, MODEL_CATALOG_REFRESH_POLL_MS);
		signal?.addEventListener("abort", finish, { once: true });
		if (signal?.aborted) finish();
	});
}

/**
 * Loads an agent's model catalog, re-reading while the daemon is still
 * discovering it. There is no attempt cap: the daemon bounds discovery (a
 * readiness wait, then discovery's own timeout) and then saves a result, so a
 * cold load ends with models or an error. `signal` stops polling when the view
 * that asked closes.
 */
export async function getAgentModels(cfg: ServerConfig, agent: string, projectId?: string, signal?: AbortSignal): Promise<AgentModelCatalog> {
	const project = projectId ? `&projectId=${encodeURIComponent(projectId)}` : "";
	const path = `${API}/agents/${encodeURIComponent(agent)}/models?catalogOnly=true${project}`;
	for (;;) {
		const res = await req(cfg, path, { signal });
		const catalog = await res.json() as AgentModelCatalog;
		// Queued is discovery too: answering then hands back an empty list that
		// a menu would show as "default only", with nothing coming to replace it.
		const discovering = (catalog?.refreshState === "refreshing" || catalog?.refreshState === "queued") && !catalog.models?.length;
		if (!discovering || signal?.aborted) return catalog;
		await pollDelay(signal);
		if (signal?.aborted) return catalog;
	}
}

/**
 * The permission modes each agent's chat runs in, as the machine checked them
 * (desktop's useChatPermissionModes): what a switch to that agent can start
 * in. An agent whose check has not finished is left out.
 */
export async function getChatPermissionModes(cfg: ServerConfig, agents: readonly string[]): Promise<Map<string, ApprovalMode[]>> {
	const res = await req(cfg, `${API}/agents/chat/permission-modes?agents=${encodeURIComponent(agents.join(","))}`);
	const body = await res.json() as { agents?: { agent: string; modes: ApprovalMode[] }[] };
	return new Map((body.agents ?? []).map((entry) => [entry.agent, entry.modes]));
}

/**
 * The skills an agent offers in a project before any session of it runs, read
 * by the machine from the agent's own skill folders: the new task page's "/"
 * list. Without a project only the user's own skills come back. A machine on a
 * version without this route answers 404, which lists none.
 */
export async function getAgentSkills(cfg: ServerConfig, agent: string, projectId?: string): Promise<ChatSkill[]> {
	const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
	try {
		const res = await req(cfg, `${API}/agents/${encodeURIComponent(agent)}/skills${query}`);
		const body = await res.json() as { skills?: ChatSkill[] };
		return body.skills ?? [];
	} catch (cause) {
		if (cause instanceof ApiError && cause.status === 404) return [];
		throw cause;
	}
}

export async function refreshAgentModels(cfg: ServerConfig, agent: string, projectId?: string): Promise<AgentModelCatalog> {
	const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
	const res = await req(cfg, `${API}/agents/${encodeURIComponent(agent)}/models/refresh${query}`, { method: "POST" });
	return await res.json() as AgentModelCatalog;
}

// ---- Push notifications -----------------------------------------------------

// Register (idempotent upsert) this device's Expo push token with the daemon so
// its dispatcher can deliver OS push notifications. Keyed daemon-side by install ID.
export async function registerPushDevice(
	cfg: ServerConfig,
	device: {
		token: string;
		platform?: string;
		deviceName?: string;
		hostName?: string;
		onlyHost?: boolean;
		/** What this phone wants pushed from the machine; an older daemon ignores it. */
		notifications?: { enabled: boolean; mutedKinds: string[] };
	},
): Promise<void> {
	const installId = await getInstallId();
	await req(cfg, `${API}/push/devices`, {
		method: "POST",
		body: JSON.stringify({ ...device, installId }),
	}, undefined, { priority: "background" });
}

// Announce this device's identity to the daemon with no push token, so the
// desktop roster shows a paired phone the moment it connects — independent of
// notification permission. Posts to the same /push/devices route as
// registerPushDevice, just without a `token` field; the daemon upserts by
// installId, so a later registerForPush call attaches the token to this same
// row instead of creating a second one.
export async function announceDevice(
	cfg: ServerConfig,
	device: { installId: string; platform?: string; deviceName?: string },
): Promise<void> {
	await req(cfg, `${API}/push/devices`, {
		method: "POST",
		body: JSON.stringify(device),
	}, undefined, { priority: "background" });
}

// Unregister this device's push token (best-effort on disconnect/unpair). The
// token's [ ] brackets must be URL-encoded for the path segment.
export async function unregisterPushDevice(cfg: ServerConfig, token: string): Promise<void> {
	await req(cfg, `${API}/push/devices/${encodeURIComponent(token)}`, { method: "DELETE" });
}

// Tell a daemon this phone is no longer paired with it, so it drops the device
// from its roster entirely. Distinct from unregisterPushDevice, which only
// detaches the push token and leaves the phone listed as notifications-off —
// correct when the user switches notifications off, wrong when they disconnect,
// which would leave the old desktop showing a phone that has moved on.
//
// Prefers the install id and falls back to the token so the call still works
// from a build that predates install ids.
export async function unpairFromDaemon(cfg: ServerConfig, id: string): Promise<void> {
	await req(cfg, `${API}/push/pairings/${encodeURIComponent(id)}`, { method: "DELETE" }, DISCONNECT_REQUEST_TIMEOUT_MS);
}

// Mark a notification read (best-effort on notification tap) so unread counts
// stay consistent with the web dashboard.
export async function markNotificationRead(cfg: ServerConfig, id: string): Promise<void> {
	await req(cfg, `${API}/notifications/${encodeURIComponent(id)}`, {
		method: "PATCH",
		body: JSON.stringify({ status: "read" }),
	});
}

export async function clearNotification(cfg: ServerConfig, id: string): Promise<void> {
	try {
		await req(cfg, `${API}/notifications/${encodeURIComponent(id)}`, { method: "DELETE" });
	} catch (cause) {
		// Another client may have cleared the same row already.
		if (!(cause instanceof ApiError) || cause.status !== 404 || cause.code !== "NOTIFICATION_NOT_FOUND") throw cause;
	}
}

// Clears the machine's whole history, not just the rows the screen has loaded.
export async function clearAllNotifications(cfg: ServerConfig): Promise<void> {
	await req(cfg, `${API}/notifications`, { method: "DELETE" });
}

// ---- Notification history ---------------------------------------------------

export type NotificationType =
	| "needs_input"
	| "ready_to_merge"
	| "pr_merged"
	| "pr_closed_unmerged"
	| "review_completed"
	| "review_changes_requested"
	| "turn_finished"
	| "orchestrator_message";

export type NotificationRecord = {
	id: string;
	sessionId: string;
	projectId: string;
	prUrl: string;
	type: NotificationType | string;
	title: string;
	body: string;
	status: "unread" | "read" | string;
	createdAt: string;
};

export type NotificationPage = {
	notifications: NotificationRecord[];
	nextCursor?: string;
	unreadCount: number;
};

// History behind the Settings → Notifications row. Push only ever surfaces the
// notifications that arrive while the phone is reachable; this is the durable
// record the daemon keeps either way.
export async function getNotifications(
	cfg: ServerConfig,
	opts: { status?: "unread" | "all"; limit?: number; cursor?: string } = {},
	init?: Pick<RequestInit, "signal">,
): Promise<NotificationPage> {
	const qs = new URLSearchParams();
	if (opts.status) qs.set("status", opts.status);
	if (opts.limit) qs.set("limit", String(opts.limit));
	if (opts.cursor) qs.set("cursor", opts.cursor);
	const suffix = qs.toString() ? `?${qs}` : "";
	const res = await req(cfg, `${API}/notifications${suffix}`, init);
	const data = await res.json();
	return {
		notifications: Array.isArray(data?.notifications) ? data.notifications : [],
		nextCursor: typeof data?.nextCursor === "string" && data.nextCursor ? data.nextCursor : undefined,
		unreadCount: typeof data?.unreadCount === "number" ? data.unreadCount : 0,
	};
}

// With ids, only those rows are marked, so unread rows on pages the screen has
// not loaded yet stay unread. Without ids, every unread row on the machine is.
export async function markAllNotificationsRead(cfg: ServerConfig, ids?: string[]): Promise<void> {
	await req(cfg, `${API}/notifications/read-all`, {
		method: "POST",
		...(ids && ids.length > 0 ? { body: JSON.stringify({ ids }) } : {}),
	});
}

// ---- Pull request detail ----------------------------------------------------

// The rich per-PR view, from GET /sessions/{id}/pr. The board poll (GET
// /sessions) carries only PR *facts* — number, state, ci, review, mergeability —
// with no title, author, branches or diff stats, which is why the PR list can
// only show what a session already knows. This is the endpoint that has the
// rest, so it is fetched on demand when a PR is opened rather than on every
// 8s poll. Shape mirrors SessionPRSummary in
// backend/internal/httpd/controllers/dto.go.

export type { PRCheck, PRCheckStatus };
export type PRMergeQueueEntry = PRMergeQueueFacts;
export type PRFailingCheck = { name: string; status?: string; conclusion?: string; url?: string };
export type PRConflictFile = { path: string; url?: string };
export type PRReviewCommentLink = {
	url?: string;
	reviewId?: string;
	file?: string;
	line?: number;
	body?: string;
	autoInjectReview: boolean;
};

export type PRUnresolvedReviewer = {
	reviewerId: string;
	count: number;
	links: PRReviewCommentLink[];
	reviewUrl?: string;
	isBot?: boolean;
};

export type PRReviewEntry = {
	reviewerId: string;
	verdict: "none" | "approved" | "changes_requested" | "review_required";
	body?: string;
	reviewUrl?: string;
	submittedAt: string;
	isBot?: boolean;
	autoInjectReview: boolean;
};

/** A comment in a review thread, or a top-level PR comment. */
export type PRComment = { id: string; author: string; body: string; createdAt?: string | null; isBot: boolean; url?: string };
/** An inline review thread with its comments, oldest first. */
export type PRThread = { id: string; path?: string; line?: number; resolved: boolean; comments: PRComment[] };
export type PRRequestedReviewer = { login: string; isTeam?: boolean; avatarUrl?: string };

export type SessionPRSummary = {
	url: string;
	htmlUrl?: string;
	number: number;
	title: string;
	state: "draft" | "open" | "merged" | "closed";
	/** Which forge hosts it; the daemon always says, an older Cloud may not. */
	provider?: "github" | "gitlab";
	repo: string;
	author: string;
	/** The head commit the merge is fenced to, so a newer push is never merged unseen. */
	headSha?: string;
	sourceBranch: string;
	targetBranch: string;
	additions: number;
	deletions: number;
	changedFiles: number;
	ci: {
		state: "unknown" | "pending" | "passing" | "failing";
		failingChecks: PRFailingCheck[];
		/** Every check on the head commit, once details load; absent from Cloud, which lists only failures. */
		checks?: PRCheck[];
	};
	review: {
		decision: "none" | "approved" | "changes_requested" | "review_required";
		hasUnresolvedHumanComments: boolean;
		unresolvedBy: PRUnresolvedReviewer[];
		resolvedBy?: PRUnresolvedReviewer[];
		reviews?: PRReviewEntry[];
	};
	// The PR's details: read by the SCM observer for the open PRs it follows,
	// or on request (POST /prs/{n}/details). Empty until detailsObservedAt is set.
	detailsObservedAt?: string | null;
	/** Inline review threads with their replies. */
	threads?: PRThread[];
	/** The newest top-level comments, oldest first. */
	conversation?: PRComment[];
	requestedReviewers?: PRRequestedReviewer[];
	mergeability: {
		state: "unknown" | "mergeable" | "conflicting" | "blocked" | "unstable";
		reasons: string[];
		prUrl?: string;
		conflictFiles?: PRConflictFile[];
	};
	updatedAt?: string;
	/** Its place in the base branch's merge queue, while it waits there. */
	mergeQueue?: PRMergeQueueEntry | null;
	/** The base branch merges through a queue: merging adds the PR to it. */
	mergeQueueRequired?: boolean;
	/** The PR's body as the forge has it, markdown; cut short when descriptionTruncated. */
	description?: string;
	descriptionTruncated?: boolean;
	createdAt?: string;
	commitCount?: number;
};

export type PRMergeMethod = "squash" | "merge" | "rebase";

/**
 * Merges a session PR the way desktop does, fenced to the head commit on
 * screen: squash unless told otherwise. A PR whose repository needs a merge
 * queue joins it instead, and `queued` says so. allowNoChecks lets the daemon
 * merge a PR nothing checks, which the page only offers once it has settled.
 */
export async function mergeSessionPR(cfg: ServerConfig, pr: Pick<SessionPRSummary, "number" | "url" | "headSha">, options: { method?: PRMergeMethod } = {}): Promise<{ queued: boolean }> {
	if (!pr.headSha) throw new AoError("PR_HEAD_UNKNOWN", `PR #${pr.number} has no head commit yet; refresh and try again.`);
	const res = await req(cfg, `${API}/prs/${encodeURIComponent(String(pr.number))}/merge`, {
		method: "POST",
		body: JSON.stringify({ prUrl: pr.url, expectedHeadSha: pr.headSha, method: options.method ?? "squash", allowNoChecks: true }),
	});
	const data = await res.json().catch(() => undefined);
	return { queued: Boolean(data?.queue) };
}

export type PRStateAction = "close" | "reopen" | "ready" | "draft";

/** Closes, reopens, marks ready or converts to draft, as desktop's state menu does. */
/** The state the change left the PR in, as the daemon says: reopening a closed draft leaves a draft. */
export async function changePRState(cfg: ServerConfig, pr: { number: number; url: string }, action: PRStateAction): Promise<PRChangedState | undefined> {
	const res = await req(cfg, `${API}/prs/${encodeURIComponent(String(pr.number))}/state`, {
		method: "POST",
		body: JSON.stringify({ prUrl: pr.url, action }),
	});
	const state: unknown = (await res.json().catch(() => undefined))?.state;
	return state === "open" || state === "draft" || state === "closed" ? state : undefined;
}

export type PRChangedState = "open" | "draft" | "closed";

/** Takes the PR out of its base branch's merge queue. */
export async function dequeuePR(cfg: ServerConfig, pr: { number: number; url: string }): Promise<void> {
	await req(cfg, `${API}/prs/${encodeURIComponent(String(pr.number))}/dequeue`, {
		method: "POST",
		body: JSON.stringify({ prUrl: pr.url }),
	});
}

export async function getSessionPR(cfg: ServerConfig, sessionId: string): Promise<SessionPRSummary[]> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/pr`);
	const data = await res.json();
	return Array.isArray(data?.prs) ? data.prs : [];
}

// ---- AO review detail ------------------------------------------------------

export type ReviewRun = {
	id: string;
	reviewId: string;
	sessionId: string;
	batchId: string;
	harness: string;
	triggerSource: "manual" | "auto" | "agent";
	prUrl: string;
	targetSha: string;
	// The daemon's run states (backend/internal/domain/review.go). Cloud's
	// "complete" and "delivered" are read as "completed" (cloud/pullRequests.ts).
	status: "queued" | "launching" | "running" | "cancelling" | "completed" | "failed" | "cancelled" | "superseded";
	verdict: "" | "approved" | "changes_requested";
	body: string;
	githubReviewId: string;
	createdAt: string;
	/** When the daemon began launching the reviewer, then when the task reached it. */
	launchingAt?: string | null;
	startedAt?: string | null;
	deliveredAt?: string | null;
	autoInjectReview: boolean;
};

export type PRReviewState = {
	prUrl: string;
	prNumber: number;
	title: string;
	targetSha: string;
	status: "needs_review" | "running" | "up_to_date" | "changes_requested" | "ineligible";
	latestRun?: ReviewRun;
	previousRun?: ReviewRun;
};

export type ReviewerSurface = {
	mode: "chat" | "tui";
	reviewId: string;
	harness: string;
	handleId?: string;
	controllerError?: string;
};

export type SessionReviews = {
	reviewerHandleId: string;
	reviewerHarness?: string;
	reviewerActivityState?: "active" | "idle" | "waiting_input" | "blocked" | "exited";
	reviewerSurface?: ReviewerSurface;
	reviews: PRReviewState[];
	runs: ReviewRun[];
};

export type ReviewerAgentConfig = {
	effort?: string;
	mode?: string;
	model?: string;
	permissions?: string;
};

export async function getSessionReviews(cfg: ServerConfig, sessionId: string): Promise<SessionReviews> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/reviews`);
	const data = await res.json();
	return {
		reviewerHandleId: typeof data?.reviewerHandleId === "string" ? data.reviewerHandleId : "",
		reviewerHarness: typeof data?.reviewerHarness === "string" ? data.reviewerHarness : undefined,
		reviewerActivityState: data?.reviewerActivityState,
		reviewerSurface: data?.reviewerSurface,
		reviews: Array.isArray(data?.reviews) ? data.reviews : [],
		runs: Array.isArray(data?.runs) ? data.runs : [],
	};
}

export async function triggerSessionReview(cfg: ServerConfig, sessionId: string): Promise<SessionReviews & { created: boolean }> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/reviews/trigger`, { method: "POST" });
	const data = await res.json();
	return { ...mapSessionReviews(data), created: data?.created === true };
}

export async function cancelSessionReview(cfg: ServerConfig, sessionId: string): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/reviews/cancel`, { method: "POST" });
}

export async function restoreSessionReviewer(cfg: ServerConfig, sessionId: string): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/reviews/restore`, { method: "POST" });
}

export async function killSessionReviewer(cfg: ServerConfig, sessionId: string): Promise<SessionReviews> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/reviews/kill`, { method: "POST" });
	return mapSessionReviews(await res.json());
}

export async function switchSessionReviewer(
	cfg: ServerConfig,
	sessionId: string,
	harness?: string,
	agentConfig?: ReviewerAgentConfig,
): Promise<SessionReviews> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/reviews/switch`, {
		method: "POST",
		body: JSON.stringify({
			...(harness ? { harness } : {}),
			...(agentConfig ? { agentConfig } : {}),
		}),
	});
	return mapSessionReviews(await res.json());
}

function mapSessionReviews(data: any): SessionReviews {
	return {
		reviewerHandleId: typeof data?.reviewerHandleId === "string" ? data.reviewerHandleId : "",
		reviewerHarness: typeof data?.reviewerHarness === "string" ? data.reviewerHarness : undefined,
		reviewerActivityState: data?.reviewerActivityState,
		reviewerSurface: data?.reviewerSurface,
		reviews: Array.isArray(data?.reviews) ? data.reviews : [],
		runs: Array.isArray(data?.runs) ? data.runs : [],
	};
}

export async function requestSessionRereview(
	cfg: ServerConfig,
	sessionId: string,
	pullRequestUrl: string,
	reviewerId: string,
): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/reviews/rerequest`, {
		method: "POST",
		body: JSON.stringify({ pullRequestUrl, reviewerId }),
	});
}

export async function resolveSessionReviewComment(
	cfg: ServerConfig,
	sessionId: string,
	pullRequestUrl: string,
	commentUrl: string,
): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/reviews/comments/resolve`, {
		method: "POST",
		body: JSON.stringify({ pullRequestUrl, commentUrl }),
	});
}

/**
 * Posts a reply on the provider as the machine's signed-in GitHub account:
 * into a review thread when `threadId` is set, else a top-level PR comment.
 */
export async function postPRComment(
	cfg: ServerConfig,
	pr: { number: number; url: string },
	body: string,
	threadId?: string,
): Promise<void> {
	await req(cfg, `${API}/prs/${encodeURIComponent(String(pr.number))}/comments`, {
		method: "POST",
		body: JSON.stringify({ prUrl: pr.url, body, ...(threadId ? { threadId } : {}) }),
	});
}

/**
 * Asks the daemon to read a PR's details (threads, top-level comments,
 * requested reviewers) when none are stored. The SCM observer reads them only
 * for the open PRs it follows; the next GET /sessions/{id}/pr carries them.
 */
export async function loadPRDetails(cfg: ServerConfig, pr: { number: number; url: string }): Promise<void> {
	await req(cfg, `${API}/prs/${encodeURIComponent(String(pr.number))}/details`, {
		method: "POST",
		body: JSON.stringify({ prUrl: pr.url }),
	});
}

// ---- Writes / actions -------------------------------------------------------

export async function killSession(cfg: ServerConfig, id: string): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/kill`, { method: "POST" });
}

/** Rename the worker shown on the board without changing its conversation history. */
export async function renameSession(cfg: ServerConfig, id: string, displayName: string): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}`, {
		method: "PATCH",
		body: JSON.stringify({ displayName }),
	});
}

export async function pinSession(cfg: ServerConfig, id: string): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/pin`, { method: "POST" });
}

export async function unpinSession(cfg: ServerConfig, id: string): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/pin`, { method: "DELETE" });
}

/** Reads a session up to the reply the app showed; a newer reply stays unread. */
export async function markSessionRead(cfg: ServerConfig, id: string, upTo: string): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/read`, { method: "POST", body: JSON.stringify({ upTo }) });
}

/** Marks a session's last reply unread again. */
export async function markSessionUnread(cfg: ServerConfig, id: string): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/read`, { method: "POST", body: JSON.stringify({ unread: true }) });
}

/** Automatically launch a review whenever this session's PR head changes. */
export async function setSessionAutoReview(cfg: ServerConfig, id: string, enabled: boolean): Promise<DashboardSession> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/auto-review`, {
		method: "PUT",
		body: JSON.stringify({ enabled }),
	});
	const data = await res.json();
	return mapSession(data?.session ?? data);
}

/** Automatically send completed AO and GitHub review feedback to the worker. */
export async function setSessionAutoInjectReview(cfg: ServerConfig, id: string, autoInjectReview: boolean): Promise<DashboardSession> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/auto-inject-review`, {
		method: "PATCH",
		body: JSON.stringify({ autoInjectReview }),
	});
	const data = await res.json();
	return mapSession(data?.session ?? data);
}

/** Automatically send failing CI checks to the worker. */
export async function setSessionAutoInjectCI(cfg: ServerConfig, id: string, autoInjectCI: boolean): Promise<DashboardSession> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/auto-inject-ci`, {
		method: "PATCH",
		body: JSON.stringify({ autoInjectCI }),
	});
	const data = await res.json();
	return mapSession(data?.session ?? data);
}

// Restore and resume ask for an end state: this session live, this agent
// running. Every screen that offers them may be showing a board a poll behind,
// and the daemon runs one such operation per session at a time, so:
//  - a second request for a session joins the one already in flight instead of
//    racing it into the daemon's "operation in progress" or "not restorable";
//  - the daemon saying the end state already holds is success, not an error.
const recoveriesInFlight = new Map<string, Promise<void>>();

function recoverOnce(cfg: ServerConfig, kind: "restore" | "resume", id: string, run: () => Promise<void>): Promise<void> {
	// Scoped to the endpoint as well as the machine: once the app moves to a
	// working route, a request still stuck on the old one must not hold the
	// new call hostage until its Setup-length timeout.
	const key = `${kind}\n${cfg.hostId ?? ""}\n${httpBase(cfg)}\n${id}`;
	const pending = recoveriesInFlight.get(key);
	if (pending) return pending;
	const recovery = run().finally(() => recoveriesInFlight.delete(key));
	recoveriesInFlight.set(key, recovery);
	return recovery;
}

function alreadyThere(error: unknown, code: string): boolean {
	return error instanceof ApiError && error.status === 409 && error.code === code;
}

/** Bring a terminated session back. Resolves when the session is live, including when it already was. */
export function restoreSession(cfg: ServerConfig, id: string): Promise<void> {
	return recoverOnce(cfg, "restore", id, async () => {
		try {
			await setupReq(cfg, `${API}/sessions/${encodeURIComponent(id)}/restore`, { method: "POST" });
		} catch (error) {
			// The daemon refuses only a session that is not terminated, i.e. live.
			if (!alreadyThere(error, "SESSION_NOT_RESTORABLE")) throw error;
		}
	});
}

/**
 * Restart a stopped agent/controller without restoring a terminated AO session.
 * Resolves when the agent is running, including when it already was.
 */
export function resumeSessionAgent(cfg: ServerConfig, id: string): Promise<void> {
	return recoverOnce(cfg, "resume", id, async () => {
		try {
			// The first open of an imported chat runs Setup inside this request.
			await setupReq(cfg, `${API}/sessions/${encodeURIComponent(id)}/resume-agent`, { method: "POST" });
		} catch (error) {
			if (!alreadyThere(error, "AGENT_NOT_EXITED")) throw error;
			// The daemon says the agent has not exited. That is done only if the
			// session it now reports is not stopped; one it still reports as
			// exited or errored keeps the refusal, so the user is not left with a
			// silent no-op and a Resume that does nothing.
			const current = await getSession(cfg, id).catch(() => null);
			if (!current || current.status === "exited" || current.status === "errored") throw error;
		}
	});
}

/**
 * Without `userAuthored`, the daemon treats the text as AO coordination (an
 * `ao send` from another session) and types it into the agent wrapped in an
 * `<ao-session-delivery>` envelope. Anything the user chose to send (typed text,
 * or a review they forwarded) must set it, the way desktop does, so the agent
 * sees it as a plain user prompt.
 */
export async function sendMessage(cfg: ServerConfig, id: string, message: string, options?: { userAuthored?: boolean }): Promise<void> {
	await req(cfg, `${API}/sessions/${encodeURIComponent(id)}/send`, {
		method: "POST",
		body: JSON.stringify(options?.userAuthored ? { message, userAuthored: true } : { message }),
	});
}

export async function spawnSession(
	cfg: ServerConfig,
	opts: { projectId?: string; prompt?: string; issueId?: string; harness?: string; model?: string; effort?: string; fastMode?: boolean; approvalMode?: ApprovalMode; mode?: SessionMode; attachments?: SpawnAttachmentInput[]; clientRequestId?: string; accountId?: string },
): Promise<DashboardSession> {
	const res = await setupReq(cfg, `${API}/sessions`, {
		method: "POST",
		headers: opts.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
		body: JSON.stringify({
			projectId: opts.projectId,
			prompt: opts.prompt,
			issueId: opts.issueId,
			// The daemon needs an agent harness unless the project configures a
			// default worker.agent; the spawn screen lets the user pick one.
			harness: opts.harness || undefined,
			model: opts.model || undefined,
			effort: opts.effort || undefined,
			// Sent only when on, as desktop sends it: the daemon refuses Fast mode
			// for a model without a faster tier, and off is the default anyway.
			fastMode: opts.fastMode || undefined,
			accountId: opts.accountId || undefined,
			// Omitted keeps the project's policy (Auto when it names none).
			approvalMode: opts.approvalMode || undefined,
			// Mobile is Chat-first. Callers may deliberately request TUI for a harness
			// that cannot expose a structured controller, but omission must never make
			// the phone depend on a desktop preference it cannot see.
			mode: opts.mode ?? "chat",
			kind: "worker",
			attachments: daemonAttachments(opts.attachments),
			clientRequestId: opts.clientRequestId,
		}),
	});
	const data = await res.json();
	return mapSession(data?.session ?? data);
}

export type SpawnAttachmentInput = {
	mimeType: string;
	data: string;
	/** The picked file's name. Orchestrator Cloud keeps it; a machine names the file from its type, so it is not sent there. */
	name?: string;
};

/** A task's files as a machine takes them: type and bytes only. */
function daemonAttachments(attachments: readonly SpawnAttachmentInput[] | undefined): { mimeType: string; data: string }[] | undefined {
	return attachments?.length ? attachments.map(({ mimeType, data }) => ({ mimeType, data })) : undefined;
}

export async function getSession(cfg: ServerConfig, id: string): Promise<DashboardSession> {
	const res = await req(cfg, `${API}/sessions/${encodeURIComponent(id)}`);
	const data = await res.json();
	return mapSession(data?.session ?? data);
}

export async function delegateTask(
	cfg: ServerConfig,
	opts: { projectId: string; brief: string; agent?: string; model?: string; effort?: string; fastMode?: boolean; approvalMode?: ApprovalMode; mode: SessionMode; attachments?: SpawnAttachmentInput[]; clientRequestId?: string; accountId?: string },
): Promise<DashboardSession> {
	const res = await setupReq(cfg, `${API}/orchestrators/delegate`, {
		method: "POST",
		headers: opts.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
		body: JSON.stringify({
			projectId: opts.projectId,
			brief: opts.brief,
			agent: opts.agent || undefined,
			model: opts.model || undefined,
			effort: opts.effort || undefined,
			// Only when on, as spawnSession sends it.
			fastMode: opts.fastMode || undefined,
			accountId: opts.accountId || undefined,
			approvalMode: opts.approvalMode || undefined,
			mode: opts.mode,
			attachments: daemonAttachments(opts.attachments),
			clientRequestId: opts.clientRequestId,
		}),
	});
	const data = await res.json();
	if (!data?.workerId) throw new Error("Your machine didn't return the new worker. Refresh the board to check whether it started.");
	return getSession(cfg, data.workerId);
}

/**
 * Without `mode` the daemon starts the orchestrator in Chat and falls back to
 * Terminal UI by itself when this harness or installation cannot run Chat (no
 * Chat driver, missing adapter, not signed in). Naming Chat turns that fallback
 * off and refuses instead, so only an explicit choice (the Terminal UI retry)
 * is sent. Every daemon the app supports applies this precedence.
 */
export async function launchOrchestrator(
	cfg: ServerConfig,
	projectId: string,
	clean = false,
	mode?: SessionMode,
): Promise<OrchestratorLink> {
	const res = await setupReq(cfg, `${API}/orchestrators`, {
		method: "POST",
		body: JSON.stringify({ projectId, clean, ...(mode ? { mode } : {}) }),
	});
	const data = await res.json();
	const o = data?.orchestrator ?? {};
	return {
		id: o.id,
		projectId: o.projectId ?? projectId,
		projectName: o.projectName ?? projectId,
		// Legacy mobile presentation field: here this means "the orchestrator is
		// active", not that a Chat session owns a terminal.
		hasRuntime: true,
		isTerminal: false,
		// The daemon's reply names no mode; the next board refresh carries the one it chose.
		mode: o.mode === "tui" ? "tui" : o.mode === "chat" ? "chat" : mode ?? "chat",
	};
}

/** Gets a V2 project orchestrator's home session into Chat: one step, asked again until it answers ready. */
export async function ensureOrchestratorChat(cfg: ServerConfig, projectId: string): Promise<EnsureChatAnswer> {
	const res = await setupReq(cfg, `${API}/projects/${encodeURIComponent(projectId)}/orchestrator/ensure-chat`, { method: "POST", body: "{}" });
	return parseEnsureChat(await res.json());
}

/** What a new orchestrator is made with: its name, look token ("violet.listener"), objective and the agent it runs. */
export type NewOrchestratorInput = { name: string; color: string; objective?: string; objectiveTemplate?: string; agent?: { id: string; model?: string; mode?: string; effort?: string } };

/**
 * Creates a V2 orchestrator on a machine: a project in a folder Orchestrator
 * owns, with no repos yet, its identity already set up. Answers its project id.
 */
export async function createOrchestratorProject(cfg: ServerConfig, input: NewOrchestratorInput): Promise<string> {
	const name = input.name.trim();
	const objective = input.objective?.trim();
	const orchestrator = input.agent ? orchestratorRole(input.agent) : undefined;
	const create = (template: { objectiveTemplate?: string }) => setupReq(cfg, `${API}/projects`, {
		method: "POST",
		body: JSON.stringify({
			path: "",
			name,
			repos: [],
			config: { identity: { name, color: input.color, setUp: true, ...(objective ? { objective, ...template } : {}) }, ...(orchestrator ? { orchestrator } : {}) },
		}),
	});
	const template = input.objectiveTemplate ? { objectiveTemplate: input.objectiveTemplate } : {};
	const res = await create(template).catch((cause: unknown) => {
		// A machine on an older version refuses the template field before making anything; it still takes the objective.
		if (!objective || !input.objectiveTemplate || !(cause instanceof ApiError) || cause.code !== "INVALID_JSON") throw cause;
		return create({});
	});
	const data = (await res.json()) as { project?: { id?: unknown } };
	if (typeof data.project?.id !== "string") throw new AoError("ORCHESTRATOR_CREATE_NO_ID", "The machine didn't say which orchestrator it made.");
	return data.project.id;
}

function orchestratorRole(agent: NonNullable<NewOrchestratorInput["agent"]>) {
	return { agent: agent.id, agentConfig: { ...(agent.model ? { model: agent.model } : {}), ...(agent.mode ? { mode: agent.mode } : {}), ...(agent.effort ? { effort: agent.effort } : {}) } };
}

/** Sets the agent an orchestrator runs, or its machine's default when none. */
export async function setOrchestratorAgent(cfg: ServerConfig, projectId: string, agent: NewOrchestratorInput["agent"]): Promise<void> {
	const path = `${API}/projects/${encodeURIComponent(projectId)}`;
	const { project } = (await (await req(cfg, path)).json()) as { project?: { config?: Record<string, unknown>; configRevision?: string } };
	const { orchestrator: _previous, ...config } = project?.config ?? {};
	await req(cfg, `${path}/config`, {
		method: "PUT",
		body: JSON.stringify({ config: agent ? { ...config, orchestrator: orchestratorRole(agent) } : config, ...(project?.configRevision ? { baseRevision: project.configRevision } : {}) }),
	});
}

/** Changes any of an orchestrator's name, look, objective, its template and rules. */
/** Saves the identity; resolves to the identity the machine stored, or undefined when its answer names none. */
export async function setOrchestratorIdentity(cfg: ServerConfig, projectId: string, body: { name?: string; color?: string; objective?: string; objectiveTemplate?: string; objectiveRules?: string; setUp?: boolean }): Promise<OrchestratorIdentity | undefined> {
	const path = `${API}/projects/${encodeURIComponent(projectId)}/identity`;
	let res: Response;
	try {
		res = await req(cfg, path, { method: "PATCH", body: JSON.stringify(body) });
	} catch (cause) {
		// A daemon from before objectiveTemplate refuses the field; the objective still saves without it.
		if (body.objectiveTemplate === undefined || !(cause instanceof ApiError) || cause.code !== "INVALID_JSON") throw cause;
		const { objectiveTemplate: _template, ...rest } = body;
		res = await req(cfg, path, { method: "PATCH", body: JSON.stringify(rest) });
	}
	const answer = await res.json().catch(() => undefined) as { project?: { identity?: unknown } } | undefined;
	return parseOrchestratorIdentity(answer?.project?.identity);
}

const MAX_REPO_NAME_ATTEMPTS = 50;
/** The daemon's limit on a repo's name. */
const MAX_REPO_NAME_LENGTH = 64;

/**
 * Adds a folder on the machine to a project; one already in it is not an error.
 * A taken name is tried again as name-2, as the desktop does: the daemon checks
 * names first, so only a free one shows that the folder itself is already there.
 */
export async function addProjectRepo(cfg: ServerConfig, projectId: string, path: string): Promise<void> {
	const base = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
	for (let attempt = 1; ; attempt += 1) {
		const suffix = `-${attempt}`;
		const body = attempt === 1 ? { path } : { path, name: `${base.slice(0, MAX_REPO_NAME_LENGTH - suffix.length)}${suffix}` };
		try {
			await setupReq(cfg, `${API}/projects/${encodeURIComponent(projectId)}/repos`, { method: "POST", body: JSON.stringify(body) });
			return;
		} catch (cause) {
			const code = cause instanceof ApiError ? cause.code : undefined;
			if (code === "PROJECT_REPO_ALREADY_ADDED") return;
			if (code !== "PROJECT_REPO_NAME_TAKEN" || attempt >= MAX_REPO_NAME_ATTEMPTS) throw cause;
		}
	}
}

/** A repo an orchestrator's agents work in. One that came with its folder can't be removed. */
export type ProjectRepo = { name: string; path?: string; fixed: boolean };

export async function listProjectRepos(cfg: ServerConfig, projectId: string): Promise<ProjectRepo[]> {
	const res = await req(cfg, `${API}/projects/${encodeURIComponent(projectId)}/repos`);
	const data = (await res.json()) as { repos?: { name: string; sourcePath?: string; relativePath?: string; origin?: string }[] };
	return (data.repos ?? []).map((repo) => ({ name: repo.name, path: repo.sourcePath || repo.relativePath, fixed: repo.origin !== "added" }));
}

export async function removeProjectRepo(cfg: ServerConfig, projectId: string, name: string): Promise<void> {
	await setupReq(cfg, `${API}/projects/${encodeURIComponent(projectId)}/repos/${encodeURIComponent(name)}`, { method: "DELETE" });
}

/** Work an orchestrator does on a schedule. */
export type OrchestratorRoutine = { id: string; name: string; scheduleText: string; paused: boolean; lastResult?: string };

/** The routines a user gave it, without those Orchestrator runs for its objective. A machine too old for routines lists none. */
export async function listProjectRoutines(cfg: ServerConfig, projectId: string): Promise<OrchestratorRoutine[]> {
	try {
		const res = await req(cfg, `${API}/projects/${encodeURIComponent(projectId)}/routines`);
		const { routines = [] } = (await res.json()) as { routines?: (OrchestratorRoutine & { objectiveManaged?: boolean })[] };
		return routines.filter((routine) => !routine.objectiveManaged);
	} catch (cause) {
		if (cause instanceof ApiError && (cause.status === 404 || cause.status === 501)) return [];
		throw cause;
	}
}

export async function setRoutinePaused(cfg: ServerConfig, projectId: string, routineId: string, paused: boolean): Promise<void> {
	await req(cfg, `${API}/projects/${encodeURIComponent(projectId)}/routines/${encodeURIComponent(routineId)}/pause`, { method: "POST", body: JSON.stringify({ paused }) });
}

type FollowUpRow = { id: string; kind: string; targetKind: FollowUp["target"]; targetSessionId?: string; event?: string; state?: string; relatedRef?: string; instruction: string; status: FollowUp["status"]; dueAt?: string; createdTurnId?: string; firedTurnId?: string };

/** The reminders and watches an orchestrator set up. A machine too old for them lists none. */
export async function listFollowUps(cfg: ServerConfig, projectId: string): Promise<FollowUp[]> {
	try {
		const res = await req(cfg, `${API}/projects/${encodeURIComponent(projectId)}/follow-ups`);
		const { followUps } = (await res.json()) as { followUps?: FollowUpRow[] | null };
		return (followUps ?? []).map(({ id, kind, targetKind, targetSessionId, event, state, relatedRef, instruction, status, dueAt, createdTurnId, firedTurnId }) => ({
			id, kind: kind === "event_watch" ? "event_watch" : "timer", target: targetKind, workerSessionId: targetSessionId, event: event || state,
			...(targetKind === "pr" ? { pr: relatedRef } : {}), instruction, status, dueAt, createdTurnId, firedTurnId,
		}));
	} catch (cause) {
		if (cause instanceof ApiError && (cause.status === 404 || cause.status === 501)) return [];
		throw cause;
	}
}

export async function cancelFollowUp(cfg: ServerConfig, projectId: string, followUpId: string): Promise<void> {
	await req(cfg, `${API}/projects/${encodeURIComponent(projectId)}/follow-ups/${encodeURIComponent(followUpId)}/cancel`, { method: "POST" });
}

export async function mergePR(cfg: ServerConfig, pr: DashboardPR): Promise<void> {
	await req(cfg, `${API}/prs/${pr.number}/merge`, { method: "POST" });
}

// Quick reachability probe for the Settings "Test connection" button.
export async function pingServer(cfg: ServerConfig): Promise<number> {
	const res = await req(cfg, `${API}/sessions`);
	const data = await res.json();
	return Array.isArray(data?.sessions) ? data.sessions.length : 0;
}

// ---- Derived helpers --------------------------------------------------------

// Derived status helpers live in sessionStatus.ts so pure modules can import
// them; re-exported here because call sites reach for them via api.
export { attentionOf, isTerminalStatus, sessionTitle } from "./sessionStatus";

import type { DashboardSession, OrchestratorLink, SessionMode } from "../api";
import { cloudAgentLabel, cloudTaskTitle, defaultCloudAgent } from "./agents";
import { attachmentSizeLabel, base64Bytes, cloudAttachmentLimit, MAX_CLOUD_ATTACHMENTS, uploadCloudSource, type CloudUploadDeps } from "./attachments";
import { collectPages, type CloudClient } from "./client";
import { CloudAuthError, CloudError, cloudErrorMessage, PLAN_REFUSAL_CODES } from "./errors";
import { cloudOrchestratorLink, cloudSessionRow, cloudStandaloneAgentRow } from "./mapping";
import { rememberStartApproval } from "./turnSettings";
import type { CloudApprovalMode, CloudOrganization, CloudProject, CloudProviderConnection, CloudSession, CreateCloudSessionInput, CreateCloudStandaloneAgentInput } from "./types";

// The store's board actions (spawn, archive, restore, launch an orchestrator…)
// for rows that live in Orchestrator Cloud. The store calls these when an action's host
// is CLOUD_HOST_ID, so the Workers board, the Projects tab and the spawn sheet
// drive cloud sessions through the same handlers they use for a machine.

export type CloudActionContext = {
	client: CloudClient;
	org: CloudOrganization | null;
	projects: readonly CloudProject[];
	connections: readonly CloudProviderConnection[];
	chatHarnesses: readonly string[];
	/** The listed sessions, so a pin moves its row before the server answers. */
	sessions?: readonly CloudSession[];
	upsertSession(session: CloudSession): void;
	refreshSessions(): Promise<void>;
	/** Lists a standalone agent's own project at once, so its session reads as standalone from the first frame. */
	upsertProject?(project: CloudProject): void;
	/** The list writes for a request starting now, which drop an answer that lands after the account or organization changed. */
	scoped?(): Pick<CloudActionContext, "upsertSession" | "upsertProject">;
	/** What a task started with files needs from the phone: hashing, a lasting attempt store, foreground waits. */
	files?: CloudFileStartDeps;
};

/**
 * The board's screens describe a failure with userFacingError, which reads any
 * HTTP status as the paired machine answering ("re-scan the pairing code").
 * A control-plane failure is not that, so it leaves here as plain words.
 */
async function inCloudWords<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (cause) {
		if (cause instanceof CloudError) throw Object.assign(new Error(cloudErrorMessage(cause)), { cloudCode: cause.code, cause });
		throw cause;
	}
}

/** What retitling or pinning a session needs: the screen's cloud state is enough. */
type SessionEditContext = Pick<CloudActionContext, "client" | "org" | "sessions" | "upsertSession" | "refreshSessions">;

function orgOf(context: Pick<CloudActionContext, "org">): string {
	if (!context.org) throw new Error("Sign in to Orchestrator Cloud first.");
	return context.org.id;
}

export type CloudSpawnRequest = {
	projectId?: string;
	/** A standalone agent: no project; the control plane makes one of its own. */
	standalone?: boolean;
	prompt?: string;
	harness?: string;
	model?: string;
	/** The model's effort level; omitted runs the model's default. */
	effort?: string;
	/** The opening turn's approval mode; omitted lets the worker derive it. */
	approvalMode?: CloudApprovalMode;
	mode?: SessionMode;
	/** Files the task starts with, as the spawn page holds them (base64 bytes). */
	attachments?: readonly CloudSpawnFile[];
	clientRequestId?: string;
	/** Told as each of the task's files goes up. */
	onProgress?: (progress: CloudFileStartProgress) => void;
};

/** A file a new Cloud task starts with: its name, its type, and its bytes as base64. */
export type CloudSpawnFile = { name?: string; mimeType: string; data: string };

/**
 * Start a cloud worker the way the desktop's task composer does: the prompt's
 * first line names it, Chat where the harness supports it. A retry with the
 * same request id is the same request (Idempotency-Key), so a dropped response
 * never starts a second sandbox.
 */
export function spawnCloudWorker(context: CloudActionContext, request: CloudSpawnRequest): Promise<DashboardSession> {
	return inCloudWords(() => spawnWorker(context, request));
}

async function spawnWorker(context: CloudActionContext, request: CloudSpawnRequest): Promise<DashboardSession> {
	const orgId = orgOf(context);
	// Taken before the create goes out: its answer is listed only while this
	// account and organization are still the ones shown.
	const writes = context.scoped?.() ?? context;
	if (!request.standalone && !request.projectId) throw new Error("Pick a cloud project first.");
	// A standalone agent has no project whose worker settings name an agent.
	const projectAgent = request.standalone ? undefined : context.projects.find((item) => item.id === request.projectId)?.config?.worker?.agent;
	const harness = request.harness || defaultCloudAgent(context.connections, projectAgent);
	if (!harness) throw new Error("Connect a coding agent to Orchestrator Cloud first (Settings → Coding agents).");
	const prompt = request.prompt?.trim() ?? "";
	const wantsChat = (request.mode ?? "chat") === "chat" && context.chatHarnesses.includes(harness);
	const body: CreateCloudStandaloneAgentInput = {
		harness,
		// With files and no prompt, the first file names the task.
		displayName: cloudTaskTitle(prompt, request.attachments?.[0]?.name || cloudAgentLabel(harness)),
		prompt,
		...(request.model ? { model: request.model } : {}),
		...(request.effort ? { reasoningEffort: request.effort } : {}),
		// The approval mode governs a chat turn; a terminal session has none to run.
		...(request.approvalMode && wantsChat ? { approvalMode: request.approvalMode } : {}),
		interfaceMode: wantsChat ? "chat" : "tui",
	};
	// The sheet's request id makes a retried tap the same request; the client mints one otherwise.
	const key = request.clientRequestId;
	const files = request.attachments ?? [];
	if (files.length > 0) {
		const start = { files, wantsChat, harness, key, onProgress: request.onProgress };
		if (request.standalone) {
			const created = await startChatWithFiles(context, orgId, body, start, (input, idempotencyKey) => context.client.createStandaloneAgent(orgId, input, idempotencyKey));
			await rememberStartApproval({ ...created.session, orgId }, body.approvalMode);
			writes.upsertProject?.(created.project);
			writes.upsertSession(created.session);
			void context.refreshSessions();
			return cloudStandaloneAgentRow(created.session);
		}
		const input: CreateCloudSessionInput = { projectId: request.projectId ?? "", kind: "worker", ...body };
		const created = await startChatWithFiles(context, orgId, input, start, (next, idempotencyKey) => context.client.createSession(orgId, next, idempotencyKey));
		await rememberStartApproval({ ...created.session, orgId }, body.approvalMode);
		writes.upsertSession(created.session);
		void context.refreshSessions();
		return cloudSessionRow(created.session);
	}
	if (request.standalone) {
		// The agent and its own project come back together; the project is
		// listed now so the new session reads as standalone at once.
		const created = await withInterfaceFallback(body, key, (input, idempotencyKey) => context.client.createStandaloneAgent(orgId, input, idempotencyKey));
		await rememberStartApproval({ ...created.session, orgId }, body.approvalMode);
		writes.upsertProject?.(created.project);
		writes.upsertSession(created.session);
		void context.refreshSessions();
		return cloudStandaloneAgentRow(created.session);
	}
	const input: CreateCloudSessionInput = { projectId: request.projectId ?? "", kind: "worker", ...body };
	const created = await withInterfaceFallback(input, key, (next, idempotencyKey) => context.client.createSession(orgId, next, idempotencyKey));
	await rememberStartApproval({ ...created.session, orgId }, body.approvalMode);
	writes.upsertSession(created.session);
	void context.refreshSessions();
	return cloudSessionRow(created.session);
}

/** A task's files did not reach its session, and the session was deleted again: nothing is left behind. */
export class CloudTaskFilesUndeliveredError extends Error {
	readonly code = "CLOUD_TASK_FILES_UNDELIVERED";
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "CloudTaskFilesUndeliveredError";
	}
}

/**
 * A task with files may have started, or left a session behind: its brief went
 * unanswered (it may have landed), or the cleanup could not delete the session.
 * It carries no status, so the page keeps the request id and a retried Start
 * continues the same attempt and reaches that session instead of a second one.
 */
export class CloudTaskFilesUncertainError extends Error {
	readonly code = "CLOUD_TASK_FILES_UNCERTAIN";
	constructor(message: string) {
		super(message);
		this.name = "CloudTaskFilesUncertainError";
	}
}

/**
 * Where a start with files got to, by the page's request id. A retry with the
 * same id continues it under the same keys: the create and the brief replay
 * (the control plane answers a replayed key with the original result) and the
 * files already uploaded are not sent again. A finished start is kept too, so
 * a Start from a draft that outlived it returns the same task.
 */
export type CloudFileStartAttempt = {
	key: string;
	/** The task's title as first sent. Without a prompt it comes from the first file's name, which the request id doesn't cover; a replay sends it again so the create matches. */
	title?: string;
	sessionId?: string;
	attachmentIds?: string[];
	/** The brief may have gone out (saved with every file's id before it is sent): the session is never deleted after this. */
	briefSent?: boolean;
};

/** Keeps start attempts; the phone's survives the app being closed (see fileStartDeps.ts). */
export type CloudFileStartStore = {
	get(requestId: string): Promise<CloudFileStartAttempt | undefined>;
	set(requestId: string, attempt: CloudFileStartAttempt): Promise<void>;
	delete(requestId: string): Promise<void>;
	/** Keeps an attempt that exists from aging out, while a draft still holds its request id. */
	touch?(requestId: string): Promise<void>;
};

/** What starting a task with files needs from the platform; injected so this stays testable. */
export type CloudFileStartDeps = {
	sha256: CloudUploadDeps["sha256"];
	attempts?: CloudFileStartStore;
	/** Resolves once the app is in the foreground, where requests can go out. */
	whenActive?: () => Promise<void>;
	sleep?: (ms: number) => Promise<void>;
};

/** Progress of a task's files going up, for the page to show on a slow link. */
export type CloudFileStartProgress = { uploaded: number; total: number };

/** An attempt store for the app's run only, where none is given. */
function memoryAttempts(): CloudFileStartStore {
	const held = new Map<string, CloudFileStartAttempt>();
	return {
		get: async (id) => held.get(id),
		set: async (id, attempt) => { held.set(id, { ...attempt }); },
		delete: async (id) => { held.delete(id); },
	};
}
const fallbackAttempts = memoryAttempts();

function newAttemptKey(requestId: string | undefined): string {
	const random = () => Math.random().toString(36).slice(2);
	return `${requestId ?? `${Date.now().toString(36)}-${random()}`}:files:${random()}${random()}`;
}

/** Waits between tries of one step: a dropped or overloaded request is tried twice more. */
const RETRY_DELAYS_MS = [1_000, 4_000] as const;
/** The longest a Retry-After is honored before trying again. */
const MAX_RETRY_WAIT_MS = 15_000;

/**
 * A failure another try may get past: no answer (offline, a timeout, the app
 * suspended mid-request), a 408, a 429 that is not the plan's limit, or a 5xx.
 * A refusal, the sign-in ending, or a cancel is final.
 */
export function transientCloudFailure(cause: unknown): boolean {
	if (!(cause instanceof CloudError) || cause instanceof CloudAuthError) return false;
	if (cause.code === "insecure_address" || (cause.code && PLAN_REFUSAL_CODES.has(cause.code))) return false;
	return cause.status === 0 || cause.status === 408 || cause.status === 429 || cause.status >= 500;
}

/** Runs a step, trying a transient failure again once the app is in the foreground. */
async function retrying<T>(work: () => Promise<T>, deps: CloudFileStartDeps): Promise<T> {
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	for (let tries = 0; ; tries += 1) {
		try {
			return await work();
		} catch (cause) {
			if (tries >= RETRY_DELAYS_MS.length || !transientCloudFailure(cause)) throw cause;
			await sleep(Math.min(MAX_RETRY_WAIT_MS, (cause as CloudError).retryAfterMs ?? RETRY_DELAYS_MS[tries]));
			await deps.whenActive?.();
		}
	}
}

/** The decoded size of standard base64, without decoding it. */
function base64Size(data: string): number {
	const clean = data.replace(/\s/g, "");
	const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/**
 * Starts a Chat task whose brief carries files, as the desktop's task composer
 * does (createCloudChatSessionWithFiles): files are uploaded to a session that
 * exists, and a session created with its prompt runs that prompt at once,
 * without them. So the session is created with no prompt, the files are
 * uploaded to it one at a time (on a slow uplink, files sent together share it
 * and each times out), and the brief goes as its first message with them, with
 * the task's model, effort and approval mode.
 *
 * Each step tries a dropped request again under the same key. A session the
 * files did not reach is deleted, so the page keeps the task to send again; a
 * brief that went unanswered may have started the task, so its session is kept
 * and a retried Start replays the brief, which the control plane answers once.
 */
async function startChatWithFiles<Body extends CreateCloudStandaloneAgentInput, Created extends { session: CloudSession }>(
	context: CloudActionContext,
	orgId: string,
	body: Body,
	start: { files: readonly CloudSpawnFile[]; wantsChat: boolean; harness: string; key?: string; onProgress?: (progress: CloudFileStartProgress) => void },
	create: (body: Body, idempotencyKey: string) => Promise<Created>,
): Promise<Created> {
	const { files } = start;
	// A refusal (a 4xx) tells the page nothing was left behind, so its next Start
	// goes under a new request id. A failure that may have left a task behind
	// leaves as CloudTaskFilesUncertainError, with no status: the page keeps the
	// id, and its next Start reaches that task.
	const refuse = (message: string) => new CloudError(message, { status: 400, code: "CLOUD_ATTACHMENTS_REFUSED" });
	const deps = context.files;
	const limit = cloudAttachmentLimit(context.org);
	if (!limit || !deps) throw refuse("This organization's plan doesn't take attachments. Remove the files to start this task.");
	if (!start.wantsChat) {
		throw refuse(context.chatHarnesses.includes(start.harness)
			? "Files can start a Cloud task only in Chat. Switch the task to Chat, or remove the files."
			: `Files can start a Cloud task only in Chat, which ${cloudAgentLabel(start.harness)} doesn't run in on Cloud. Choose another agent, or remove the files.`);
	}
	if (files.length > MAX_CLOUD_ATTACHMENTS) throw refuse(`A Cloud task can start with up to ${MAX_CLOUD_ATTACHMENTS} files.`);
	// Sized from the base64, and decoded only as each goes up, so a large set is never held twice.
	const sources = files.map((file, index) => {
		const size = base64Size(file.data);
		const name = file.name || `attachment-${index + 1}`;
		if (size === 0 || size > limit) throw refuse(`${name} is over ${attachmentSizeLabel(limit)}, the most a Cloud task takes. Remove it to start.`);
		return { name, mimeType: file.mimeType, size, read: async () => base64Bytes(file.data) };
	});

	const attempts = deps.attempts ?? fallbackAttempts;
	const requestId = start.key;
	// One run per request id at a time: a second Start with the same id (another
	// open page, or a tap while the first is still going) waits for the first and
	// then replays its saved keys, so both get the same task and no file goes twice.
	return oneAtATime(requestId, async () => {
		let attempt: CloudFileStartAttempt = { key: newAttemptKey(requestId), title: body.displayName };
		// Whether a create under this key may have reached Cloud: one from an earlier
		// Start (its attempt was kept), or an unanswered try in this one.
		let createMayHaveLanded = false;
		if (requestId !== undefined) {
			// Read and saved before anything goes out: a retried Start finds its key
			// here, and without it would send the create under a new key and could
			// start a second task. Nothing was sent yet, so the retry is safe.
			try {
				const kept = await attempts.get(requestId);
				if (kept) { attempt = { ...kept }; createMayHaveLanded = true; }
				await attempts.set(requestId, attempt);
			} catch (cause) {
				throw new Error("The phone couldn't save this start, so nothing was sent. Try again.", { cause });
			}
		}
		// Progress after that is best kept: losing it only sends a file again, never a second task.
		const remember = async () => { if (requestId !== undefined) await attempts.set(requestId, attempt).catch(() => {}); };
		const settle = async () => { if (requestId !== undefined) await attempts.delete(requestId).catch(() => {}); };

		let created: Created;
		try {
			created = await retrying(() => create({ ...body, displayName: attempt.title ?? body.displayName, prompt: "", interfaceMode: "chat" }, attempt.key).catch((cause: unknown) => {
				if (transientCloudFailure(cause)) createMayHaveLanded = true;
				throw cause;
			}), deps);
		} catch (cause) {
			// A refusal of the only create under this key made nothing. Unanswered, or
			// refused after an earlier try went unanswered (a retry's sign-in failing
			// before it is sent, say), the session may exist: the key is kept, so a
			// later Start replays this create rather than making a second one. So is a
			// conflict's, which means a session exists under this key.
			const refused = cause instanceof CloudError && !transientCloudFailure(cause) && cause.status >= 400 && cause.status < 500;
			if (refused && createMayHaveLanded && !idempotencyConflict(cause)) throw new CloudTaskFilesUncertainError(cloudErrorMessage(cause));
			if (refused && !idempotencyConflict(cause)) await settle();
			throw cause;
		}
		const sessionId = created.session.id;
		// A Start before this one may have sent the brief: then its files all went up, and the brief replays.
		let briefSent = attempt.briefSent === true && attempt.sessionId === sessionId;
		// Whether a try of the brief may have reached Cloud: an earlier Start's, or an unanswered one in this run.
		let briefMayHaveLanded = briefSent;
		try {
			if (created.session.interfaceMode !== "chat") throw refuse("Orchestrator Cloud started this task in the terminal, where files can't go. Remove the files to start it.");
			// Files a retry of this attempt already put in this session are not sent again.
			const uploaded = attempt.sessionId === sessionId ? [...(attempt.attachmentIds ?? [])].slice(0, sources.length) : [];
			Object.assign(attempt, { sessionId, attachmentIds: uploaded });
			await remember();
			for (let index = uploaded.length; index < sources.length; index += 1) {
				start.onProgress?.({ uploaded: index, total: sources.length });
				const source = sources[index];
				const attachment = await retrying(() => uploadCloudSource(context.client, { orgId, sessionId }, source, limit, deps.sha256), deps);
				uploaded.push(attachment.id);
				attempt.attachmentIds = [...uploaded];
				await remember();
			}
			start.onProgress?.({ uploaded: sources.length, total: sources.length });
			if (!briefSent) {
				// Kept before the brief goes out, with every file's id, or the brief isn't
				// sent: a later Start then replays this brief as it is and never deletes a
				// session whose brief may be running.
				attempt.briefSent = true;
				if (requestId !== undefined) {
					await attempts.set(requestId, attempt).catch(() => {
						attempt.briefSent = false;
						throw new Error("The phone couldn't save this start, so its message wasn't sent. Try again.");
					});
				}
				briefSent = true;
			}
			await retrying(() => context.client.sendMessage(orgId, sessionId, {
				text: body.prompt,
				attachmentIds: uploaded,
				...(body.model ? { model: body.model } : {}),
				...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}),
				...(body.approvalMode ? { approvalMode: body.approvalMode } : {}),
			}, `${attempt.key}:brief`).catch((cause: unknown) => {
				if (!(cause instanceof CloudError) || transientCloudFailure(cause)) briefMayHaveLanded = true;
				throw cause;
			}), deps).catch((cause: unknown) => {
				// This key is this attempt's brief: a conflict means an earlier try of it
				// landed (with files a lost progress save sent again), so the task started.
				if (!idempotencyConflict(cause)) throw cause;
			});
		} catch (cause) {
			const message = cause instanceof CloudError ? cloudErrorMessage(cause) : cause instanceof Error ? cause.message : String(cause);
			// Sent, the brief may have started the task unless Cloud plainly refused its
			// only try (a 2xx whose body can't be read, or a reset while reading it, is
			// no refusal; nor is a retry's sign-in failing after an unanswered try):
			// deleting it would end work that is running. Kept, a retried Start replays
			// the brief and the control plane answers it once.
			const refusedBrief = cause instanceof CloudError && !transientCloudFailure(cause) && !briefMayHaveLanded;
			if (briefSent && !refusedBrief) throw new CloudTaskFilesUncertainError(message);
			const deleted = await context.client.deleteSession(orgId, sessionId).then(() => true, () => false);
			// Still there: the attempt stays, so a retried Start reaches this session.
			if (!deleted) throw new CloudTaskFilesUncertainError(message);
			await settle();
			if (cause instanceof CloudError) throw cause;
			throw new CloudTaskFilesUndeliveredError(message, { cause });
		}
		// Kept, not settled: if the app closes before the page clears the draft, the
		// restored draft's Start replays the create and the brief under these keys
		// and gets this task back. It ages out with the draft (fileStartDeps.ts).
		return created;
	});
}

/** Runs in flight, by request id. */
const startsInFlight = new Map<string, Promise<unknown>>();

/** Runs work after any earlier run for the same request id has finished, however it ended. */
async function oneAtATime<T>(requestId: string | undefined, work: () => Promise<T>): Promise<T> {
	if (requestId === undefined) return work();
	const run = (startsInFlight.get(requestId) ?? Promise.resolve()).then(work, work);
	const done = run.then(() => {}, () => {});
	startsInFlight.set(requestId, done);
	try {
		return await run;
	} finally {
		if (startsInFlight.get(requestId) === done) startsInFlight.delete(requestId);
	}
}

/** The control plane's answer to a key reused with a different command. */
function idempotencyConflict(cause: unknown): boolean {
	return cause instanceof CloudError && cause.code?.toUpperCase() === "IDEMPOTENCY_CONFLICT";
}

/**
 * Sends a create; an older control plane refuses interfaceMode, and the
 * create is sent again without it, so the harness's default starts. Nothing
 * was created by the refusal, and the retry is its own request.
 */
async function withInterfaceFallback<I extends { interfaceMode?: unknown }, T>(
	input: I,
	key: string | undefined,
	create: (input: I, idempotencyKey: string | undefined) => Promise<T>,
): Promise<T> {
	try {
		return await create(input, key);
	} catch (cause) {
		if (!(cause instanceof CloudError && cause.status === 400 && cause.code === "invalid_request")) throw cause;
		const { interfaceMode: _omitted, ...legacy } = input;
		return create(legacy as I, key ? `${key}:legacy` : undefined);
	}
}

/**
 * Open a project's cloud orchestrator: the one it already has, else a new one
 * with its configured agent, else the first connected one.
 */
export function launchCloudOrchestrator(context: CloudActionContext, projectId: string, mode: SessionMode = "chat"): Promise<OrchestratorLink> {
	return inCloudWords(() => launchOrchestrator(context, projectId, mode));
}

/** The project's one orchestrator that is not archived, if it has one. */
function liveOrchestrator(sessions: readonly CloudSession[] | undefined, projectId: string): CloudSession | undefined {
	return sessions?.find((session) => session.kind === "orchestrator" && session.projectId === projectId && !session.isTerminated);
}

async function launchOrchestrator(context: CloudActionContext, projectId: string, mode: SessionMode): Promise<OrchestratorLink> {
	const orgId = orgOf(context);
	const project = context.projects.find((item) => item.id === projectId);
	const projectName = project?.displayName ?? "Project";
	// A project has one orchestrator until it is archived, and the control plane
	// refuses a second. One whose sandbox is asleep reads as stopped, so Resume
	// opens it; the session screen wakes its sandbox.
	const existing = liveOrchestrator(context.sessions, projectId);
	if (existing) return cloudOrchestratorLink(existing, projectName);
	const harness = defaultCloudAgent(context.connections, project?.config?.orchestrator?.agent);
	if (!harness) throw new Error("Connect a coding agent to Orchestrator Cloud first (Settings → Coding agents).");
	// Taken before the create goes out: its answer, or the one recovered after a
	// conflict, is listed only while this account and organization are still shown.
	const writes = context.scoped?.() ?? context;
	try {
		const { session } = await context.client.createSession(orgId, {
			projectId, kind: "orchestrator", harness, displayName: "Orchestrator", prompt: "",
			interfaceMode: mode === "chat" && context.chatHarnesses.includes(harness) ? "chat" : "tui",
		});
		writes.upsertSession(session);
		void context.refreshSessions();
		return cloudOrchestratorLink(session, projectName);
	} catch (cause) {
		// The listing was behind: the project got an orchestrator since it was
		// read (from the desktop, say). Open that one instead.
		if (!(cause instanceof CloudError && cause.status === 409 && cause.code === "conflict")) throw cause;
		// Pinned and recently updated sessions come first, so the orchestrator may be on a later page.
		const items = await collectPages((cursor) => context.client.listSessions(orgId, { projectId, cursor }), 5).catch(() => [] as CloudSession[]);
		const found = liveOrchestrator(items, projectId);
		if (!found) throw cause;
		writes.upsertSession(found);
		void context.refreshSessions();
		return cloudOrchestratorLink(found, projectName);
	}
}

/** Archive: the sandbox stops; the conversation and branch are kept. */
export function archiveCloudSession(context: CloudActionContext, id: string): Promise<void> {
	return inCloudWords(async () => {
		await context.client.deleteSession(orgOf(context), id);
		await context.refreshSessions();
	});
}

export function restoreCloudSession(context: CloudActionContext, id: string): Promise<void> {
	return inCloudWords(async () => {
		await context.client.restoreSession(orgOf(context), id);
		await context.refreshSessions();
	});
}

/**
 * Resume agent, for a live session whose agent exited or crashed: start it
 * again in its sandbox, as the desktop's ResumeAgentControl does. Waking the
 * sandbox comes first, since the worker that restarts the agent has to be up
 * (a no-op when it already is, as on every chat open).
 */
export function resumeCloudAgent(context: CloudActionContext, id: string): Promise<void> {
	return inCloudWords(async () => {
		await context.client.resumeSession(orgOf(context), id);
		const { requested } = await context.client.restartSessionAgent(orgOf(context), id);
		await context.refreshSessions();
		if (!requested) throw new Error("The agent is already running.");
	});
}

export function sendCloudMessage(context: CloudActionContext, id: string, text: string): Promise<void> {
	return inCloudWords(async () => {
		await context.client.sendMessage(orgOf(context), id, { text });
	});
}

/** Retitle a cloud session: the name every viewer of it sees. */
export function renameCloudSession(context: SessionEditContext, id: string, displayName: string): Promise<void> {
	return inCloudWords(async () => {
		const { session } = await context.client.renameSession(orgOf(context), id, displayName);
		if (session) context.upsertSession(session);
		else await context.refreshSessions();
	});
}

/**
 * Pin or unpin a cloud session for the signed-in person (nobody else sees a
 * pin). The row moves at once and moves back if the control plane refuses.
 */
export function setCloudSessionPinned(context: SessionEditContext, id: string, pinned: boolean): Promise<void> {
	return inCloudWords(async () => {
		const orgId = orgOf(context);
		const before = context.sessions?.find((item) => item.id === id);
		if (before) context.upsertSession({ ...before, pinned, pinnedAt: pinned ? before.pinnedAt ?? new Date().toISOString() : undefined });
		try {
			const result = await (pinned ? context.client.pinSession(orgId, id) : context.client.unpinSession(orgId, id));
			if (before) context.upsertSession({ ...before, pinned: result.pinned, pinnedAt: result.pinned ? result.pinnedAt : undefined });
		} catch (cause) {
			if (before) context.upsertSession(before);
			throw cause;
		}
	});
}

/** Board actions Orchestrator Cloud has no route for yet. */
export function unsupportedCloudAction(action: "merge"): never {
	throw new Error(action === "merge" ? "Merge cloud pull requests on GitHub for now." : "Not available for cloud sessions yet.");
}

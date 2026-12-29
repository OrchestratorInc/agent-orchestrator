import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { QueryClient } from "@tanstack/react-query";
import type { SideCloseEntry, SideCloseState } from "../../shared/side-close";
import { SIDE_CLOSE_PROTOCOL_VERSION } from "../../shared/side-close";
import type { SideChatBackend, SideChatResult, SideChatSendRequest, SideChatSide, SideChatSnapshot } from "../components/chat/sideChatBackend";
import { CLOUD_ATTACHMENT_REFERENCE_PREFIX } from "./cloud-attachment-reference";
import type { CloudCpClient } from "./cloud-cp/client";
import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpSideChat, CloudCpSideChatEvent, CloudCpSideChatMessageRequest } from "./cloud-cp/types";
import { appI18n } from "../i18n";

type SideTurn = SideChatSnapshot["turns"][number];
type SideMessage = SideChatSnapshot["messages"][number];
type SideActivity = SideChatSnapshot["activities"][number];
type SideReference = NonNullable<SideTurn["references"]>[number];

/** The CP calls a Cloud side chat makes. */
export type CloudSideChatClient = Pick<CloudCpClient,
	"listSideChats" | "createSideChat" | "updateSideChat" | "closeSideChat" | "listSideChatEvents" |
	"sendSideChatMessage" | "interruptSideChat" | "cancelSideChatTurn" | "decideSideChatApproval" | "subscribeSideChatEvents">;

/** Whether this person may open side chats in a Cloud session, as its control plane says. */
export function cloudSideChatsAvailable(session: { cloud?: { sideChats?: { available: boolean } } } | undefined): boolean {
	return session?.cloud?.sideChats?.available === true;
}

/** The id of a staged Cloud file from its composer reference (ao-cloud-attachment:<id>/<name>). */
export function cloudAttachmentIdOf(uri: string): string | undefined {
	if (!uri.startsWith(CLOUD_ATTACHMENT_REFERENCE_PREFIX)) return undefined;
	const id = uri.slice(CLOUD_ATTACHMENT_REFERENCE_PREFIX.length).split("/")[0];
	return id || undefined;
}

/** A Cloud side chat in the shape the side chat UI reads. */
export function cloudSide(side: CloudCpSideChat): SideChatSide {
	return {
		id: side.id, sessionId: side.sessionId, mainConversationId: side.sessionId,
		label: side.label, manualLabel: side.manualLabel, state: side.state, contextMode: side.contextMode,
		model: side.model || undefined, effort: side.effort || undefined, errorMessage: side.errorMessage || undefined,
		hasWork: side.hasWork, createdAt: side.createdAt, updatedAt: side.updatedAt,
	};
}

const text = (value: unknown) => typeof value === "string" ? value : undefined;
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const ACTIVITY_KINDS = new Set(["command", "file_change", "reasoning", "plan", "mcp_tool"]);

function excerptReferences(content: unknown): SideReference[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((block): SideReference[] => {
		const value = record(block);
		if (!value || value.type !== "excerpt") return [];
		return [{
			selection: text(value.text) ?? "", comment: text(value.comment), id: text(value.annotationId),
			order: typeof value.annotationOrder === "number" ? value.annotationOrder : undefined,
			snapshot: record(value.snapshot) as SideReference["snapshot"],
			conversationId: text(value.sourceConversationId) ?? "", messageId: text(value.sourceMessageId) ?? "",
			revision: typeof value.sourceRevision === "number" ? value.sourceRevision : 0, sourceRole: "",
		}];
	});
}

/**
 * A side chat's events folded into the snapshot the side chat UI renders:
 * its turns, the person's and the agent's messages, and the agent's steps and
 * approval prompts. Events are in sequence order.
 */
export function foldSideChatEvents(base: SideChatSide, events: readonly CloudCpSideChatEvent[]): SideChatSnapshot {
	const side: SideChatSide = { ...base };
	const turns = new Map<string, SideTurn>();
	const messages = new Map<string, SideMessage>();
	const activities = new Map<string, SideActivity>();
	const approvals = new Map<string, SideActivity>();
	const waiting = new Set<string>();
	for (const event of events) {
		const payload = event.payload ?? {};
		const turnId = text(payload.sideTurnId);
		const turn = turnId ? turns.get(turnId) : undefined;
		switch (event.type) {
			case "side_chat.state": {
				if (text(payload.state)) side.state = text(payload.state)!;
				if (text(payload.contextMode)) side.contextMode = text(payload.contextMode)!;
				side.errorMessage = text(payload.errorMessage) || undefined;
				break;
			}
			case "side_chat.user_message": {
				if (!turnId) break;
				const shown = text(payload.displayText) ?? text(payload.text) ?? "";
				const references = excerptReferences(payload.content);
				turns.set(turnId, {
					id: turnId, sideId: side.id, clientMessageId: text(payload.clientMessageId) ?? turnId,
					text: shown, state: "queued", createdAt: event.createdAt, ...(references.length ? { references } : {}),
				});
				if (!side.openingTurnId) Object.assign(side, { openingTurnId: turnId, openingStartedAt: event.createdAt });
				messages.set(`user:${turnId}`, {
					id: `cloud-side-user-${turnId}`, sideId: side.id, turnId, role: "user", text: shown,
					sequence: event.sequence, revision: 1, streaming: false, createdAt: event.createdAt, updatedAt: event.createdAt,
				});
				break;
			}
			case "side_chat.turn_waiting":
				if (turnId) waiting.add(turnId);
				break;
			case "side_chat.turn_started":
				if (side.state === "draft" || side.state === "opening") side.state = "ready";
				if (turn) { turn.state = "running"; turn.startedAt = event.createdAt; }
				break;
			case "side_chat.turn_completed":
			case "side_chat.turn_interrupted":
			case "side_chat.turn_aborted": {
				if (!turn) break;
				const reason = text(payload.reason);
				turn.state = event.type === "side_chat.turn_completed" ? "completed"
					: event.type === "side_chat.turn_aborted" ? "failed"
						: reason === "cancelled" ? "cancelled" : "interrupted";
				turn.completedAt = event.createdAt;
				if (event.type === "side_chat.turn_aborted") turn.errorMessage = text(payload.error) || "The side chat could not answer.";
				break;
			}
			case "side_chat.assistant_delta": {
				if (!turnId) break;
				const key = `${turnId}:${text(payload.itemId) ?? "reply"}`;
				const previous = messages.get(key);
				const delta = text(payload.text) ?? "";
				if (previous) {
					previous.text += delta;
					previous.revision += 1;
					previous.updatedAt = event.createdAt;
				} else {
					messages.set(key, {
						id: `cloud-side-assistant-${key}`, sideId: side.id, turnId, role: "assistant", text: delta,
						sequence: event.sequence, revision: 1, streaming: true, createdAt: event.createdAt, updatedAt: event.createdAt,
					});
				}
				break;
			}
			case "side_chat.activity": {
				const value = record(payload.activity);
				if (!turnId || !value || typeof value.id !== "string" || typeof value.kind !== "string" || !ACTIVITY_KINDS.has(value.kind)) break;
				const detail = record(value.detail) ?? {};
				const status = value.status === "completed" || value.status === "failed" ? value.status : "running";
				const key = `${turnId}:${value.id}`;
				const previous = activities.get(key);
				const merged: Record<string, unknown> = { ...record(previous?.detail), ...detail };
				if (typeof detail.textDelta === "string") merged.text = (text(record(previous?.detail)?.text) ?? "") + detail.textDelta;
				if (typeof detail.outputDelta === "string") merged.output = (text(record(previous?.detail)?.output) ?? "") + detail.outputDelta;
				else if (typeof detail.output === "string") merged.output = detail.output;
				activities.set(key, {
					id: `cloud-side-activity-${key}`, sideId: side.id, turnId, kind: value.kind, status,
					summary: text(value.summary) ?? previous?.summary ?? value.kind, detail: merged,
					createdAt: previous?.createdAt ?? event.createdAt,
				});
				break;
			}
			case "side_chat.approval_requested": {
				const requestId = text(payload.requestId);
				if (!requestId) break;
				const decisions = Array.isArray(payload.decisions) ? payload.decisions.flatMap((value) => {
					const decision = record(value);
					return decision && typeof decision.id === "string" && typeof decision.label === "string"
						? [{ id: decision.id, label: decision.label, kind: text(decision.kind) ?? "" }] : [];
				}) : [];
				const activity: SideActivity = {
					id: `cloud-side-approval-${requestId}`, sideId: side.id, turnId: turnId ?? "", kind: "approval", status: "pending",
					summary: text(payload.summary) ?? "Permission required", requestId, decisions,
					detail: { method: "ACP session/request_permission", toolKind: text(payload.toolKind), subjectKind: text(payload.subjectKind), input: payload.input },
					createdAt: event.createdAt,
				};
				approvals.set(requestId, activity);
				activities.set(`approval:${requestId}`, activity);
				break;
			}
			case "side_chat.approval_decided": {
				const activity = approvals.get(text(payload.requestId) ?? "");
				if (activity) {
					activity.status = "completed";
					activity.detail = { ...record(activity.detail), decision: text(payload.decision) };
				}
				break;
			}
		}
	}
	for (const message of messages.values()) {
		if (message.role === "assistant") message.streaming = turns.get(message.turnId)?.state === "running";
	}
	for (const activity of activities.values()) {
		const state = turns.get(activity.turnId)?.state;
		if (activity.status === "running" && state !== "running") activity.status = state === "completed" ? "completed" : "failed";
		if (activity.kind === "approval" && activity.status === "pending" && state !== undefined && state !== "running") activity.status = "completed";
	}
	const ordered = [...turns.values()];
	side.hasWork = ordered.some((turn) => turn.state === "queued" || turn.state === "running");
	const waitingTurnId = ordered.find((turn) => turn.state === "queued" && waiting.has(turn.id))?.id;
	return { side, turns: ordered, messages: [...messages.values()], activities: [...activities.values()], hasMore: false, ...(waitingTurnId ? { waitingTurnId } : {}) };
}

function failure(error: unknown): SideChatResult<never> {
	return { error, response: error instanceof CloudCpError ? { status: error.status } : undefined };
}

async function attempt<T>(run: () => Promise<T>): Promise<SideChatResult<T>> {
	try {
		return { data: await run() };
	} catch (error) {
		return failure(error);
	}
}

/** `SideChatMessageInput.attachmentIds` maxItems in the Cloud contract. */
export const CLOUD_SIDE_CHAT_MAX_ATTACHMENTS = 10;

const STREAM_RETRY_MIN_MS = 1_000;
const STREAM_RETRY_MAX_MS = 60_000;
/** A stream that stayed open this long, or sent an event, was healthy: it reconnects soon. */
const STREAM_HEALTHY_MS = 15_000;
const POLL_MS = 1_000;
/** The live stream carries every change, so this only covers one it lost. */
const LIVE_POLL_MS = 10_000;

const unsupported = async (): Promise<SideChatResult<unknown>> => ({ error: new AoError("CLOUD_SIDE_CHAT_UNSUPPORTED", "Cloud side chats do not offer this yet.") });

/** One session's side chats, kept past the view that read them. */
export interface CloudSideChatsHeld {
	sides: SideChatSide[];
	activeId?: string;
	/** `complete` once a first read has reached the end; later reads only extend the list, so it stays showable. */
	events: Map<string, { list: CloudCpSideChatEvent[]; after: number; complete: boolean }>;
	/** Closed here, so a view that restored one before its close was confirmed cannot keep it again. */
	closed: Set<string>;
}

export function cloudSideChatsKey(orgId: string, sessionId: string) {
	return ["cloud-side-chats", orgId, sessionId] as const;
}

/** The session's entry in the query cache, which the backend updates in place. */
export function cloudSideChatsHeld(queryClient: QueryClient, orgId: string, sessionId: string): CloudSideChatsHeld {
	const key = cloudSideChatsKey(orgId, sessionId);
	const held = queryClient.getQueryData<CloudSideChatsHeld>(key);
	if (held) return held;
	const created: CloudSideChatsHeld = { sides: [], events: new Map(), closed: new Set() };
	queryClient.setQueryData(key, created);
	return created;
}

export interface CloudSideChatBackendOptions {
	client: CloudSideChatClient;
	orgId: string;
	/** Turns the side composer's request into the Cloud message: files as attachment ids, quotes inlined for the agent. */
	toMessage: (request: SideChatSendRequest) => CloudCpSideChatMessageRequest;
	/** Where drafts are kept between launches; absent, they live only as long as the backend. */
	storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
	/** Where a session's side chats are kept between views; absent, they live only as long as the backend. */
	held?: (sessionId: string) => CloudSideChatsHeld;
}

function heldInMemory() {
	const sessions = new Map<string, CloudSideChatsHeld>();
	return (sessionId: string) => {
		const session = sessions.get(sessionId) ?? { sides: [], events: new Map(), closed: new Set() };
		sessions.set(sessionId, session);
		return session;
	};
}

/**
 * Side chats of one Cloud session, kept by its control plane and run in the
 * session's own sandbox. Closing has no main-process coordinator here: the
 * close state lives in this backend and follows the control plane's answer.
 */
export function cloudSideChatBackend({ client, orgId, toMessage, storage, held = heldInMemory() }: CloudSideChatBackendOptions): SideChatBackend {
	const sides = new Map<string, SideChatSide>();
	const pushed = new Set<string>();
	const reads = new Map<string, Promise<CloudCpSideChatEvent[]>>();
	const drafts = new Map<string, string>();
	const epoch = crypto.randomUUID();
	let revision = 0;
	const entries = new Map<string, SideCloseEntry>();
	const listeners = new Set<(state: SideCloseState) => void>();
	const draftKey = (sessionId: string, sideId: string) => `cloud-side-chat-draft:${orgId}:${sessionId}:${sideId}`;
	const closeState = (sessionId: string): SideCloseState => ({
		protocolVersion: SIDE_CLOSE_PROTOCOL_VERSION, sessionId, epoch, revision, recovery: "ready",
		sides: [...entries.values()].filter((entry) => entry.sessionId === sessionId),
	});
	const setEntry = (entry: SideCloseEntry) => {
		entries.set(entry.id, entry);
		revision += 1;
		const state = closeState(entry.sessionId);
		for (const listener of listeners) listener(state);
		return state;
	};
	const cacheOf = (sessionId: string, sideId: string) => {
		const { events } = held(sessionId);
		const cache = events.get(sideId) ?? { list: [], after: 0, complete: false };
		events.set(sideId, cache);
		return cache;
	};
	const keep = (side: SideChatSide) => {
		const known = sides.get(side.id);
		const newest = known && Date.parse(known.updatedAt) > Date.parse(side.updatedAt) ? known : side;
		sides.set(side.id, newest);
		return newest;
	};
	const readEvents = (sessionId: string, sideId: string) => {
		const cache = cacheOf(sessionId, sideId);
		if (pushed.delete(sideId)) return Promise.resolve(cache.list);
		const running = reads.get(sideId);
		if (running) return running;
		const read = (async () => {
			for (;;) {
				const page = await client.listSideChatEvents(orgId, sessionId, sideId, { after: cache.after, limit: 500 });
				cache.list.push(...page.events.filter((event) => event.sequence > cache.after));
				cache.after = Math.max(cache.after, page.nextAfter, ...page.events.map((event) => event.sequence));
				if (!page.hasMore || page.events.length === 0) {
					cache.complete = true;
					return cache.list;
				}
			}
		})().finally(() => reads.delete(sideId));
		reads.set(sideId, read);
		return read;
	};
	const watch: SideChatBackend["watch"] = (sessionId, sideId, _baseUrl, onChange) => {
		const subscribe = client.subscribeSideChatEvents;
		if (!subscribe) return undefined;
		const controller = new AbortController();
		let live = false;
		let delay = STREAM_RETRY_MIN_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let announced = false;
		const announce = () => {
			if (announced) return;
			announced = true;
			queueMicrotask(() => {
				announced = false;
				if (!controller.signal.aborted) onChange();
			});
		};
		const connect = async () => {
			await reads.get(sideId)?.catch(() => undefined);
			if (controller.signal.aborted) return;
			const cache = cacheOf(sessionId, sideId);
			let openedAt: number | undefined;
			let received = false;
			await subscribe(orgId, sessionId, sideId, {
				after: cache.after,
				signal: controller.signal,
				onOpen: () => { openedAt = Date.now(); live = true; },
				onEvent: (event) => {
					received = true;
					if (event.sequence <= cache.after) return;
					cache.list.push(event);
					cache.after = event.sequence;
					pushed.add(sideId);
					announce();
				},
			});
			if (controller.signal.aborted) return;
			live = false;
			const healthy = received || (openedAt !== undefined && Date.now() - openedAt >= STREAM_HEALTHY_MS);
			delay = healthy ? STREAM_RETRY_MIN_MS : Math.min(delay * 2, STREAM_RETRY_MAX_MS);
			timer = setTimeout(() => void connect(), delay);
			announce();
		};
		void connect();
		return {
			get live() { return live; },
			close: () => {
				controller.abort();
				clearTimeout(timer);
				pushed.delete(sideId);
			},
		};
	};
	return {
		list: (sessionId) => attempt(async () => {
			const { sideChats } = await client.listSideChats(orgId, sessionId);
			return { sides: sideChats.map((side) => keep(cloudSide(side))) };
		}),
		snapshot: (sessionId, sideId, page) => attempt(async () => {
			const side = sides.get(sideId) ?? { id: sideId, sessionId, mainConversationId: sessionId, label: "", state: "ready", contextMode: "fresh", hasWork: false, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
			if (page) return { snapshot: { side, turns: [], messages: [], activities: [], hasMore: false } };
			return { snapshot: foldSideChatEvents(side, await readEvents(sessionId, sideId)) };
		}),
		watch,
		pollMs: (live) => live ? LIVE_POLL_MS : POLL_MS,
		quietListPollMs: 30_000,
		create: (sessionId, body) => attempt(async () => {
			try {
				const { sideChat } = await client.createSideChat(orgId, sessionId, {}, { idempotencyKey: body.idempotencyKey });
				return { side: keep(cloudSide(sideChat)) };
			} catch (cause) {
				if (cause instanceof CloudCpError && cause.code === "SIDE_CHAT_LIMIT") throw new CloudCpError(appI18n.t("sideChat.openLimit"), { status: cause.status, code: cause.code, cause });
				throw cause;
			}
		}),
		send: (sessionId, sideId, body) => attempt(async () => {
			const message = toMessage(body);
			if ((message.attachmentIds?.length ?? 0) > CLOUD_SIDE_CHAT_MAX_ATTACHMENTS)
				throw new AoError("CLOUD_SIDE_CHAT_TOO_MANY_ATTACHMENTS", appI18n.t("sideChat.tooManyAttachments", { max: CLOUD_SIDE_CHAT_MAX_ATTACHMENTS }));
			const { turn } = await client.sendSideChatMessage(orgId, sessionId, sideId, message, { idempotencyKey: body.clientMessageId });
			return { turn: { id: turn.id, sideId, clientMessageId: turn.clientMessageId ?? body.clientMessageId, text: body.text, state: turn.state, createdAt: turn.createdAt } };
		}),
		interrupt: (sessionId, sideId) => attempt(() => client.interruptSideChat(orgId, sessionId, sideId)),
		compact: unsupported,
		resolveApproval: (sessionId, sideId, requestId, decisionId) => attempt(() => client.decideSideChatApproval(orgId, sessionId, sideId, requestId, decisionId)),
		resolveInput: unsupported,
		settings: (sessionId, sideId, model, effort) => attempt(async () => {
			const { sideChat } = await client.updateSideChat(orgId, sessionId, sideId, { model, ...(effort ? { reasoningEffort: effort } : {}) });
			keep(cloudSide(sideChat));
		}),
		retry: unsupported,
		recover: unsupported,
		cancelTurn: (sessionId, sideId, turnId) => attempt(() => client.cancelSideChatTurn(orgId, sessionId, sideId, turnId)),
		editTurn: unsupported,
		rename: (sessionId, sideId, label) => attempt(() => client.updateSideChat(orgId, sessionId, sideId, { label })),
		readDraft: async (sessionId, sideId) => {
			const key = draftKey(sessionId, sideId);
			let contentJson = drafts.get(key);
			if (contentJson === undefined) {
				try { contentJson = storage?.getItem(key) ?? ""; } catch { contentJson = ""; }
			}
			return { data: { contentJson } };
		},
		saveDraft: async (sessionId, sideId, contentJson, isCurrent = () => true, durable = false) => {
			if (!isCurrent()) return {};
			const key = draftKey(sessionId, sideId);
			drafts.set(key, contentJson);
			const notSaved = (cause?: unknown) => ({ error: new AoError("CLOUD_SIDE_CHAT_DRAFT_NOT_SAVED", appI18n.t("sideChat.receiptNotSaved"), { cause }) });
			if (!storage) return durable ? notSaved() : {};
			try {
				storage.setItem(key, contentJson);
			} catch (cause) {
				// A full store keeps an ordinary draft for this launch only; a receipt must survive a relaunch.
				if (durable) return notSaved(cause);
			}
			return {};
		},
		capture: async () => undefined,
		closeState: async (sessionId) => closeState(sessionId),
		onCloseStateChanged: (listener) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		requestClose: async ({ sessionId, sideId, requestId, expectedVersion }) => {
			const label = sides.get(sideId)?.label ?? "";
			setEntry({ id: sideId, sessionId, label, version: expectedVersion + 1, operationId: requestId, status: "closing" });
			try {
				await client.closeSideChat(orgId, sessionId, sideId);
			} catch (error) {
				if (!(error instanceof CloudCpError && error.status === 404)) {
					return setEntry({ id: sideId, sessionId, label, version: expectedVersion + 2, operationId: requestId, status: "rejected_open", error: { code: error instanceof CloudCpError ? error.code : undefined } });
				}
			}
			sides.delete(sideId);
			const kept = held(sessionId);
			kept.closed.add(sideId);
			kept.events.delete(sideId);
			kept.sides = kept.sides.filter((side) => side.id !== sideId);
			const key = draftKey(sessionId, sideId);
			drafts.delete(key);
			try { storage?.removeItem(key); } catch { /* Nothing to remove. */ }
			return setEntry({ id: sideId, sessionId, label, version: expectedVersion + 2, operationId: requestId, status: "closed" });
		},
		onConnectionChanged: () => () => undefined,
		kept: (sessionId) => {
			const kept = held(sessionId);
			if (kept.sides.length === 0) return undefined;
			const shown = kept.sides.map(keep);
			return {
				sides: shown, activeId: kept.activeId,
				snapshots: shown.flatMap((side) => {
					const cache = kept.events.get(side.id);
					return cache?.complete ? [foldSideChatEvents(side, cache.list)] : [];
				}),
			};
		},
		keep: (sessionId, shown, activeId) => {
			const kept = held(sessionId);
			kept.sides = shown.filter((side) => !kept.closed.has(side.id));
			kept.activeId = activeId;
			for (const id of kept.events.keys()) if (!kept.sides.some((side) => side.id === id)) kept.events.delete(id);
		},
		supports: { compact: false, retry: false, recover: false, editQueued: false },
		maxAttachments: CLOUD_SIDE_CHAT_MAX_ATTACHMENTS,
	};
}

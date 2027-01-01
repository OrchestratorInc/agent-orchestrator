import type { components } from "../../../api/schema";
import type { SideCloseRequest, SideCloseState } from "../../../shared/side-close";
import { apiClient, eventStreamBaseUrl, getApiBaseUrl, subscribeApiBaseUrl } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { readSideChatDraft, saveSideChatDraft } from "./sideChatDraftWriter";

export type SideChatSide = components["schemas"]["SideConversation"];
/** `waitingTurnId` is a queued turn waiting for another side chat of the session to finish. */
export type SideChatSnapshot = components["schemas"]["SideSnapshot"] & { waitingTurnId?: string };
export type SideChatTurn = components["schemas"]["SideTurn"];
export type SideChatSendRequest = components["schemas"]["SendSideQuestionRequest"];
export type SideChatCreateRequest = components["schemas"]["CreateConversationSideChatRequest"];

/** What a side chat request answers: data, or an error and the response it came with. */
export type SideChatResult<T> = {
	data?: T;
	error?: unknown;
	response?: { status: number };
	/** The session's machine did not answer: keep what is on screen and read again. */
	unreachable?: boolean;
};

/** A live change feed for one side chat; absent when the backend only polls. */
export interface SideChatWatch {
	/** False while the feed is down; absent when it reconnects by itself. */
	readonly live?: boolean;
	close(): void;
}

/** A session's side chats as last shown. */
export interface SideChatsKept {
	sides: SideChatSide[];
	activeId?: string;
	snapshots: SideChatSnapshot[];
}

/**
 * Where a session's side chats live: the local daemon (with Electron's close
 * coordinator and launch capture), another machine's daemon, or AO Cloud. The side chat UI reads and
 * writes through this alone.
 */
export interface SideChatBackend {
	list(sessionId: string): Promise<SideChatResult<{ sides: SideChatSide[] }>>;
	snapshot(sessionId: string, sideId: string, page?: { before: string; limit: number }): Promise<SideChatResult<{ snapshot: SideChatSnapshot }>>;
	watch(sessionId: string, sideId: string, baseUrl: string | undefined, onChange: () => void): SideChatWatch | undefined;
	/** How often the open side is read again, with and without a live feed. */
	pollMs(live: boolean): number;
	/** How often the list is read again while no side chat is open or working; unset reads it as often as ever. */
	quietListPollMs?: number;
	create(sessionId: string, body: SideChatCreateRequest): Promise<SideChatResult<{ side: SideChatSide }>>;
	send(sessionId: string, sideId: string, body: SideChatSendRequest): Promise<SideChatResult<{ turn: SideChatTurn }>>;
	interrupt(sessionId: string, sideId: string): Promise<SideChatResult<unknown>>;
	compact(sessionId: string, sideId: string): Promise<SideChatResult<unknown>>;
	resolveApproval(sessionId: string, sideId: string, requestId: string, decisionId: string): Promise<SideChatResult<unknown>>;
	resolveInput(sessionId: string, sideId: string, requestId: string, action: "accept" | "decline" | "cancel", content: Record<string, unknown>): Promise<SideChatResult<unknown>>;
	settings(sessionId: string, sideId: string, model: string, effort: string): Promise<SideChatResult<unknown>>;
	retry(sessionId: string, sideId: string, turnId: string): Promise<SideChatResult<unknown>>;
	recover(sessionId: string, sideId: string): Promise<SideChatResult<unknown>>;
	cancelTurn(sessionId: string, sideId: string, turnId: string): Promise<SideChatResult<unknown>>;
	editTurn(sessionId: string, sideId: string, turnId: string, text: string): Promise<SideChatResult<unknown>>;
	rename(sessionId: string, sideId: string, label: string): Promise<SideChatResult<unknown>>;
	readDraft(sessionId: string, sideId: string): Promise<SideChatResult<{ contentJson: string }>>;
	/**
	 * Saves a side chat draft. With `durable`, the save fails unless the draft
	 * outlives a relaunch; a send passes it for the receipt it is about to dispatch.
	 */
	saveDraft(sessionId: string, sideId: string, contentJson: string, isCurrent?: () => boolean, durable?: boolean): Promise<SideChatResult<unknown>>;
	/** Records the launch's side state where it outlives a daemon restart. */
	capture(): Promise<unknown>;
	closeState(sessionId: string): Promise<SideCloseState>;
	onCloseStateChanged(listener: (state: SideCloseState) => void): () => void;
	requestClose(request: SideCloseRequest): Promise<SideCloseState>;
	/** Calls back when the backend's connection changes identity, so in-flight work is dropped. */
	onConnectionChanged(listener: () => void): () => void;
	/** What `keep` last held for the session, to show while it is read again; absent when nothing is kept. */
	kept?(sessionId: string): SideChatsKept | undefined;
	keep?(sessionId: string, sides: SideChatSide[], activeId: string | undefined): void;
	/** The actions this backend offers besides create, send, stop, approve, rename and close. */
	supports: { compact: boolean; retry: boolean; recover: boolean; editQueued: boolean };
	/** Where the session's staged files are read from; absent when they cannot be read over HTTP. */
	files?: { baseUrl(): string | undefined; subscribe(listener: () => void): () => void };
	/** Most files one message may carry; unset when the backend sets no count limit. */
	maxAttachments?: number;
}

/** The daemon requests a side chat makes, for this computer or another machine. */
export function daemonSideChatRequests(client: () => typeof apiClient) {
	return {
		list: (sessionId) => client().GET("/api/v1/sessions/{sessionId}/conversation/side-chats", { params: { path: { sessionId } } }),
		snapshot: (sessionId, sideId, page) => client().GET(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}",
			page ? { params: { path: { sessionId, sideId }, query: page } } : { params: { path: { sessionId, sideId } } },
		),
		create: (sessionId, body) => client().POST("/api/v1/sessions/{sessionId}/conversation/side-chats", { params: { path: { sessionId } }, body }),
		send: (sessionId, sideId, body) => client().POST(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/messages",
			{ params: { path: { sessionId, sideId } }, body },
		),
		interrupt: (sessionId, sideId) => client().POST(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/interrupt", { params: { path: { sessionId, sideId } } },
		),
		compact: (sessionId, sideId) => client().POST(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/compact", { params: { path: { sessionId, sideId } } },
		),
		resolveApproval: (sessionId, sideId, requestId, decisionId) => client().POST(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/approvals/{requestId}/resolve", { params: { path: { sessionId, sideId, requestId } }, body: { decisionId } },
		),
		resolveInput: (sessionId, sideId, requestId, action, content) => client().POST(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/inputs/{requestId}/resolve", { params: { path: { sessionId, sideId, requestId } }, body: { action, content } },
		),
		settings: (sessionId, sideId, model, effort) => client().PATCH("/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/settings", {
			params: { path: { sessionId, sideId } }, body: { model, effort },
		}),
		retry: (sessionId, sideId, turnId) => client().POST(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}/retry", { params: { path: { sessionId, sideId, turnId } } },
		),
		recover: (sessionId, sideId) => client().POST(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/recover", { params: { path: { sessionId, sideId } } },
		),
		cancelTurn: (sessionId, sideId, turnId) => client().POST(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}/cancel", { params: { path: { sessionId, sideId, turnId } } },
		),
		editTurn: (sessionId, sideId, turnId, text) => client().PATCH(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}", { params: { path: { sessionId, sideId, turnId } }, body: { text, clientMessageId: "" } },
		),
		rename: (sessionId, sideId, label) => client().PATCH(
			"/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/label",
			{ params: { path: { sessionId, sideId } }, body: { label } },
		),
	} satisfies Partial<SideChatBackend>;
}

export const daemonSideChatBackend: SideChatBackend = {
	quietListPollMs: 30_000,
	...daemonSideChatRequests(() => apiClient),
	files: { baseUrl: () => getApiBaseUrl(), subscribe: (listener) => subscribeApiBaseUrl(listener) },
	watch: (sessionId, sideId, baseUrl, onChange) => {
		if (!baseUrl || typeof EventSource === "undefined") return undefined;
		const stream = new EventSource(
			`${eventStreamBaseUrl(baseUrl)}/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/side-chats/${encodeURIComponent(sideId)}/events`,
		);
		stream.addEventListener("changed", onChange);
		stream.addEventListener("snapshot", onChange);
		return stream;
	},
	pollMs: (live) => live ? 3000 : 500,
	readDraft: readSideChatDraft,
	saveDraft: saveSideChatDraft,
	capture: () => aoBridge.sideChats.capture(),
	closeState: (sessionId) => aoBridge.sideChats.getCloseState(sessionId),
	onCloseStateChanged: (listener) => aoBridge.sideChats.onCloseStateChanged(listener),
	requestClose: (request) => aoBridge.sideChats.requestClose(request),
	onConnectionChanged: (listener) => {
		let identity: string | undefined;
		let receivedStatus = false;
		let alive = true;
		void aoBridge.daemon.getStatus().then(status => {
			if (alive && !receivedStatus) identity = JSON.stringify([status.state, status.pid, status.port]);
		}).catch(() => undefined);
		const unsubscribe = aoBridge.daemon.onStatus(status => {
			receivedStatus = true;
			const next = JSON.stringify([status.state, status.pid, status.port]);
			if (identity !== next) listener();
			identity = next;
		});
		return () => { alive = false; unsubscribe(); };
	},
	supports: { compact: true, retry: true, recover: true, editQueued: true },
};

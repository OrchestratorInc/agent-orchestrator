import { QueryClient, QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useSyncExternalStore } from "react";
import type { components } from "../../api/schema";
import { apiClient, eventStreamBaseUrl, getApiBaseUrl, hasTrustedApiBaseUrl, subscribeApiBaseUrl } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { computeSseRetryDelayMs } from "../lib/sse-backoff";
import { useUiStore } from "../stores/ui-store";
import { useSettings } from "./useSettings";

export type SessionCanvas = components["schemas"]["CanvasResponse"];
export type CanvasFrame = components["schemas"]["CanvasFrame"];
export type CanvasComment = components["schemas"]["CanvasComment"];

const EVENTSOURCE_CLOSED = 2;

/**
 * Whether the design canvas is on: a Developer mode switch (Settings, General)
 * the daemon owns, since it decides which sessions get the canvas tools.
 */
export function useCanvasEnabled(local = true): boolean {
	const developerMode = useUiStore((state) => state.developerMode);
	// The setting is this computer's: a session on another host never reads it.
	const { settings } = useSettings(undefined, developerMode && local);
	return developerMode && local && settings?.canvas === true;
}

export const sessionCanvasQueryKey = (sessionId: string) => ["session-canvas", sessionId] as const;

/**
 * Puts a canvas a change answered with into the cache, unless the cache
 * already holds a newer one (a change event read it first): then the older
 * answer is dropped and the canvas is read again, so it never steps back.
 */
export function storeCanvas(queryClient: QueryClient, sessionId: string, next: SessionCanvas): void {
	const key = sessionCanvasQueryKey(sessionId);
	const current = queryClient.getQueryData<SessionCanvas>(key);
	if (current && current.revision > next.revision) {
		void queryClient.invalidateQueries({ queryKey: key });
		return;
	}
	// A read already in flight may have started before this change: it is
	// dropped (its result never lands), and the write below is what stays.
	if (queryClient.isFetching({ queryKey: key, exact: true }) > 0) void queryClient.cancelQueries({ queryKey: key, exact: true });
	queryClient.setQueryData(key, next);
}

// Canvas comments a chat message is carrying to the agent, by session. They
// are kept apart from the canvas the daemon answers with, so no reply can show
// them again while their message is on its way.
const heldComments = new Map<string, ReadonlySet<string>>();
const heldListeners = new Set<() => void>();
const NONE_HELD: ReadonlySet<string> = new Set();

/** Hides (or shows again) comments a message is carrying, until it is accepted or refused. */
export function holdCanvasComments(sessionId: string, ids: readonly string[], held: boolean): void {
	if (ids.length === 0) return;
	const next = new Set(heldComments.get(sessionId));
	for (const id of ids) {
		if (held) next.add(id);
		else next.delete(id);
	}
	if (next.size > 0) heldComments.set(sessionId, next);
	else heldComments.delete(sessionId);
	for (const listener of heldListeners) listener();
}

/** The comments a message is carrying for a session, which the composer does not offer. */
export function useHeldCanvasComments(sessionId: string | undefined): ReadonlySet<string> {
	return useSyncExternalStore(
		useCallback((onChange) => {
			heldListeners.add(onChange);
			return () => void heldListeners.delete(onChange);
		}, []),
		() => (sessionId ? heldComments.get(sessionId) : undefined) ?? NONE_HELD,
	);
}

const CONFIRM_RETRIES = 6;

/**
 * Records comments an accepted message carried as sent. They stay held, so
 * they are never offered again, and a failed write is retried with backoff.
 */
export function confirmCanvasCommentsSent(queryClient: QueryClient, sessionId: string, ids: readonly string[], attempt = 0): void {
	if (ids.length === 0) return;
	holdCanvasComments(sessionId, ids, true);
	void markCanvasCommentsSent(sessionId, [...ids]).then(
		(canvas) => storeCanvas(queryClient, sessionId, canvas),
		() => {
			if (attempt + 1 < CONFIRM_RETRIES) setTimeout(() => confirmCanvasCommentsSent(queryClient, sessionId, ids, attempt + 1), 1000 * 2 ** attempt);
		},
	);
}

async function fetchCanvas(sessionId: string, signal?: AbortSignal): Promise<SessionCanvas> {
	const { data, error } = await apiClient.GET("/api/v1/sessions/{sessionId}/canvas", { params: { path: { sessionId } }, signal });
	if (error || !data) throw apiErrorException(error, "canvas unavailable");
	return normalizeCanvas(data);
}

/**
 * A reply that is not a canvas (an older daemon, a proxy) reads as an empty
 * one, so the inspector never trips over a missing frame or comment list.
 */
export function normalizeCanvas(data: Partial<SessionCanvas>): SessionCanvas {
	return {
		revision: typeof data.revision === "number" ? data.revision : 0,
		frames: Array.isArray(data.frames) ? data.frames : [],
		comments: Array.isArray(data.comments) ? data.comments : [],
	};
}

const COMMENT_ANSWER_TIMEOUT_MS = 15_000;

/**
 * Pins a comment on a frame; resolves to the canvas after the change. A retry
 * passes the comment ids known before the first try, whose answer may have been
 * lost after the daemon saved it: a saved comment is never posted again.
 */
export async function addCanvasComment(
	sessionId: string,
	body: components["schemas"]["AddCanvasCommentRequest"],
	knownIds?: ReadonlySet<string>,
): Promise<SessionCanvas> {
	const signal = AbortSignal.timeout(COMMENT_ANSWER_TIMEOUT_MS);
	if (knownIds) {
		const current = await fetchCanvas(sessionId, signal);
		const frame = current.frames.find((item) => item.id === body.frameId);
		const text = body.text.trim();
		// The daemon moves a pin outside its frame to the edge, and the frame may have been resized since.
		const sameSpot = (at: number, sent: number, size: number) => at === sent || at === Math.min(Math.max(sent, 0), size);
		const saved = frame && current.comments.some((comment) => !knownIds.has(comment.id)
			&& comment.frameId === frame.id
			&& comment.text === text
			&& sameSpot(comment.x, body.x, frame.width)
			&& sameSpot(comment.y, body.y, frame.height));
		if (saved) return current;
	}
	const { data, error } = await apiClient.POST("/api/v1/sessions/{sessionId}/canvas/comments", { params: { path: { sessionId } }, body, signal });
	if (error || !data) throw apiErrorException(error, "couldn't add the comment");
	return normalizeCanvas(data.canvas);
}

/** Resolves comments, removing them; resolves to the canvas after the change. */
export async function resolveCanvasComments(sessionId: string, ids: string[]): Promise<SessionCanvas> {
	const { data, error } = await apiClient.POST("/api/v1/sessions/{sessionId}/canvas/comments/resolve", { params: { path: { sessionId } }, body: { ids } });
	if (error || !data) throw apiErrorException(error, "couldn't resolve the comment");
	return normalizeCanvas(data);
}

/** Records comments the chat sent to the agent, so the composer stops offering them. */
export async function markCanvasCommentsSent(sessionId: string, ids: string[]): Promise<SessionCanvas> {
	const { data, error } = await apiClient.POST("/api/v1/sessions/{sessionId}/canvas/comments/sent", { params: { path: { sessionId } }, body: { ids } });
	if (error || !data) throw apiErrorException(error, "couldn't mark the comments sent");
	return normalizeCanvas(data);
}

/** A frame's page as the agent wrote it (or a design edit saved it), with the frame revision it belongs to. */
export async function readCanvasFramePage(sessionId: string, frameId: string): Promise<{ html: string; revision: number }> {
	const { data, error } = await apiClient.GET("/api/v1/sessions/{sessionId}/canvas/frames/{frameId}/source", { params: { path: { sessionId, frameId } } });
	if (error || !data) throw apiErrorException(error, "couldn't read the frame");
	return { html: data.html, revision: data.revision };
}

/** A frame's page as the agent wrote it (or a design edit saved it). */
export async function readCanvasFrameSource(sessionId: string, frameId: string): Promise<string> {
	return (await readCanvasFramePage(sessionId, frameId)).html;
}

/**
 * Replaces a frame's page, leaving its place and size; resolves to the canvas
 * after the change. The daemon refuses it (CANVAS_FRAME_CHANGED) when the frame
 * was written again after `baseRevision`, the revision the page was read at.
 */
export async function saveCanvasFrameHtml(sessionId: string, frameId: string, html: string, baseRevision: number): Promise<SessionCanvas> {
	const { data, error } = await apiClient.POST("/api/v1/sessions/{sessionId}/canvas/frames", { params: { path: { sessionId } }, body: { frames: [{ id: frameId, html, baseRevision }] } });
	if (error || !data) throw apiErrorException(error, "couldn't save the frame");
	return normalizeCanvas(data.canvas);
}

/** Where a frame's page is served, versioned so a rewrite reloads it. */
export function canvasFrameUrl(sessionId: string, frame: Pick<CanvasFrame, "id" | "revision">): string {
	return `${getApiBaseUrl()}/api/v1/sessions/${encodeURIComponent(sessionId)}/canvas/frames/${encodeURIComponent(frame.id)}?v=${frame.revision}`;
}

export const sessionCanvasQueryOptions = (sessionId: string) => ({
	queryKey: sessionCanvasQueryKey(sessionId),
	queryFn: ({ signal }: { signal: AbortSignal }) => fetchCanvas(sessionId, signal),
});

/**
 * A local session's design canvas, kept current while the agent draws: the
 * daemon's canvas stream sends invalidation edges and each rereads the canvas.
 * With live false it only reads the shared query, for a view shown beside one
 * that keeps it current (the inspector's).
 */
export function useSessionCanvas(sessionId: string | undefined, enabled: boolean, live = true) {
	const queryClient = useQueryClient();
	const active = enabled && Boolean(sessionId);
	useEffect(() => {
		if (!active || !live || !sessionId) return;
		return openCanvasStream(sessionId, () => {
			void queryClient.invalidateQueries({ queryKey: sessionCanvasQueryKey(sessionId) });
		});
	}, [active, live, queryClient, sessionId]);
	return useQuery({
		...sessionCanvasQueryOptions(sessionId ?? ""),
		enabled: active,
		// The stream invalidates on every change; nothing else needs a refetch.
		staleTime: Number.POSITIVE_INFINITY,
		retry: 1,
	});
}

/** Stands in where a composer renders without the app's query client (component tests); never fetches. */
const detachedQueryClient = new QueryClient();

/**
 * The canvas as the chat composer needs it: the comments waiting to be sent,
 * while the canvas is on. No live stream of its own: the Canvas tab writes each
 * new comment into the same query, and a refocus catches anything else.
 * Returns the query client the comments live in, for the composer's writes.
 */
export function useComposerCanvas(sessionId: string | undefined, wanted: boolean) {
	const appClient = useContext(QueryClientContext);
	const client = appClient ?? detachedQueryClient;
	const developerMode = useUiStore((state) => state.developerMode);
	// The shell polls settings into the cache ("settings", useSettingsPolling).
	// The composer reads that entry straight from the cache: an observer, even a
	// disabled one, would hand the shared query its own fetch function.
	const canvasOn = useSyncExternalStore(
		useCallback((onChange) => client.getQueryCache().subscribe(onChange), [client]),
		() => client.getQueryData<{ canvas?: boolean }>(["settings"])?.canvas === true,
	);
	const query = useQuery({
		queryKey: sessionCanvasQueryKey(sessionId ?? ""),
		queryFn: ({ signal }) => fetchCanvas(sessionId ?? "", signal),
		enabled: Boolean(appClient) && developerMode && canvasOn && wanted && Boolean(sessionId),
		staleTime: 30_000,
		retry: false,
	}, client);
	return { query, client };
}

function openCanvasStream(sessionId: string, onChange: () => void): () => void {
	let disposed = false;
	let source: EventSource | undefined;
	let sourceBaseUrl: string | undefined;
	let failures = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	const close = () => {
		if (retry) clearTimeout(retry);
		retry = undefined;
		source?.close();
		source = undefined;
		sourceBaseUrl = undefined;
	};
	const connect = () => {
		if (disposed || !hasTrustedApiBaseUrl() || typeof EventSource === "undefined") return;
		const baseUrl = getApiBaseUrl();
		if (sourceBaseUrl === baseUrl && (source || retry)) return;
		close();
		sourceBaseUrl = baseUrl;
		const next = new EventSource(`${eventStreamBaseUrl(baseUrl)}/api/v1/sessions/${encodeURIComponent(sessionId)}/canvas/events`);
		source = next;
		// Ready also covers a change made before the stream opened.
		next.addEventListener("ready", () => {
			failures = 0;
			onChange();
		});
		next.addEventListener("canvas_changed", onChange);
		next.onerror = () => {
			if (disposed || source !== next || next.readyState !== EVENTSOURCE_CLOSED) return;
			next.close();
			source = undefined;
			failures += 1;
			retry = setTimeout(() => {
				retry = undefined;
				connect();
			}, computeSseRetryDelayMs(failures));
		};
	};
	const stopBaseUrl = subscribeApiBaseUrl(connect);
	connect();
	return () => {
		disposed = true;
		stopBaseUrl();
		close();
	};
}

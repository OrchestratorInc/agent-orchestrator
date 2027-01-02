import { apiClient, apiErrorCode } from "../../lib/api-client";
import { HOST_UNREACHABLE_CODES } from "../../lib/hosts";

type Result = { data?: { contentJson: string }; error?: unknown; response?: { status: number } };

/** Keeps in-flight writes ordered across tab switches and component remounts. */
function createSideChatDraftWriter(client: () => typeof apiClient) {
	const writes = new Map<string, Promise<unknown>>();
	function enqueue<T>(sessionId: string, sideId: string, operation: () => Promise<T>): Promise<T> {
		const key = JSON.stringify([sessionId, sideId]);
		const previous = writes.get(key) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(operation);
		writes.set(key, next);
		void next
			.finally(() => {
				if (writes.get(key) === next) writes.delete(key);
			})
			.catch(() => undefined);
		return next;
	}
	const put = async (sessionId: string, sideId: string, contentJson: string): Promise<Result> => {
		const { error, response } = await client().PUT("/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/draft", {
			params: { path: { sessionId, sideId } },
			body: { contentJson },
		});
		return { error, response };
	};
	const get = (sessionId: string, sideId: string): Promise<Result> =>
		client().GET("/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/draft", {
			params: { path: { sessionId, sideId } },
		});
	return {
		enqueue, put, get,
		save: (sessionId: string, sideId: string, contentJson: string, isCurrent = () => true) =>
			enqueue(sessionId, sideId, async (): Promise<Result> => {
				// A queued autosave may outlive the tab while an earlier write finishes.
				if (!isCurrent()) return { error: undefined };
				return await put(sessionId, sideId, contentJson);
			}),
		read: (sessionId: string, sideId: string) => enqueue(sessionId, sideId, () => get(sessionId, sideId)),
	};
}

const local = createSideChatDraftWriter(() => apiClient);
export const saveSideChatDraft = local.save;
export const readSideChatDraft = local.read;

const COPY_PREFIX = "ao.remoteSideChatDraft:";
/** The side chat is gone or can never take this text, so sending it again is pointless. */
const PERMANENT_REJECTIONS = new Set([400, 404, 410, 413, 422]);
const settled = ({ error, response }: Result) => !error || (response !== undefined && PERMANENT_REJECTIONS.has(response.status));

/** Drafts on another machine, with a copy kept here until that machine has it. */
export function createRemoteSideChatDrafts(hostId: string, client: () => typeof apiClient) {
	const writer = createSideChatDraftWriter(client);
	const memory = new Map<string, string>();
	const prefix = (sessionId: string) => `${COPY_PREFIX}${encodeURIComponent(hostId)}:${encodeURIComponent(sessionId)}:`;
	const copyKey = (sessionId: string, sideId: string) => `${prefix(sessionId)}${encodeURIComponent(sideId)}`;
	const copy = (key: string) => {
		if (memory.has(key)) return memory.get(key);
		try { return localStorage.getItem(key) ?? undefined; } catch { return undefined; }
	};
	const keep = (key: string, contentJson: string) => {
		memory.set(key, contentJson);
		try { localStorage.setItem(key, contentJson); } catch {
			try { localStorage.removeItem(key); } catch { /* the copy in memory remains */ }
		}
	};
	const drop = (key: string) => {
		memory.delete(key);
		try { localStorage.removeItem(key); } catch { /* nothing was stored */ }
	};
	/** Undefined when the machine did not answer. */
	const reach = async (request: () => Promise<Result>): Promise<Result | undefined> => {
		try {
			const result = await request();
			return result.error && HOST_UNREACHABLE_CODES.has(apiErrorCode(result.error)) ? undefined : result;
		} catch { return undefined; }
	};
	const push = async (sessionId: string, sideId: string, key: string) => {
		const contentJson = copy(key);
		if (contentJson === undefined) return true;
		const result = await reach(() => writer.put(sessionId, sideId, contentJson));
		if (!result || !settled(result)) return false;
		drop(key);
		return true;
	};
	return {
		save: (sessionId: string, sideId: string, contentJson: string, isCurrent = () => true, durable = false) =>
			writer.enqueue(sessionId, sideId, async (): Promise<Result> => {
				if (!isCurrent()) return { error: undefined };
				const key = copyKey(sessionId, sideId);
				// A receipt must be on the machine before its question goes out.
				if (durable) {
					const result = await writer.put(sessionId, sideId, contentJson);
					if (!result.error) drop(key);
					return result;
				}
				const result = await reach(() => writer.put(sessionId, sideId, contentJson));
				if (!result) {
					keep(key, contentJson);
					return { error: undefined };
				}
				if (!result.error) drop(key);
				else if (!settled(result)) keep(key, contentJson);
				return result;
			}),
		read: (sessionId: string, sideId: string) =>
			writer.enqueue(sessionId, sideId, async (): Promise<Result> => {
				const key = copyKey(sessionId, sideId);
				const kept = copy(key);
				if (kept !== undefined && !(await push(sessionId, sideId, key))) return { data: { contentJson: kept } };
				return await writer.get(sessionId, sideId);
			}),
		/** Sends the copies kept while the machine was away. */
		sync: (sessionId: string) => {
			const start = prefix(sessionId);
			const keys = new Set([...memory.keys()].filter((key) => key.startsWith(start)));
			try {
				for (let index = 0; index < localStorage.length; index++) {
					const key = localStorage.key(index);
					if (key?.startsWith(start)) keys.add(key);
				}
			} catch { /* only the copies in memory remain */ }
			for (const key of keys) {
				const sideId = decodeURIComponent(key.slice(start.length));
				void writer.enqueue(sessionId, sideId, () => push(sessionId, sideId, key)).catch(() => undefined);
			}
		},
	};
}

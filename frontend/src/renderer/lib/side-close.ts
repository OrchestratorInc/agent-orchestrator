export const SIDE_CLOSE_PROTOCOL_VERSION = 1 as const;
export const SIDE_CLOSE_OPERATION_TIMEOUT_MS = 45_000;
export const SIDE_CLOSE_QUERY_TIMEOUT_MS = 3_000;
export type SideCloseStatus = "closing" | "rejected_open" | "unconfirmed" | "closed";
export interface SideCloseEntry {
	id: string;
	sessionId: string;
	label: string;
	version: number;
	operationId?: string;
	status: SideCloseStatus;
	error?: { code?: string; requestId?: string };
}
export interface SideCloseState {
	protocolVersion: typeof SIDE_CLOSE_PROTOCOL_VERSION;
	sessionId: string | null;
	epoch: string;
	revision: number;
	recovery: "ready" | "unavailable";
	sides: SideCloseEntry[];
}
export interface SideCloseRequest {
	sessionId: string;
	sideId: string;
	requestId: string;
	epoch: string;
	expectedVersion: number;
}

/**
 * Tracks the closes of one backend. `remove` resolves once the side chat is
 * gone and throws while it is still open.
 */
export function createSideCloser(remove: (sessionId: string, sideId: string) => Promise<void>, labelOf: (sideId: string) => string = () => "") {
	const epoch = crypto.randomUUID();
	let revision = 0;
	const entries = new Map<string, SideCloseEntry>();
	const listeners = new Set<(state: SideCloseState) => void>();
	const stateOf = (sessionId: string): SideCloseState => ({
		protocolVersion: SIDE_CLOSE_PROTOCOL_VERSION, sessionId, epoch, revision, recovery: "ready",
		sides: [...entries.values()].filter((entry) => entry.sessionId === sessionId),
	});
	const set = (entry: SideCloseEntry) => {
		entries.set(entry.id, entry);
		revision += 1;
		const state = stateOf(entry.sessionId);
		for (const listener of listeners) listener(state);
		return state;
	};
	return {
		closeState: async (sessionId: string) => stateOf(sessionId),
		onCloseStateChanged: (listener: (state: SideCloseState) => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		requestClose: async ({ sessionId, sideId, requestId, expectedVersion }: SideCloseRequest) => {
			const entry = { id: sideId, sessionId, label: labelOf(sideId), operationId: requestId };
			set({ ...entry, version: expectedVersion + 1, status: "closing" });
			try {
				await remove(sessionId, sideId);
			} catch (error) {
				const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
				return set({ ...entry, version: expectedVersion + 2, status: "rejected_open", error: { code } });
			}
			return set({ ...entry, version: expectedVersion + 2, status: "closed" });
		},
	};
}

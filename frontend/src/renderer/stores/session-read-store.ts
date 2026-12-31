import { useEffect } from "react";
import { create } from "zustand";

const STORAGE_KEY = "ao.sidebar.session-read";

type Stored = { baseline: number; readAt: Record<string, number> };

function load(): Stored {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
		if (saved && typeof saved === "object") {
			const { baseline, readAt } = saved as Partial<Stored>;
			if (typeof baseline === "number" && readAt && typeof readAt === "object") return { baseline, readAt };
		}
	} catch {}
	// First run: everything that already exists counts as read, so the sidebar
	// does not open with every row marked unread.
	return { baseline: Date.now(), readAt: {} };
}

function persist(state: Stored) {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
	} catch {}
}

export const sessionReadKey = (session: { id: string; hostId?: string }) => `${session.hostId ?? ""}:${session.id}`;

type SessionReadState = Stored & {
	/** The user has the session open: everything up to `at` is read. */
	markRead: (key: string, at: number) => void;
};

/** Which sessions the user has opened since they last changed. Survives restarts. */
export const useSessionReadStore = create<SessionReadState>((set, get) => {
	const initial = load();
	persist(initial);
	return {
		...initial,
		markRead: (key, at) => {
			const current = get();
			if ((current.readAt[key] ?? 0) >= at) return;
			const next = { baseline: current.baseline, readAt: { ...current.readAt, [key]: at } };
			persist(next);
			set(next);
		},
	};
});

type ReadSession = { id: string; hostId?: string; updatedAt: string };
type SharedRead = { updatedAt: string; replyAt?: string; readAt?: string; unread?: boolean };

/** What this app read of a session joined with what the person's other devices read; older daemons and control planes share none. */
export function sharedReadState(session: SharedRead, readHere: number): { readUntil: number; unread: boolean } {
	const readUntil = Math.max(readHere, Date.parse((session.unread === false ? session.replyAt : session.readAt) ?? "") || 0);
	const latest = Date.parse((session.unread === undefined ? session.updatedAt : session.replyAt) ?? "");
	return { readUntil, unread: session.unread !== false && latest > readUntil };
}

export function useMarkBotChatRead(session: ReadSession | undefined, assistantMessageTimes?: readonly number[]) {
	const markRead = useSessionReadStore((state) => state.markRead);
	useEffect(() => {
		if (!session) return;
		const updated = Date.parse(session.updatedAt);
		const through = Math.max(Number.isFinite(updated) ? updated : 0, ...(assistantMessageTimes ?? []));
		if (through > 0) markRead(sessionReadKey(session), through);
	}, [assistantMessageTimes, markRead, session]);
}

/** True when the session changed after the user last had it open. */
export function isSessionUnread(session: ReadSession, state: Stored): boolean {
	const updated = Date.parse(session.updatedAt);
	return Number.isFinite(updated) && updated > (state.readAt[sessionReadKey(session)] ?? state.baseline);
}

/** isSessionUnread for one session, re-rendering when its read time changes. */
export function useSessionUnread(session: ReadSession): boolean {
	const key = sessionReadKey(session);
	const readUntil = useSessionReadStore((state) => state.readAt[key] ?? state.baseline);
	const updated = Date.parse(session.updatedAt);
	return Number.isFinite(updated) && updated > readUntil;
}

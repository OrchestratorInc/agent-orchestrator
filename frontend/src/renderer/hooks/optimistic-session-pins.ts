import { sessionUiKey } from "../lib/hosts";
import type { WorkspaceSummary } from "../types/workspace";

export type SessionPin = { isPinned: boolean; pinnedAt: string | undefined };

type Entry = { token: number; stored: SessionPin; shown: SessionPin };

let lastToken = 0;
const entries = new Map<string, Entry>();

/** Shows `shown` over every read until settled. `stored` is what the daemon has now; an entry already in flight keeps its own. */
export function beginOptimisticPin(key: string, stored: SessionPin, shown: SessionPin): number {
	lastToken += 1;
	entries.set(key, { token: lastToken, stored: entries.get(key)?.stored ?? stored, shown });
	return lastToken;
}

/** Ends one change and returns the pin to show, or undefined when a newer change took over. */
export function settleOptimisticPin(key: string, token: number, stored?: SessionPin): SessionPin | undefined {
	const entry = entries.get(key);
	if (!entry) return undefined;
	if (stored) entry.stored = stored;
	if (entry.token !== token) return undefined;
	entries.delete(key);
	return entry.stored;
}

/** Stops showing a change still in flight and returns the pin from before it. */
export function dropOptimisticPin(key: string): SessionPin | undefined {
	const stored = entries.get(key)?.stored;
	entries.delete(key);
	return stored;
}

export function hasOptimisticPin(key: string): boolean {
	return entries.has(key);
}

export function applyOptimisticPins<T extends { id: string }>(sessions: T[], hostId?: string): T[] {
	if (entries.size === 0) return sessions;
	return sessions.map((session) => {
		const entry = entries.get(sessionUiKey(session.id, hostId));
		return entry ? { ...session, ...entry.shown } : session;
	});
}

export function applyOptimisticWorkspacePins(workspaces: WorkspaceSummary[]): WorkspaceSummary[] {
	if (entries.size === 0) return workspaces;
	return workspaces.map((workspace) => ({ ...workspace, sessions: applyOptimisticPins(workspace.sessions, workspace.hostId) }));
}

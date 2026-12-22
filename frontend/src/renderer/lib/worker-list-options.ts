import { useSyncExternalStore } from "react";
import { WORKER_GROUPS, isWorkerGroupOpenByDefault, type WorkerGroupId, type WorkerSort } from "./worker-groups";

/**
 * How the orchestrator inspector's Workers list reads: density, sort and which
 * groups are folded. The list's View menu and group headers write these, and
 * every orchestrator follows them. Remembered on this machine.
 */
export type WorkerListDensity = "comfortable" | "compact";

export type WorkerListOptions = {
	density: WorkerListDensity;
	sort: WorkerSort;
	/** Groups the user folded or opened, overriding their default. */
	groups: Partial<Record<WorkerGroupId, boolean>>;
};

const STORAGE_KEY = "ao.inspector.workers";
export const DEFAULT_WORKER_LIST_OPTIONS: WorkerListOptions = { density: "comfortable", sort: "urgency", groups: {} };

function read(saved: Record<string, unknown> | null): WorkerListOptions {
	const groups: WorkerListOptions["groups"] = {};
	const savedGroups = saved?.groups as Record<string, unknown> | undefined;
	for (const id of WORKER_GROUPS) {
		const open = savedGroups?.[id];
		if (typeof open === "boolean") groups[id] = open;
	}
	return {
		density: saved?.density === "compact" ? "compact" : "comfortable",
		sort: saved?.sort === "recent" || saved?.sort === "name" ? saved.sort : "urgency",
		groups,
	};
}

function createStore<T>(key: string, read: (saved: Record<string, unknown> | null) => T, fallback: T) {
	let current: T | undefined;
	const listeners = new Set<() => void>();
	const snapshot = (): T => {
		if (current === undefined) {
			try {
				current = read(JSON.parse(window.localStorage.getItem(key) ?? "{}") as Record<string, unknown> | null);
			} catch {
				current = fallback;
			}
		}
		return current;
	};
	return {
		snapshot,
		write(next: T): void {
			current = next;
			try {
				window.localStorage.setItem(key, JSON.stringify(current));
			} catch {
				// The choice still holds until the window closes.
			}
			for (const listener of listeners) listener();
		},
		reset(): void {
			current = undefined;
			for (const listener of listeners) listener();
		},
		subscribe(listener: () => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

const workers = createStore(STORAGE_KEY, read, DEFAULT_WORKER_LIST_OPTIONS);
const snapshot = workers.snapshot;
const write = workers.write;

export function setWorkerListDensity(density: WorkerListDensity): void {
	write({ ...snapshot(), density });
}

export function setWorkerListSort(sort: WorkerSort): void {
	write({ ...snapshot(), sort });
}

export function setWorkerGroupOpen(id: WorkerGroupId, open: boolean): void {
	write({ ...snapshot(), groups: { ...snapshot().groups, [id]: open } });
}

export function isWorkerGroupOpen(options: WorkerListOptions, id: WorkerGroupId): boolean {
	return options.groups[id] ?? isWorkerGroupOpenByDefault(id);
}

/** Drops what was read, so a test starts from storage again. */
export function resetWorkerListOptionsForTests(): void {
	workers.reset();
	sessions.reset();
}

export function useWorkerListOptions(): WorkerListOptions {
	return useSyncExternalStore(workers.subscribe, workers.snapshot);
}

/** How a bot panel's Sessions list reads. One flat list, newest first unless the user picks another order. */
export type SessionListOptions = Pick<WorkerListOptions, "density" | "sort">;

const sessions = createStore<SessionListOptions>(
	"ao.botPanel.sessions",
	(saved) => ({
		density: saved?.density === "compact" ? "compact" : "comfortable",
		sort: saved?.sort === "urgency" || saved?.sort === "name" ? saved.sort : "recent",
	}),
	{ density: "comfortable", sort: "recent" },
);

export function setSessionListDensity(density: WorkerListDensity): void {
	sessions.write({ ...sessions.snapshot(), density });
}

export function setSessionListSort(sort: WorkerSort): void {
	sessions.write({ ...sessions.snapshot(), sort });
}

export function useSessionListOptions(): SessionListOptions {
	return useSyncExternalStore(sessions.subscribe, sessions.snapshot);
}

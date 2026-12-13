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

function read(): WorkerListOptions {
	try {
		const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown> | null;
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
	} catch {
		return DEFAULT_WORKER_LIST_OPTIONS;
	}
}

let current: WorkerListOptions | undefined;
const listeners = new Set<() => void>();

function snapshot(): WorkerListOptions {
	current ??= read();
	return current;
}

function write(next: WorkerListOptions): void {
	current = next;
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
	} catch {
		// The choice still holds until the window closes.
	}
	for (const listener of listeners) listener();
}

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
	current = undefined;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useWorkerListOptions(): WorkerListOptions {
	return useSyncExternalStore(subscribe, snapshot);
}

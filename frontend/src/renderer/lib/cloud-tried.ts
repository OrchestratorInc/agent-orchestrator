import { create } from "zustand";

/**
 * Projects whose sessions someone has already tried moving between this
 * computer and Orchestrator Cloud, on this device. Until a project is marked,
 * the Quick Details "where it runs" menu wears a notification badge to
 * invite the first try. Opening that menu or opening a move from anywhere marks the project.
 */
const storageKey = "ao.cloudTriedProjects";

function load(): Record<string, true> {
	try {
		const raw = typeof window === "undefined" ? null : window.localStorage?.getItem(storageKey);
		const ids: unknown = raw ? JSON.parse(raw) : [];
		if (!Array.isArray(ids)) return {};
		return Object.fromEntries(ids.filter((id): id is string => typeof id === "string").map((id) => [id, true as const]));
	} catch {
		return {};
	}
}

interface CloudTriedState {
	tried: Record<string, true>;
	markTried(projectId: string): void;
}

export const useCloudTriedStore = create<CloudTriedState>((set, get) => ({
	tried: load(),
	markTried(projectId) {
		if (!projectId || get().tried[projectId]) return;
		const tried = { ...get().tried, [projectId]: true as const };
		try {
			window.localStorage?.setItem(storageKey, JSON.stringify(Object.keys(tried)));
		} catch {
			// Storage full or unavailable: the dot just comes back next launch.
		}
		set({ tried });
	},
}));

export function useCloudTried(projectId: string): boolean {
	return useCloudTriedStore((state) => state.tried[projectId] === true);
}

export function markCloudTried(projectId: string): void {
	useCloudTriedStore.getState().markTried(projectId);
}

/** Forgets every project, for tests. */
export function resetCloudTried(): void {
	try {
		window.localStorage?.removeItem(storageKey);
	} catch {
		// Nothing stored.
	}
	useCloudTriedStore.setState({ tried: {} });
}

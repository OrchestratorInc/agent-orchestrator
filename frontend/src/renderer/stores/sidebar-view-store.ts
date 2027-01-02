import { create } from "zustand";
import { CHAT_FLASH_MS } from "../lib/chat-flash";
import type { GroupOrder } from "../lib/sidebar-order";
import { newestActiveOrchestrator, type WorkspaceSummary } from "../types/workspace";

/** Compact: one line per session. Detailed: a second line with project and agent. */
export type SidebarDensity = "compact" | "detailed";

/** Orchestrators by their last message, newest first, by project name, or in the user's dragged order. */
export type SidebarOrchestratorSort = "recent" | "name" | "manual";

/** Standalone sessions by their last message, by title, or in the user's dragged order. Workers follow the Orchestrators sort. */
export type SidebarSessionSort = SidebarOrchestratorSort;

export const SIDEBAR_DENSITY_STORAGE_KEY = "ao.sidebar.density";
export const SIDEBAR_ORCHESTRATORS_STORAGE_KEY = "ao.sidebar.orchestrators";
export const SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY = "ao.sidebar.orchestrator-order";
export const SIDEBAR_ORCHESTRATOR_DENSITY_STORAGE_KEY = "ao.sidebar.orchestrator-density";
export const SIDEBAR_ORCHESTRATOR_SORT_STORAGE_KEY = "ao.sidebar.orchestrator-sort";
export const SIDEBAR_ORCHESTRATOR_ACTIVITY_STORAGE_KEY = "ao.sidebar.orchestrator-activity";
export const SIDEBAR_PINNED_ORCHESTRATORS_STORAGE_KEY = "ao.sidebar.pinned-orchestrators";
/** Not `ao.sidebar.collapsed-folders`: that key belonged to the removed global folders. */
export const SIDEBAR_COLLAPSED_PROJECT_FOLDERS_STORAGE_KEY = "ao.sidebar.collapsed-project-folders";
export const SIDEBAR_SESSION_SORT_STORAGE_KEY = "ao.sidebar.session-sort";
export const SIDEBAR_SESSION_ORDERS_STORAGE_KEY = "ao.sidebar.session-orders";
const FOLDER_ORDERS_KEY = "ao.sidebar.folder-orders";
const SIDEBAR_NOTIFICATIONS_HEIGHT_STORAGE_KEY = "ao.sidebar.notifications-height";
export const SIDEBAR_ORCHESTRATORS_HEIGHT_STORAGE_KEY = "ao.sidebar.orchestrators-height";

const EXPANDED_BOTS_KEY = "ao.sidebar.expanded-orchestrators";
const SESSIONS_OPEN_KEY = "ao.sidebar.sessions-open";
const SHARED_OPEN_KEY = "ao.sidebar.shared-open";
const COLLAPSED_SHARERS_KEY = "ao.sidebar.collapsed-sharers";
const PINNED_OPEN_KEY = "ao.sidebar.pinned-open";
const COLLAPSED_PLACES_KEY = "ao.sidebar.collapsed-places";
const LEGACY_COLLAPSED_HOSTS_KEY = "ao.sidebar.collapsed-hosts";
const PLACE_ORDER_KEY = "ao.sidebar.place-order";
const COMBINE_PROJECTS_KEY = "ao.sidebar.combine-projects";

/** The `sessionOrders` group of the Standalone sessions list. */
export const STANDALONE_SESSIONS_GROUP = "@sidebar/standalone";

/** The `sessionOrders` group of one sharer's sessions in the Shared with you list. */
export function sharedSessionsGroup(sharerKey: string): string {
	return `@sidebar/shared:${sharerKey}`;
}

const DENSITY_VALUES: readonly SidebarDensity[] = ["compact", "detailed"];
const ORCHESTRATOR_SORT_VALUES: readonly SidebarOrchestratorSort[] = ["recent", "name", "manual"];

function read(key: string): unknown {
	try {
		return JSON.parse(window.localStorage.getItem(key) ?? "null");
	} catch {
		return null;
	}
}

function write(key: string, value: unknown) {
	try {
		window.localStorage.setItem(key, JSON.stringify(value));
	} catch {}
}

function readChoice<T extends string>(key: string, values: readonly T[], fallback: T): T {
	const saved = read(key);
	return values.includes(saved as T) ? (saved as T) : fallback;
}

function readStringSet(key: string): string[] {
	const saved = read(key);
	return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
}

function readCollapsedPlaces(): string[] {
	const saved = read(COLLAPSED_PLACES_KEY) === null
		? readStringSet(LEGACY_COLLAPSED_HOSTS_KEY).map((hostId) => `host:${hostId}`)
		: readStringSet(COLLAPSED_PLACES_KEY);
	return [...new Set(saved)];
}

function readExpandedBots() {
	const saved = read(EXPANDED_BOTS_KEY);
	const expanded = new Map<string, boolean>();
	if (saved && typeof saved === "object" && !Array.isArray(saved)) {
		for (const [key, value] of Object.entries(saved)) {
			if (typeof value === "boolean") expanded.set(key, value);
		}
	}
	return expanded;
}

function readIds(value: unknown): string[] {
	return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string"))] : [];
}

function readSessionOrders(): Record<string, GroupOrder> {
	const saved = read(SIDEBAR_SESSION_ORDERS_STORAGE_KEY);
	if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
	const out: Record<string, GroupOrder> = {};
	for (const [key, value] of Object.entries(saved as Record<string, unknown>)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const { pinned, rest } = value as Record<string, unknown>;
		out[key] = { pinned: readIds(pinned), rest: readIds(rest) };
	}
	return out;
}

function readFolderOrders(): Record<string, string[]> {
	const saved = read(FOLDER_ORDERS_KEY);
	if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
	return Object.fromEntries(Object.entries(saved).map(([key, ids]) => [key, readIds(ids)]));
}

function readNumberRecord(key: string): Record<string, number> {
	const saved = read(key);
	if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
	const out: Record<string, number> = {};
	for (const [k, v] of Object.entries(saved as Record<string, unknown>)) {
		if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
	}
	return out;
}

export function orchestratorActivityTime(project: WorkspaceSummary, optimisticAt?: number): number {
	const orchestrator = newestActiveOrchestrator(project.sessions);
	const serverAt = orchestrator
		? Math.max(
			Date.parse(orchestrator.lastInteractionAt ?? "") || 0,
			Date.parse(orchestrator.lastUserMessageAt ?? "") || 0,
			Date.parse(orchestrator.updatedAt ?? "") || 0,
			Date.parse(orchestrator.createdAt ?? "") || 0,
		)
		: 0;
	return Math.max(serverAt, optimisticAt ?? 0);
}

/** A folder being named: it is saved, with these sessions in it, once it has a name. */
export type FolderDraft = { scopeKey: string; sessionKeys: readonly string[] };

/** A worker spawned while the app runs: when it showed up, and whether the person has opened it since. */
export type NewWorker = { addedAt: number; opened: boolean };

type SidebarViewState = {
	/** Workers spawned while the app runs, by session key, until the person has opened one and then opened something else. Not kept. */
	newWorkers: ReadonlyMap<string, NewWorker>;
	/** New workers whose row flashes, for CHAT_FLASH_MS after they show up. */
	flashingWorkers: ReadonlySet<string>;
	addNewWorkers: (keys: readonly string[]) => void;
	/** Marks the open session as seen, and forgets the new workers seen before it. */
	noteSessionOpened: (key: string | undefined) => void;
	combineProjects: boolean;
	setCombineProjects: (combine: boolean) => void;
	/** Ids of the closed session folders. The daemon keeps the folders themselves. */
	collapsedFolders: ReadonlySet<string>;
	setFolderCollapsed: (folderId: string, collapsed: boolean) => void;
	/** Each list's dragged folder order, by folder scope key. Folders it does not name come after the ones it does. */
	folderOrders: Readonly<Record<string, readonly string[]>>;
	setFolderOrder: (scopeKey: string, order: readonly string[]) => void;
	folderDraft: FolderDraft | null;
	setFolderDraft: (draft: FolderDraft | null) => void;
	editingFolderId: string | null;
	setEditingFolderId: (folderId: string | null) => void;
	expandedBots: ReadonlyMap<string, boolean>;
	setWorkersExpanded: (key: string, expanded: boolean | undefined) => void;
	sessionsOpen: boolean;
	setSessionsOpen: (open: boolean) => void;
	sharedOpen: boolean;
	setSharedOpen: (open: boolean) => void;
	/** Sharers whose sessions the Shared with you list folds under their label. */
	collapsedSharers: string[];
	setSharerCollapsed: (sharerKey: string, collapsed: boolean) => void;
	/** Place groups (local, cloud, host:<id>) whose orchestrators the Orchestrators list folds under their heading. */
	collapsedPlaces: string[];
	setPlaceCollapsed: (placeKey: string, collapsed: boolean) => void;
	/** The order of the Orchestrators list's place groups (This computer, Cloud, each machine), by place key. */
	placeOrder: string[];
	setPlaceOrder: (order: readonly string[]) => void;
	density: SidebarDensity;
	orchestratorDensity: SidebarDensity;
	/**
	 * Projects added to the Orchestrators list, in the order added. Every
	 * orchestrator the person owns is listed anyway; this keeps shared and
	 * teammates' ones the person messaged here.
	 */
	orchestratorProjectIds: string[] | null;
	orchestratorOrder: string[];
	orchestratorSort: SidebarOrchestratorSort;
	orchestratorActivityAt: Record<string, number>;
	/** Orchestrators pinned above the rest of the list, newest pin first. */
	pinnedOrchestratorIds: string[];
	setOrchestratorPinned: (projectId: string, pinned: boolean) => void;
	setPinnedOrchestratorOrder: (order: readonly string[]) => void;
	pinnedOpen: boolean;
	setPinnedOpen: (open: boolean) => void;
	setOrchestratorDensity: (density: SidebarDensity) => void;
	setOrchestratorSort: (sort: SidebarOrchestratorSort) => void;
	setOrchestratorOrder: (order: readonly string[]) => void;
	setDensity: (density: SidebarDensity) => void;
	sessionSort: SidebarSessionSort;
	setSessionSort: (sort: SidebarSessionSort) => void;
	/** Each session list's dragged order, keyed by its group: an orchestrator's key for its workers, STANDALONE_SESSIONS_GROUP, or a sharedSessionsGroup. */
	sessionOrders: Readonly<Record<string, GroupOrder>>;
	setSessionOrders: (orders: Readonly<Record<string, GroupOrder>>) => void;
	/** Records optimistic activity so the orchestrator moves to the top immediately. */
	touchOrchestrator: (projectId: string, at?: number, options?: { ensureListed?: boolean }) => void;
	/** Takes the project's orchestrator off the list; the orchestrator itself keeps running. */
	removeOrchestrator: (projectId: string, shown: readonly string[]) => void;
	/**
	 * The height, in px, the Orchestrators section takes once the divider
	 * under it has been dragged; Sessions takes the rest. Null: the two share the
	 * sidebar on their own.
	 */
	orchestratorsHeight: number | null;
	setOrchestratorsHeight: (height: number | null) => void;
	notificationsHeight: number | null;
	setNotificationsHeight: (height: number | null) => void;
};

function normalizeHeight(height: unknown): number | null {
	return typeof height === "number" && Number.isFinite(height) && height >= 1 ? Math.round(height) : null;
}

function readHeight(key: string): number | null {
	return normalizeHeight(read(key));
}

/**
 * The sidebar's view choices, kept in this app only (Electron's userData lives
 * under ~/.ao).
 */
export const useSidebarViewStore = create<SidebarViewState>((set, get) => ({
	newWorkers: new Map(),
	flashingWorkers: new Set(),
	addNewWorkers: (keys) => {
		if (keys.length === 0) return;
		const addedAt = Date.now();
		const newWorkers = new Map(get().newWorkers);
		const flashingWorkers = new Set(get().flashingWorkers);
		for (const key of keys) {
			newWorkers.set(key, { addedAt, opened: false });
			flashingWorkers.add(key);
		}
		set({ newWorkers, flashingWorkers });
		setTimeout(() => {
			const flashing = new Set(get().flashingWorkers);
			for (const key of keys) flashing.delete(key);
			set({ flashingWorkers: flashing });
		}, CHAT_FLASH_MS);
	},
	noteSessionOpened: (key) => {
		const current = get().newWorkers;
		let next: Map<string, NewWorker> | undefined;
		for (const [worker, state] of current) {
			if (worker === key ? state.opened : !state.opened) continue;
			next ??= new Map(current);
			if (worker === key) next.set(worker, { ...state, opened: true });
			else next.delete(worker);
		}
		if (next) set({ newWorkers: next });
	},
	collapsedFolders: new Set(readStringSet(SIDEBAR_COLLAPSED_PROJECT_FOLDERS_STORAGE_KEY)),
	setFolderCollapsed: (folderId, collapsed) => {
		if (get().collapsedFolders.has(folderId) === collapsed) return;
		const collapsedFolders = new Set(get().collapsedFolders);
		if (collapsed) collapsedFolders.add(folderId);
		else collapsedFolders.delete(folderId);
		write(SIDEBAR_COLLAPSED_PROJECT_FOLDERS_STORAGE_KEY, [...collapsedFolders]);
		set({ collapsedFolders });
	},
	folderOrders: readFolderOrders(),
	setFolderOrder: (scopeKey, order) => {
		const next = { ...get().folderOrders, [scopeKey]: [...new Set(order)] };
		write(FOLDER_ORDERS_KEY, next);
		set({ folderOrders: next });
	},
	folderDraft: null,
	setFolderDraft: (folderDraft) => set({ folderDraft }),
	editingFolderId: null,
	setEditingFolderId: (editingFolderId) => set({ editingFolderId }),
	expandedBots: readExpandedBots(),
	setWorkersExpanded: (key, expanded) => {
		if (get().expandedBots.get(key) === expanded) return;
		const expandedBots = new Map(get().expandedBots);
		if (expanded === undefined) expandedBots.delete(key);
		else expandedBots.set(key, expanded);
		write(EXPANDED_BOTS_KEY, Object.fromEntries(expandedBots));
		set({ expandedBots });
	},
	sessionsOpen: read(SESSIONS_OPEN_KEY) !== false,
	setSessionsOpen: (sessionsOpen) => {
		write(SESSIONS_OPEN_KEY, sessionsOpen);
		set({ sessionsOpen });
	},
	sharedOpen: read(SHARED_OPEN_KEY) !== false,
	setSharedOpen: (sharedOpen) => {
		write(SHARED_OPEN_KEY, sharedOpen);
		set({ sharedOpen });
	},
	collapsedSharers: readStringSet(COLLAPSED_SHARERS_KEY),
	setSharerCollapsed: (sharerKey, collapsed) => {
		const current = get().collapsedSharers;
		if (current.includes(sharerKey) === collapsed) return;
		const next = collapsed ? [...current, sharerKey] : current.filter((key) => key !== sharerKey);
		write(COLLAPSED_SHARERS_KEY, next);
		set({ collapsedSharers: next });
	},
	combineProjects: read(COMBINE_PROJECTS_KEY) === true,
	setCombineProjects: (combineProjects) => {
		write(COMBINE_PROJECTS_KEY, combineProjects);
		set({ combineProjects });
	},
	collapsedPlaces: readCollapsedPlaces(),
	placeOrder: readStringSet(PLACE_ORDER_KEY),
	setPlaceOrder: (order) => {
		const next = [...order];
		write(PLACE_ORDER_KEY, next);
		set({ placeOrder: next });
	},
	setPlaceCollapsed: (placeKey, collapsed) => {
		const current = get().collapsedPlaces;
		if (current.includes(placeKey) === collapsed) return;
		const next = collapsed ? [...current, placeKey] : current.filter((key) => key !== placeKey);
		write(COLLAPSED_PLACES_KEY, next);
		set({ collapsedPlaces: next });
	},
	density: readChoice(SIDEBAR_DENSITY_STORAGE_KEY, DENSITY_VALUES, "compact"),
	orchestratorProjectIds: read(SIDEBAR_ORCHESTRATORS_STORAGE_KEY) === null ? null : readStringSet(SIDEBAR_ORCHESTRATORS_STORAGE_KEY),
	orchestratorOrder: readStringSet(SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY),
	orchestratorDensity: readChoice(SIDEBAR_ORCHESTRATOR_DENSITY_STORAGE_KEY, DENSITY_VALUES, "detailed"),
	orchestratorSort: readChoice(SIDEBAR_ORCHESTRATOR_SORT_STORAGE_KEY, ORCHESTRATOR_SORT_VALUES, "recent"),
	orchestratorActivityAt: readNumberRecord(SIDEBAR_ORCHESTRATOR_ACTIVITY_STORAGE_KEY),
	pinnedOrchestratorIds: [...new Set(readStringSet(SIDEBAR_PINNED_ORCHESTRATORS_STORAGE_KEY))],
	setOrchestratorPinned: (projectId, pinned) => {
		const current = get().pinnedOrchestratorIds;
		if (current.includes(projectId) === pinned) return;
		const next = pinned ? [projectId, ...current] : current.filter((id) => id !== projectId);
		write(SIDEBAR_PINNED_ORCHESTRATORS_STORAGE_KEY, next);
		set({ pinnedOrchestratorIds: next });
	},
	setPinnedOrchestratorOrder: (order) => {
		const next = [...new Set(order)];
		write(SIDEBAR_PINNED_ORCHESTRATORS_STORAGE_KEY, next);
		set({ pinnedOrchestratorIds: next });
	},
	pinnedOpen: read(PINNED_OPEN_KEY) !== false,
	setPinnedOpen: (pinnedOpen) => {
		write(PINNED_OPEN_KEY, pinnedOpen);
		set({ pinnedOpen });
	},
	setOrchestratorDensity: (orchestratorDensity) => {
		write(SIDEBAR_ORCHESTRATOR_DENSITY_STORAGE_KEY, orchestratorDensity);
		set({ orchestratorDensity });
	},
	setOrchestratorSort: (orchestratorSort) => {
		write(SIDEBAR_ORCHESTRATOR_SORT_STORAGE_KEY, orchestratorSort);
		set({ orchestratorSort });
	},
	setOrchestratorOrder: (order) => {
		const next = [...new Set(order)];
		write(SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY, next);
		write(SIDEBAR_ORCHESTRATOR_SORT_STORAGE_KEY, "manual");
		set({ orchestratorOrder: next, orchestratorSort: "manual" });
	},
	setDensity: (density) => {
		write(SIDEBAR_DENSITY_STORAGE_KEY, density);
		set({ density });
	},
	sessionSort: readChoice(SIDEBAR_SESSION_SORT_STORAGE_KEY, ORCHESTRATOR_SORT_VALUES, "recent"),
	setSessionSort: (sessionSort) => {
		write(SIDEBAR_SESSION_SORT_STORAGE_KEY, sessionSort);
		set({ sessionSort });
	},
	sessionOrders: readSessionOrders(),
	setSessionOrders: (orders) => {
		const next = { ...get().sessionOrders, ...orders };
		write(SIDEBAR_SESSION_ORDERS_STORAGE_KEY, next);
		set({ sessionOrders: next });
	},
	touchOrchestrator: (projectId, at = Date.now(), options) => {
		const state = get();
		const prev = state.orchestratorActivityAt[projectId] ?? 0;
		const nextAt = Math.max(prev, at);
		const activityChanged = nextAt !== prev;
		const nextActivity = activityChanged
			? { ...state.orchestratorActivityAt, [projectId]: nextAt }
			: state.orchestratorActivityAt;
		let nextIds = state.orchestratorProjectIds;
		let idsChanged = false;
		if (options?.ensureListed && !(nextIds ?? []).includes(projectId)) {
			nextIds = [...(nextIds ?? []), projectId];
			idsChanged = true;
		}
		let nextOrder = state.orchestratorOrder;
		let orderChanged = false;
		if (options?.ensureListed && state.orchestratorSort === "manual" && !nextOrder.includes(projectId)) {
			nextOrder = [projectId, ...nextOrder];
			orderChanged = true;
		}
		if (!activityChanged && !idsChanged && !orderChanged) return;
		if (activityChanged) write(SIDEBAR_ORCHESTRATOR_ACTIVITY_STORAGE_KEY, nextActivity);
		if (idsChanged) write(SIDEBAR_ORCHESTRATORS_STORAGE_KEY, nextIds);
		if (orderChanged) write(SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY, nextOrder);
		set({
			orchestratorActivityAt: nextActivity,
			orchestratorProjectIds: nextIds,
			orchestratorOrder: nextOrder,
		});
	},
	removeOrchestrator: (projectId, shown) => {
		const next = (get().orchestratorProjectIds ?? shown).filter((id) => id !== projectId);
		write(SIDEBAR_ORCHESTRATORS_STORAGE_KEY, next);
		const currentOrder = get().orchestratorOrder;
		const hasOrder = currentOrder.includes(projectId);
		const nextOrder = hasOrder ? currentOrder.filter((id) => id !== projectId) : currentOrder;
		if (hasOrder) write(SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY, nextOrder);
		const currentActivity = get().orchestratorActivityAt;
		const hasActivity = projectId in currentActivity;
		let nextActivity = currentActivity;
		if (hasActivity) {
			const { [projectId]: _, ...rest } = currentActivity;
			nextActivity = rest;
			write(SIDEBAR_ORCHESTRATOR_ACTIVITY_STORAGE_KEY, nextActivity);
		}
		const currentPins = get().pinnedOrchestratorIds;
		const nextPins = currentPins.includes(projectId) ? currentPins.filter((id) => id !== projectId) : currentPins;
		if (nextPins !== currentPins) write(SIDEBAR_PINNED_ORCHESTRATORS_STORAGE_KEY, nextPins);
		set({ orchestratorProjectIds: next, orchestratorOrder: nextOrder, orchestratorActivityAt: nextActivity, pinnedOrchestratorIds: nextPins });
	},
	notificationsHeight: readHeight(SIDEBAR_NOTIFICATIONS_HEIGHT_STORAGE_KEY),
	setNotificationsHeight: (height) => {
		const next = normalizeHeight(height);
		write(SIDEBAR_NOTIFICATIONS_HEIGHT_STORAGE_KEY, next);
		set({ notificationsHeight: next });
	},
	orchestratorsHeight: readHeight(SIDEBAR_ORCHESTRATORS_HEIGHT_STORAGE_KEY),
	setOrchestratorsHeight: (height) => {
		const next = normalizeHeight(height);
		write(SIDEBAR_ORCHESTRATORS_HEIGHT_STORAGE_KEY, next);
		set({ orchestratorsHeight: next });
	},
}));

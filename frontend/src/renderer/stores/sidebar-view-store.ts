import { create } from "zustand";
import { sessionUiKey } from "../lib/hosts";
import { isOrchestratorSession, newestActiveOrchestrator, sessionIsActive, type WorkspaceSummary } from "../types/workspace";

/** Compact: one line per session. Detailed: a second line with project and agent. */
export type SidebarDensity = "compact" | "detailed";

/** Orchestrators by their last message, newest first, by project name, or in the user's dragged order. */
export type SidebarOrchestratorSort = "recent" | "name" | "manual";

export const SIDEBAR_DENSITY_STORAGE_KEY = "ao.sidebar.density";
export const SIDEBAR_ORCHESTRATORS_STORAGE_KEY = "ao.sidebar.orchestrators";
export const SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY = "ao.sidebar.orchestrator-order";
export const SIDEBAR_ORCHESTRATOR_DENSITY_STORAGE_KEY = "ao.sidebar.orchestrator-density";
export const SIDEBAR_ORCHESTRATOR_SORT_STORAGE_KEY = "ao.sidebar.orchestrator-sort";
export const SIDEBAR_ORCHESTRATOR_ACTIVITY_STORAGE_KEY = "ao.sidebar.orchestrator-activity";
export const SIDEBAR_PINNED_ORCHESTRATORS_STORAGE_KEY = "ao.sidebar.pinned-orchestrators";
const SIDEBAR_NOTIFICATIONS_HEIGHT_STORAGE_KEY = "ao.sidebar.notifications-height";
export const SIDEBAR_ORCHESTRATORS_HEIGHT_STORAGE_KEY = "ao.sidebar.orchestrators-height";

const EXPANDED_BOTS_KEY = "ao.sidebar.expanded-orchestrators";
const SESSIONS_OPEN_KEY = "ao.sidebar.sessions-open";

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

function readNumberRecord(key: string): Record<string, number> {
	const saved = read(key);
	if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
	const out: Record<string, number> = {};
	for (const [k, v] of Object.entries(saved as Record<string, unknown>)) {
		if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
	}
	return out;
}

/** How far behind the latest orchestrator message a project still counts as in use. */
const RECENT_ORCHESTRATOR_MS = 28 * 24 * 60 * 60 * 1000;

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

/**
 * The projects whose orchestrator the person was using: messaged within four
 * weeks of their latest orchestrator message, so a break does not empty the
 * list. Cloud sessions carry no message time, so a live Cloud orchestrator
 * counts from its last update.
 */
export function recentOrchestratorProjectIds(
	projects: readonly WorkspaceSummary[],
	activityAt?: Readonly<Record<string, number>>,
): string[] {
	const used = projects.flatMap((project) => {
		// A shared project's orchestrator belongs to someone else.
		if (project.shared) return [];
		const key = sessionUiKey(project.id, project.hostId);
		const orchestrators = project.sessions.filter(isOrchestratorSession);
		const messaged = Math.max(0, ...orchestrators.map((session) => Date.parse(session.lastUserMessageAt ?? "") || 0));
		const cloudUpdated = Math.max(0, ...orchestrators.map((session) =>
			session.cloud && sessionIsActive(session) ? Date.parse(session.updatedAt) || 0 : 0));
		const optimistic = activityAt?.[key] ?? 0;
		const at = Math.max(messaged, cloudUpdated, optimistic);
		return at > 0 ? [{ id: key, messaged: Math.max(messaged, optimistic), at }] : [];
	});
	// An update is not a message: it places the window only when nothing was messaged.
	const latest = Math.max(0, ...used.map((entry) => entry.messaged)) || Math.max(0, ...used.map((entry) => entry.at));
	return used.filter((entry) => latest - entry.at <= RECENT_ORCHESTRATOR_MS).map((entry) => entry.id);
}

type SidebarViewState = {
	expandedBots: ReadonlyMap<string, boolean>;
	setWorkersExpanded: (key: string, expanded: boolean | undefined) => void;
	sessionsOpen: boolean;
	setSessionsOpen: (open: boolean) => void;
	density: SidebarDensity;
	orchestratorDensity: SidebarDensity;
	/**
	 * Projects on the Orchestrators list, in the order added. Null until the person
	 * edits it; the list shows {@link recentOrchestratorProjectIds} until then.
	 */
	orchestratorProjectIds: string[] | null;
	orchestratorOrder: string[];
	orchestratorSort: SidebarOrchestratorSort;
	orchestratorActivityAt: Record<string, number>;
	/** Orchestrators pinned above the rest of the list, newest pin first. */
	pinnedOrchestratorIds: string[];
	setOrchestratorPinned: (projectId: string, pinned: boolean) => void;
	setOrchestratorDensity: (density: SidebarDensity) => void;
	setOrchestratorSort: (sort: SidebarOrchestratorSort) => void;
	setOrchestratorOrder: (order: readonly string[]) => void;
	setDensity: (density: SidebarDensity) => void;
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
		if (options?.ensureListed && nextIds !== null && !nextIds.includes(projectId)) {
			nextIds = [...nextIds, projectId];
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

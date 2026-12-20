import { create } from "zustand";
import { isOrchestratorSession, sessionIsActive, type WorkspaceSummary } from "../types/workspace";

/** How the Sessions list groups its rows. */
export type SidebarGroupBy = "none" | "projects";
/** Compact: one line per session. Detailed: a second line with project and agent. */
export type SidebarDensity = "compact" | "detailed";

/** Orchestrators by their last message, newest first, by project name, or in the user's dragged order. */
export type SidebarOrchestratorSort = "recent" | "name" | "manual";

export const SIDEBAR_GROUP_BY_STORAGE_KEY = "ao.sidebar.group-by";
export const SIDEBAR_DENSITY_STORAGE_KEY = "ao.sidebar.density";
export const SIDEBAR_ORCHESTRATORS_STORAGE_KEY = "ao.sidebar.orchestrators";
export const SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY = "ao.sidebar.orchestrator-order";
export const SIDEBAR_ORCHESTRATOR_DENSITY_STORAGE_KEY = "ao.sidebar.orchestrator-density";
export const SIDEBAR_ORCHESTRATOR_SORT_STORAGE_KEY = "ao.sidebar.orchestrator-sort";

const GROUP_BY_VALUES: readonly SidebarGroupBy[] = ["none", "projects"];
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

/** How far behind the latest orchestrator message a project still counts as in use. */
const RECENT_ORCHESTRATOR_MS = 28 * 24 * 60 * 60 * 1000;

/**
 * The projects whose orchestrator the person was using: messaged within four
 * weeks of their latest orchestrator message, so a break does not empty the
 * list. Cloud sessions carry no message time, so a live Cloud orchestrator
 * counts from its last update.
 */
export function recentOrchestratorProjectIds(projects: readonly WorkspaceSummary[]): string[] {
	const used = projects.flatMap((project) => {
		// A shared project's orchestrator belongs to someone else.
		if (project.shared) return [];
		const orchestrators = project.sessions.filter(isOrchestratorSession);
		const messaged = Math.max(0, ...orchestrators.map((session) => Date.parse(session.lastUserMessageAt ?? "") || 0));
		const cloudUpdated = Math.max(0, ...orchestrators.map((session) =>
			session.cloud && sessionIsActive(session) ? Date.parse(session.updatedAt) || 0 : 0));
		const at = messaged || cloudUpdated;
		return at > 0 ? [{ id: project.id, messaged, at }] : [];
	});
	// An update is not a message: it places the window only when nothing was messaged.
	const latest = Math.max(0, ...used.map((entry) => entry.messaged)) || Math.max(0, ...used.map((entry) => entry.at));
	return used.filter((entry) => latest - entry.at <= RECENT_ORCHESTRATOR_MS).map((entry) => entry.id);
}

type SidebarViewState = {
	groupBy: SidebarGroupBy;
	density: SidebarDensity;
	/**
	 * Projects on the Orchestrators list, in the order added. Null until the person
	 * edits it; the list shows {@link recentOrchestratorProjectIds} until then.
	 */
	orchestratorProjectIds: string[] | null;
	orchestratorOrder: string[];
	orchestratorDensity: SidebarDensity;
	orchestratorSort: SidebarOrchestratorSort;
	setOrchestratorDensity: (density: SidebarDensity) => void;
	setOrchestratorSort: (sort: SidebarOrchestratorSort) => void;
	setOrchestratorOrder: (order: readonly string[]) => void;
	setGroupBy: (groupBy: SidebarGroupBy) => void;
	setDensity: (density: SidebarDensity) => void;
	/** Adds the project's orchestrator to the end of the Orchestrators list, `shown` being its rows now. */
	addOrchestrator: (projectId: string, shown: readonly string[]) => void;
	/** Takes the project's orchestrator off the list; the orchestrator itself keeps running. */
	removeOrchestrator: (projectId: string, shown: readonly string[]) => void;
};

/**
 * The sidebar's view choices, kept in this app only (Electron's userData lives
 * under ~/.ao).
 */
export const useSidebarViewStore = create<SidebarViewState>((set, get) => ({
	// One list by recency, each session a card with its project and activity.
	groupBy: readChoice(SIDEBAR_GROUP_BY_STORAGE_KEY, GROUP_BY_VALUES, "none"),
	density: readChoice(SIDEBAR_DENSITY_STORAGE_KEY, DENSITY_VALUES, "detailed"),
	orchestratorProjectIds: read(SIDEBAR_ORCHESTRATORS_STORAGE_KEY) === null ? null : readStringSet(SIDEBAR_ORCHESTRATORS_STORAGE_KEY),
	orchestratorOrder: readStringSet(SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY),
	orchestratorDensity: readChoice(SIDEBAR_ORCHESTRATOR_DENSITY_STORAGE_KEY, DENSITY_VALUES, "compact"),
	orchestratorSort: readChoice(SIDEBAR_ORCHESTRATOR_SORT_STORAGE_KEY, ORCHESTRATOR_SORT_VALUES, "recent"),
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
	setGroupBy: (groupBy) => {
		write(SIDEBAR_GROUP_BY_STORAGE_KEY, groupBy);
		set({ groupBy });
	},
	setDensity: (density) => {
		write(SIDEBAR_DENSITY_STORAGE_KEY, density);
		set({ density });
	},
	addOrchestrator: (projectId, shown) => {
		const current = get().orchestratorProjectIds ?? shown;
		if (current.includes(projectId)) return;
		const next = [...current, projectId];
		write(SIDEBAR_ORCHESTRATORS_STORAGE_KEY, next);
		set({ orchestratorProjectIds: next });
	},
	removeOrchestrator: (projectId, shown) => {
		const next = (get().orchestratorProjectIds ?? shown).filter((id) => id !== projectId);
		write(SIDEBAR_ORCHESTRATORS_STORAGE_KEY, next);
		const currentOrder = get().orchestratorOrder;
		if (currentOrder.includes(projectId)) {
			const nextOrder = currentOrder.filter((id) => id !== projectId);
			write(SIDEBAR_ORCHESTRATOR_ORDER_STORAGE_KEY, nextOrder);
			set({ orchestratorProjectIds: next, orchestratorOrder: nextOrder });
			return;
		}
		set({ orchestratorProjectIds: next });
	},
}));

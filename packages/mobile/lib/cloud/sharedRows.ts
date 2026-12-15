import type { DashboardSession } from "../api";
import { createHostedRowsCache, hostedProjectSections, type HostedProjectRow } from "../hostedRows";
import { CLOUD_APPEARANCE, CLOUD_HOST_ID, CLOUD_HOST_NAME, createCloudEnvironment } from "./mapping";
import { sharedProjectLines, type SharedCloudProject, type SharedSessionAccess } from "./shared";

/** One shared project as the Projects tab and its page show it. */
export type SharedProjectEntry = {
	shared: SharedCloudProject;
	/** The project's row, in the shape an own project's has. */
	row: HostedProjectRow;
	/** Its workers as board rows, each carrying its organization and access (cloudShare). */
	sessions: DashboardSession[];
	/** Who shared it and through which teams, as the desktop's people mark says. */
	lines: string[];
};

/**
 * Builds the shared projects' rows the way Orchestrator Cloud's own are built
 * (createCloudEnvironment), so a shared project reads like the person's own,
 * as the desktop lists them side by side. Create one per owner: unchanged
 * rows stay identical between polls, so a list re-renders only what moved.
 */
export function createSharedProjectRows() {
	const environments = new Map<string, ReturnType<typeof createCloudEnvironment>>();
	let sessionRows = new Map<string, { source: DashboardSession; accessKey: string; row: DashboardSession }>();
	return (projects: readonly SharedCloudProject[], access: Readonly<Record<string, SharedSessionAccess>>): SharedProjectEntry[] => {
		const nextSessionRows = new Map<string, { source: DashboardSession; accessKey: string; row: DashboardSession }>();
		const seen = new Set<string>();
		const entries = projects.flatMap((shared): SharedProjectEntry[] => {
			seen.add(shared.key);
			let environment = environments.get(shared.key);
			if (!environment) {
				environment = createCloudEnvironment();
				environments.set(shared.key, environment);
			}
			// A standalone agent someone shared lists as a project of its own here:
			// this person has no other way to reach it, as on the desktop.
			const project = shared.project.standaloneAgent ? { ...shared.project, standaloneAgent: false } : shared.project;
			const cloud = environment([project], shared.sessions);
			const sessions = cloud.sessions.map((source) => {
				const own = access[source.id] ?? {};
				const accessKey = `${own.role ?? ""}|${own.via ?? ""}`;
				const old = sessionRows.get(source.id);
				const row = old?.source === source && old.accessKey === accessKey
					? old.row
					: { ...source, cloudShare: { orgId: shared.orgId, ...(own.role ? { role: own.role } : {}), ...(own.via ? { via: own.via } : {}) } };
				nextSessionRows.set(source.id, { source, accessKey, row });
				return row;
			});
			const row = hostedProjectSections([{
				hostId: CLOUD_HOST_ID,
				name: CLOUD_HOST_NAME,
				appearance: CLOUD_APPEARANCE,
				connection: "open",
				projects: cloud.projects,
				sessions,
				orchestrators: cloud.orchestrators,
			}]).flatMap((section) => section.data)[0];
			return row ? [{ shared, row, sessions, lines: sharedProjectLines(shared.share) }] : [];
		});
		for (const key of environments.keys()) if (!seen.has(key)) environments.delete(key);
		sessionRows = nextSessionRows;
		return entries;
	};
}

type SharedBoardRows = { sessions: DashboardSession[]; projects: { id: string; hostId: string; name: string }[] };

/**
 * What the Workers board adds for sessions shared with this person: their
 * rows on Orchestrator Cloud, as the person's own Cloud workers are (so the
 * Cloud filter and the machine label take them), leaving out any the
 * person's own list already holds, and their projects, for the rows' project
 * names. Create one per board: unchanged rows stay identical between polls.
 */
export function createSharedBoardRows() {
	const hosted = createHostedRowsCache<DashboardSession>();
	return (entries: readonly SharedProjectEntry[], own: readonly DashboardSession[]): SharedBoardRows => {
		if (!entries.length) return NO_SHARED_BOARD_ROWS;
		const ownIds = new Set(own.map((session) => session.id));
		const rows = entries.flatMap((entry) => entry.sessions.filter((session) => !ownIds.has(session.id)));
		const sessions = hosted([{ hostId: CLOUD_HOST_ID, name: CLOUD_HOST_NAME, appearance: CLOUD_APPEARANCE, rows }]);
		const projects = entries.map((entry) => ({ id: entry.row.project.id, hostId: CLOUD_HOST_ID, name: entry.row.project.name }));
		return { sessions, projects };
	};
}

const NO_SHARED_BOARD_ROWS: SharedBoardRows = { sessions: [], projects: [] };

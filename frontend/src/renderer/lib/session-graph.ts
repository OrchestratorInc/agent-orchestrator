import type { WorkspaceSession } from "../types/workspace";
import { isArchivedSession } from "./standalone-archive";

export type SessionGraphNode = {
	session: WorkspaceSession;
	/** Spawn depth, which is the node's column. */
	depth: number;
	/** Vertical slot. A parent sits midway between its first and last child. */
	row: number;
	parentId?: string;
};

export type SessionGraphLayout = {
	nodes: SessionGraphNode[];
	rows: number;
	columns: number;
	edges: number;
};

const byCreated = (a: WorkspaceSession, b: WorkspaceSession) =>
	(a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id);

/**
 * Lays out which session started which, left to right: each session in the
 * column of its spawn depth, one row per leaf, each parent centred on its
 * children. Every live session is shown; a terminated one only when it links a
 * live session to its ancestors. Trees come before sessions with no links.
 */
export function layoutSessionGraph(sessions: WorkspaceSession[]): SessionGraphLayout {
	const byId = new Map(sessions.map((session) => [session.id, session]));
	const shown = new Set<string>();
	for (const session of sessions) {
		if (isArchivedSession(session)) continue;
		// Stops at an ancestor already shown, which also ends any cycle.
		for (let current: WorkspaceSession | undefined = session; current && !shown.has(current.id); current = current.parentSessionId ? byId.get(current.parentSessionId) : undefined) {
			shown.add(current.id);
		}
	}
	const children = new Map<string | undefined, WorkspaceSession[]>();
	for (const id of shown) {
		const session = byId.get(id)!;
		const parent = session.parentSessionId && shown.has(session.parentSessionId) ? session.parentSessionId : undefined;
		children.set(parent, [...(children.get(parent) ?? []), session]);
	}
	const layout: SessionGraphLayout = { nodes: [], rows: 0, columns: 0, edges: 0 };
	const place = (session: WorkspaceSession, depth: number, parentId?: string): number => {
		const node: SessionGraphNode = { session, depth, row: 0, parentId };
		layout.nodes.push(node);
		layout.columns = Math.max(layout.columns, depth + 1);
		const kids = (children.get(session.id) ?? []).sort(byCreated);
		layout.edges += kids.length;
		const rows = kids.map((kid) => place(kid, depth + 1, session.id));
		node.row = rows.length > 0 ? (rows[0] + rows[rows.length - 1]) / 2 : layout.rows++;
		return node.row;
	};
	const hasChildren = (session: WorkspaceSession) => children.has(session.id);
	const roots = (children.get(undefined) ?? []).sort((a, b) => Number(hasChildren(b)) - Number(hasChildren(a)) || byCreated(a, b));
	for (const root of roots) place(root, 0);
	return layout;
}

import type { WorkspaceSession } from "../types/workspace";
import { isArchivedSession } from "./standalone-archive";

export type SessionTreeNode = { session: WorkspaceSession; children: SessionTreeNode[] };

const byCreated = (a: SessionTreeNode, b: SessionTreeNode) =>
	(a.session.createdAt ?? "").localeCompare(b.session.createdAt ?? "") || a.session.id.localeCompare(b.session.id);

/**
 * Which session started which, as trees. Every live session is included; a
 * terminated one only when it links a live session to its ancestors. A session
 * whose parent is not included is a root. Trees come before sessions with no
 * links, and siblings are in the order they started.
 */
export function sessionForest(sessions: WorkspaceSession[]): { roots: SessionTreeNode[]; links: number } {
	const byId = new Map(sessions.map((session) => [session.id, session]));
	const nodes = new Map<string, SessionTreeNode>();
	for (const session of sessions) {
		if (isArchivedSession(session)) continue;
		// Stops at an ancestor already included, which also ends any cycle.
		for (let current: WorkspaceSession | undefined = session; current && !nodes.has(current.id); current = current.parentSessionId ? byId.get(current.parentSessionId) : undefined) {
			nodes.set(current.id, { session: current, children: [] });
		}
	}
	const roots: SessionTreeNode[] = [];
	let links = 0;
	for (const node of nodes.values()) {
		const parent = node.session.parentSessionId ? nodes.get(node.session.parentSessionId) : undefined;
		if (parent) {
			parent.children.push(node);
			links++;
		} else {
			roots.push(node);
		}
	}
	for (const node of nodes.values()) node.children.sort(byCreated);
	roots.sort((a, b) => Number(b.children.length > 0) - Number(a.children.length > 0) || byCreated(a, b));
	return { roots, links };
}

/**
 * `sessions` in tree order: each child right after its parent, siblings in
 * their given order, with each one's depth. A session whose parent is not in
 * the list is a root.
 */
export function nestInOrder(sessions: WorkspaceSession[]): { session: WorkspaceSession; depth: number }[] {
	const listed = new Set(sessions.map((session) => session.id));
	const children = new Map<string | undefined, WorkspaceSession[]>();
	for (const session of sessions) {
		const parent = session.parentSessionId && listed.has(session.parentSessionId) ? session.parentSessionId : undefined;
		children.set(parent, [...(children.get(parent) ?? []), session]);
	}
	const rows: { session: WorkspaceSession; depth: number }[] = [];
	const visit = (parent: string | undefined, depth: number) => {
		for (const session of children.get(parent) ?? []) {
			rows.push({ session, depth });
			visit(session.id, depth + 1);
		}
	};
	visit(undefined, 0);
	return rows;
}

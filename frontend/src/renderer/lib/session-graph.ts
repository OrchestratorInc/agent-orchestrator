import type { WorkspaceSession } from "../types/workspace";
import { isArchivedSession } from "./standalone-archive";

export type SessionTreeNode = { session: WorkspaceSession; children: SessionTreeNode[] };

// Parsed, not compared as text: the daemon trims trailing zeros from the
// fraction, so ".1Z" would sort after ".12Z". A missing time ties to the id.
const byCreated = (a: SessionTreeNode, b: SessionTreeNode) =>
	(Date.parse(a.session.createdAt ?? "") - Date.parse(b.session.createdAt ?? "") || 0) || a.session.id.localeCompare(b.session.id);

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
 * `sessions` in tree order with each one's depth: every child right after its
 * parent. A listed session's ancestors that `context` holds but the list does
 * not (an orchestrator, an archived parent) are added so it nests under them.
 * Each tree sits where its first listed member did, and siblings keep the
 * list's order. A session whose parent is unknown is a root.
 */
export function nestInOrder(sessions: WorkspaceSession[], context: WorkspaceSession[] = []): { session: WorkspaceSession; depth: number }[] {
	const known = new Map(context.map((session) => [session.id, session]));
	const rank = new Map<string, number>();
	const included = new Map<string, WorkspaceSession>();
	sessions.forEach((session, index) => {
		included.set(session.id, session);
		rank.set(session.id, index);
	});
	sessions.forEach((session, index) => {
		// Stops at an ancestor already ranked, which also ends any cycle.
		for (let parent = known.get(session.parentSessionId ?? ""); parent && !rank.has(parent.id); parent = known.get(parent.parentSessionId ?? "")) {
			included.set(parent.id, parent);
			rank.set(parent.id, index);
		}
	});
	// Each tree sits where its first listed member is, even when its root is
	// listed further down; siblings keep their own order.
	const place = new Map<string, number>();
	sessions.forEach((session, index) => {
		let root = session;
		for (const seen = new Set([root.id]); root.parentSessionId && included.has(root.parentSessionId) && !seen.has(root.parentSessionId);) {
			root = included.get(root.parentSessionId)!;
			seen.add(root.id);
		}
		if (!place.has(root.id)) place.set(root.id, index);
	});
	const children = new Map<string | undefined, WorkspaceSession[]>();
	for (const session of included.values()) {
		const parent = session.parentSessionId && included.has(session.parentSessionId) ? session.parentSessionId : undefined;
		children.set(parent, [...(children.get(parent) ?? []), session]);
	}
	const byRank = (a: WorkspaceSession, b: WorkspaceSession) => rank.get(a.id)! - rank.get(b.id)! || a.id.localeCompare(b.id);
	const byPlace = (a: WorkspaceSession, b: WorkspaceSession) => (place.get(a.id) ?? rank.get(a.id)!) - (place.get(b.id) ?? rank.get(b.id)!) || byRank(a, b);
	const rows: { session: WorkspaceSession; depth: number }[] = [];
	const visit = (parent: string | undefined, depth: number) => {
		for (const session of (children.get(parent) ?? []).sort(parent === undefined ? byPlace : byRank)) {
			rows.push({ session, depth });
			visit(session.id, depth + 1);
		}
	};
	visit(undefined, 0);
	return rows;
}

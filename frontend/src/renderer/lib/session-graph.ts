import type { WorkspaceSession } from "../types/workspace";
import { isArchivedSession } from "./standalone-archive";

export type SessionTreeNode = { session: WorkspaceSession; children: SessionTreeNode[] };

// Parsed, not compared as text: the daemon trims trailing zeros from the
// fraction, so ".1Z" would sort after ".12Z". A missing or unreadable time
// sorts after every known one, so the order stays consistent.
const startedAt = (node: SessionTreeNode) => {
	const time = Date.parse(node.session.createdAt ?? "");
	return Number.isNaN(time) ? Infinity : time;
};
const byCreated = (a: SessionTreeNode, b: SessionTreeNode) =>
	(startedAt(a) - startedAt(b) || 0) || a.session.id.localeCompare(b.session.id);

/**
 * The members at which loops of parent links are cut, once per loop at its
 * first member in `items`, so a loop still shows from there. The daemon
 * refuses a loop, but older data may hold one. `size` bounds each walk, so a
 * chain that runs into a loop it is not part of also ends.
 * ponytail: one walk up per item, quadratic in a long chain; fine for a project's sessions.
 */
function loopCuts<T>(items: Iterable<T>, parentOf: (item: T) => T | undefined, size: number): Set<T> {
	const cut = new Set<T>();
	const up = (item: T) => (cut.has(item) ? undefined : parentOf(item));
	for (const item of items) {
		for (let parent = up(item), steps = 0; parent !== undefined && steps < size; parent = up(parent), steps++) {
			if (parent === item) {
				cut.add(item);
				break;
			}
		}
	}
	return cut;
}

/**
 * Which session started which, as trees. Every live session is included; a
 * terminated one only when it links a live session to its ancestors. A session
 * whose parent is not included is a root. Trees come before sessions with no
 * links, and siblings are in the order they started. Ancestors are looked up
 * in `context`, so a narrowed list (a search's matches) keeps its trees.
 */
export function sessionForest(sessions: WorkspaceSession[], context: WorkspaceSession[] = sessions): { roots: SessionTreeNode[]; links: number } {
	const byId = new Map(context.map((session) => [session.id, session]));
	const nodes = new Map<string, SessionTreeNode>();
	for (const session of sessions) {
		if (isArchivedSession(session)) continue;
		// Stops at an ancestor already included, which also ends any cycle.
		for (let current: WorkspaceSession | undefined = session; current && !nodes.has(current.id); current = current.parentSessionId ? byId.get(current.parentSessionId) : undefined) {
			nodes.set(current.id, { session: current, children: [] });
		}
	}
	const parentOf = (node: SessionTreeNode) => (node.session.parentSessionId ? nodes.get(node.session.parentSessionId) : undefined);
	const cut = loopCuts(nodes.values(), parentOf, nodes.size);
	const roots: SessionTreeNode[] = [];
	let links = 0;
	for (const node of nodes.values()) {
		const parent = cut.has(node) ? undefined : parentOf(node);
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
	const cut = loopCuts(included.values(), (session) => included.get(session.parentSessionId ?? ""), included.size);
	const parentOf = (session: WorkspaceSession) => (cut.has(session) ? undefined : included.get(session.parentSessionId ?? ""));
	// Each tree sits where its first listed member is, even when its root is
	// listed further down; siblings keep their own order.
	const place = new Map<string, number>();
	sessions.forEach((session, index) => {
		let root = session;
		for (let parent = parentOf(root); parent; parent = parentOf(root)) root = parent;
		if (!place.has(root.id)) place.set(root.id, index);
	});
	const children = new Map<string | undefined, WorkspaceSession[]>();
	for (const session of included.values()) {
		const parent = parentOf(session)?.id;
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

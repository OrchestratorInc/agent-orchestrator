import type { PRBlockLink, WorkspaceSession } from "../types/workspace";
import { isArchivedSession } from "./standalone-archive";

// Parsed, not compared as text: the daemon trims trailing zeros from the
// fraction, so ".1Z" would sort after ".12Z". A missing or unreadable time
// sorts after every known one, so the order stays consistent.
const startedAt = (session: WorkspaceSession) => {
	const time = Date.parse(session.createdAt ?? "");
	return Number.isNaN(time) ? Infinity : time;
};
const byStart = (a: WorkspaceSession, b: WorkspaceSession) => (startedAt(a) - startedAt(b) || 0) || a.id.localeCompare(b.id);

/** One session holding another up: `from` owns a PR that one of `to`'s PRs waits on to merge, or `to` declared it waits on `from`. */
export type BlockerEdge = { from: string; to: string };

/**
 * Which session holds up which, among `sessions`, from the daemon's
 * `blockedBy` and `blocks`: each PR is matched to the session that owns it,
 * the one the daemon names or else the one listing that PR (a live session
 * before an archived one); a link naming only a session is that session.
 * Each pair once; never a session to itself.
 */
export function blockerEdges(sessions: WorkspaceSession[]): BlockerEdge[] {
	const ids = new Set(sessions.map((session) => session.id));
	const holderOf = new Map<string, WorkspaceSession>();
	for (const session of sessions) {
		for (const pr of session.prs) {
			const holder = holderOf.get(pr.url);
			if (pr.url && (!holder || (isArchivedSession(holder) && !isArchivedSession(session)))) holderOf.set(pr.url, session);
		}
	}
	const owner = (link: PRBlockLink) => (link.session && ids.has(link.session) ? link.session : holderOf.get(link.url)?.id);
	const edges: BlockerEdge[] = [];
	const seen = new Set<string>();
	const add = (from: string | undefined, to: string | undefined) => {
		const key = `${from}\n${to}`;
		if (!from || !to || from === to || seen.has(key)) return;
		seen.add(key);
		edges.push({ from, to });
	};
	const blocked = (link: PRBlockLink) => holderOf.get(link.url)?.id ?? (link.session && ids.has(link.session) ? link.session : undefined);
	for (const session of sessions) {
		for (const link of session.blockedBy ?? []) add(owner(link), session.id);
		for (const link of session.blocks ?? []) add(session.id, blocked(link));
	}
	return edges;
}

export type BlockerGraph = {
	/**
	 * The sessions as groups of linked ones, most sessions first, then each
	 * unlinked session alone, in the order they started. A group is a list of
	 * layers: every session sits in a layer below each session it waits on.
	 */
	groups: WorkspaceSession[][][];
	/** The links among the sessions shown. */
	edges: BlockerEdge[];
	/** The links that close a loop: drawn, but not used to place a session. */
	loops: ReadonlySet<BlockerEdge>;
};

/**
 * What blocks what, laid out. Every live session in `sessions` is shown, and
 * every session it waits on, directly or not, looked up in `context` so a
 * narrowed list (a search's matches) keeps what holds its sessions up. A loop,
 * which only stale facts make, is cut at the link that closes it from the
 * session that started first. Each layer is ordered by where the sessions it
 * waits on sit, so links cross as little as one pass manages.
 * ponytail: one barycentre pass per layer; a crossing-minimising sweep if big groups tangle.
 */
export function blockerGraph(sessions: WorkspaceSession[], context: WorkspaceSession[] = sessions): BlockerGraph {
	const known = new Map(context.map((session) => [session.id, session]));
	for (const session of sessions) known.set(session.id, session);
	const allEdges = blockerEdges([...known.values()]);
	const blockersOf = new Map<string, string[]>();
	for (const edge of allEdges) blockersOf.set(edge.to, [...(blockersOf.get(edge.to) ?? []), edge.from]);
	const shown = new Map<string, WorkspaceSession>();
	const queue = sessions.filter((session) => !isArchivedSession(session));
	for (const session of queue) shown.set(session.id, session);
	for (let i = 0; i < queue.length; i++) {
		for (const id of blockersOf.get(queue[i].id) ?? []) {
			const blocker = known.get(id);
			if (blocker && !shown.has(id)) {
				shown.set(id, blocker);
				queue.push(blocker);
			}
		}
	}
	const order = [...shown.values()].sort(byStart);
	const rank = new Map(order.map((session, index) => [session.id, index]));
	const edges = allEdges.filter((edge) => shown.has(edge.from) && shown.has(edge.to));
	const outOf = new Map<string, BlockerEdge[]>();
	for (const edge of edges) outOf.set(edge.from, [...(outOf.get(edge.from) ?? []), edge]);
	for (const list of outOf.values()) list.sort((a, b) => rank.get(a.to)! - rank.get(b.to)!);

	// A depth-first walk in start order: a link back to a session still on the
	// walk's path closes a loop.
	const loops = new Set<BlockerEdge>();
	const state = new Map<string, "open" | "done">();
	for (const root of order) {
		if (state.has(root.id)) continue;
		const path: { id: string; next: number }[] = [{ id: root.id, next: 0 }];
		state.set(root.id, "open");
		while (path.length > 0) {
			const top = path[path.length - 1];
			const edge = outOf.get(top.id)?.[top.next++];
			if (!edge) {
				state.set(top.id, "done");
				path.pop();
			} else if (state.get(edge.to) === "open") {
				loops.add(edge);
			} else if (!state.has(edge.to)) {
				state.set(edge.to, "open");
				path.push({ id: edge.to, next: 0 });
			}
		}
	}

	// Each session one layer below the deepest session it waits on.
	const kept = edges.filter((edge) => !loops.has(edge));
	const waiting = new Map(order.map((session) => [session.id, 0]));
	for (const edge of kept) waiting.set(edge.to, waiting.get(edge.to)! + 1);
	const layer = new Map(order.map((session) => [session.id, 0]));
	const ready = order.filter((session) => waiting.get(session.id) === 0).map((session) => session.id);
	for (let i = 0; i < ready.length; i++) {
		for (const edge of outOf.get(ready[i]) ?? []) {
			if (loops.has(edge)) continue;
			layer.set(edge.to, Math.max(layer.get(edge.to)!, layer.get(ready[i])! + 1));
			waiting.set(edge.to, waiting.get(edge.to)! - 1);
			if (waiting.get(edge.to) === 0) ready.push(edge.to);
		}
	}

	// Linked sessions form one group.
	const root = new Map(order.map((session) => [session.id, session.id]));
	const find = (id: string): string => {
		while (root.get(id) !== id) id = root.get(id)!;
		return id;
	};
	for (const edge of edges) root.set(find(edge.from), find(edge.to));
	const members = new Map<string, WorkspaceSession[]>();
	for (const session of order) members.set(find(session.id), [...(members.get(find(session.id)) ?? []), session]);

	const keptInto = new Map<string, string[]>();
	for (const edge of kept) keptInto.set(edge.to, [...(keptInto.get(edge.to) ?? []), edge.from]);
	const position = new Map<string, number>();
	const groups = [...members.values()]
		.sort((a, b) => Number(b.length > 1) - Number(a.length > 1) || b.length - a.length || rank.get(a[0].id)! - rank.get(b[0].id)!)
		.map((group) => {
			const layers: WorkspaceSession[][] = [];
			for (const session of group) (layers[layer.get(session.id)!] ??= []).push(session);
			const mean = (session: WorkspaceSession) => {
				const above = keptInto.get(session.id) ?? [];
				return above.reduce((sum, id) => sum + position.get(id)!, 0) / Math.max(1, above.length);
			};
			for (const [depth, row] of layers.entries()) {
				if (depth > 0) row.sort((a, b) => mean(a) - mean(b) || rank.get(a.id)! - rank.get(b.id)!);
				row.forEach((session, index) => position.set(session.id, index));
			}
			return layers;
		});
	return { groups, edges, loops };
}

/**
 * Each waiting session's primary blocker: of the sessions it waits on, the
 * one in the deepest layer (the nearest), the first in its layer on a tie.
 * Links that close a loop are left out, so following primaries never loops.
 */
export function primaryBlockers(graph: BlockerGraph): Map<string, string> {
	const layerOf = new Map<string, number>();
	const at = new Map<string, number>();
	for (const layers of graph.groups) {
		layers.forEach((row, depth) => row.forEach((session) => layerOf.set(session.id, depth)));
		layers.flat().forEach((session, index) => at.set(session.id, index));
	}
	const primary = new Map<string, string>();
	for (const edge of graph.edges) {
		if (graph.loops.has(edge) || !at.has(edge.to)) continue;
		const current = primary.get(edge.to);
		if (current === undefined || layerOf.get(edge.from)! > layerOf.get(current)! ||
			(layerOf.get(edge.from) === layerOf.get(current) && at.get(edge.from)! < at.get(current)!)) primary.set(edge.to, edge.from);
	}
	return primary;
}

/**
 * The graph as one list for the Gantt: in each group the sessions that wait
 * on nothing come first, and every other session sits one level under the
 * nearest session it waits on (the one in the deepest layer), with the others
 * it waits on as `alsoWaitsOn`.
 */
export function blockerRows(graph: BlockerGraph): { session: WorkspaceSession; depth: number; alsoWaitsOn: WorkspaceSession[] }[] {
	const rows: { session: WorkspaceSession; depth: number; alsoWaitsOn: WorkspaceSession[] }[] = [];
	const primary = primaryBlockers(graph);
	for (const layers of graph.groups) {
		const flat = layers.flat();
		const at = new Map(flat.map((session, index) => [session.id, index]));
		const byId = new Map(flat.map((session) => [session.id, session]));
		const blockers = new Map<string, string[]>();
		for (const edge of graph.edges) {
			if (at.has(edge.to)) blockers.set(edge.to, [...(blockers.get(edge.to) ?? []), edge.from]);
		}
		const under = new Map<string | undefined, WorkspaceSession[]>();
		for (const session of flat) under.set(primary.get(session.id), [...(under.get(primary.get(session.id)) ?? []), session]);
		const visit = (parent: string | undefined, depth: number) => {
			for (const session of under.get(parent) ?? []) {
				const others = (blockers.get(session.id) ?? []).filter((id) => id !== parent).sort((a, b) => at.get(a)! - at.get(b)!);
				rows.push({ session, depth, alsoWaitsOn: others.map((id) => byId.get(id)!) });
				visit(session.id, depth + 1);
			}
		};
		visit(undefined, 0);
	}
	return rows;
}

/**
 * `sessions` in tree order with each one's depth: every session right after
 * the session it waits on (its primary blocker, as in the graph and the
 * Gantt). A listed session's blockers that `context` holds but the list does
 * not (an archived session whose PR it waits on) are added so it nests under
 * them. Each tree sits where its first listed member did, and siblings keep
 * the list's order. A session that waits on nothing is a root.
 */
export function nestInOrder(sessions: WorkspaceSession[], context: WorkspaceSession[] = []): { session: WorkspaceSession; depth: number }[] {
	const known = new Map(context.map((session) => [session.id, session]));
	for (const session of sessions) known.set(session.id, session);
	const primary = primaryBlockers(blockerGraph(sessions, [...known.values()]));
	const rank = new Map<string, number>();
	const included = new Map<string, WorkspaceSession>();
	sessions.forEach((session, index) => {
		included.set(session.id, session);
		rank.set(session.id, index);
	});
	sessions.forEach((session, index) => {
		// Stops at a blocker already ranked; primaries never loop.
		for (let parent = known.get(primary.get(session.id) ?? ""); parent && !rank.has(parent.id); parent = known.get(primary.get(parent.id) ?? "")) {
			included.set(parent.id, parent);
			rank.set(parent.id, index);
		}
	});
	const parentOf = (session: WorkspaceSession) => included.get(primary.get(session.id) ?? "");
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

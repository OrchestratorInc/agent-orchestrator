import {
	attentionZone,
	isOrchestratorSession,
	sessionNeedsAttention,
	sortedWorkerSessions,
	ownScratchpadWorkspaces,
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { asksForDecision } from "./session-presentation";

/**
 * Items listed in `order` keep that order; items it has never seen are placed
 * before (`"start"`) or after (`"end"`) the ones it has. The sidebar uses this
 * for drag-reordered projects and sessions.
 */
export function applyOrder<T>(
	items: readonly T[],
	idOf: (item: T) => string,
	order: readonly string[],
	unplaced: "start" | "end",
): T[] {
	if (order.length === 0) return [...items];
	const byId = new Map(items.map((item) => [idOf(item), item]));
	const placed = order.flatMap((id) => {
		const item = byId.get(id);
		return item ? [item] : [];
	});
	const placedIds = new Set(order);
	const rest = items.filter((item) => !placedIds.has(idOf(item)));
	return unplaced === "start" ? [...rest, ...placed] : [...placed, ...rest];
}

/** Stable partition: pinned ids first, each group keeping its incoming order. */
export function pinnedFirst<T>(items: readonly T[], idOf: (item: T) => string, pinnedIds: readonly string[]): T[] {
	if (pinnedIds.length === 0) return [...items];
	const pinned = new Set(pinnedIds);
	return [...items.filter((item) => pinned.has(idOf(item))), ...items.filter((item) => !pinned.has(idOf(item)))];
}

export function orderedSidebarProjects(workspaces: readonly WorkspaceSummary[], projectOrder: readonly string[], pinnedProjectIds: readonly string[]) {
	return pinnedFirst(applyOrder(workspaces, (item) => item.id, projectOrder, "start"), (item) => item.id, pinnedProjectIds);
}

/** A worker the user pinned. Pins live in the session's own sidebar group. */
export function isPinnedWorker(session: WorkspaceSession): boolean {
	return session.isPinned === true && !isOrchestratorSession(session);
}

/**
 * A group's saved drag order, kept per part. A row that gains or loses its pin
 * after the drag is new to its part, so a fresh pin still lands on top instead
 * of taking the slot it had while unpinned.
 */
export type GroupOrder = { readonly pinned: readonly string[]; readonly rest: readonly string[] };

export const EMPTY_GROUP_ORDER: GroupOrder = { pinned: [], rest: [] };

/** Splits a group's shown order into its parts, by each session's pin now. */
export function splitGroupOrder(order: readonly string[], sessions: readonly WorkspaceSession[]): GroupOrder {
	const pinned = new Set(sessions.filter(isPinnedWorker).map((session) => session.id));
	return { pinned: order.filter((id) => pinned.has(id)), rest: order.filter((id) => !pinned.has(id)) };
}

/**
 * Drops each listed session from the saved part it no longer belongs to, so a
 * session that loses or regains its pin is new to its part and is not put back
 * in its old slot. Sessions that kept their pin state keep their drag order.
 * Returns `order` itself when nothing changed.
 */
export function pruneGroupOrder(order: GroupOrder, sessions: readonly WorkspaceSession[]): GroupOrder {
	const listed = new Set(sessions.map((session) => session.id));
	const pinnedNow = new Set(sessions.filter(isPinnedWorker).map((session) => session.id));
	const pinned = order.pinned.filter((id) => !listed.has(id) || pinnedNow.has(id));
	const rest = order.rest.filter((id) => !listed.has(id) || !pinnedNow.has(id));
	return pinned.length === order.pinned.length && rest.length === order.rest.length ? order : { pinned, rest };
}

/**
 * One sidebar group's sessions (a project's, or the Sessions section's) in
 * the order the group lists them: its pinned workers on top, newest pin first,
 * then everything else. A drag order reorders each part within itself, so a
 * drag never moves a row across the pin boundary. `arrangeRest` sorts the
 * unpinned part further (a project floats sessions that need attention).
 */
export function orderGroupSessions(
	sessions: readonly WorkspaceSession[],
	order: GroupOrder,
	arrangeRest: (rest: WorkspaceSession[]) => WorkspaceSession[] = (rest) => rest,
): WorkspaceSession[] {
	const pinned = sessions.filter(isPinnedWorker).sort((a, b) => pinnedTime(b) - pinnedTime(a));
	const rest = sessions.filter((session) => !isPinnedWorker(session));
	const idOf = (session: WorkspaceSession) => session.id;
	return [...applyOrder(pinned, idOf, order.pinned, "start"), ...arrangeRest(applyOrder(rest, idOf, order.rest, "start"))];
}

/**
 * A project's sessions in the order its list shows them: pinned sessions outside
 * folders, then its folders, then the rest. Each part keeps the incoming order.
 * Folder keys without a listed session (archived, deleted, offline) are skipped.
 * With `pinnedFolder`, every pinned session goes in `pinned`, filed or not, for the list's Pinned folder.
 * An unpinned session `lifts` accepts goes in `lifted`, which the list shows after the pinned ones, above the folders.
 */
export function arrangeProjectSessions<T extends { key: string; session: WorkspaceSession }, F extends { sessionKeys: readonly string[] }>(
	entries: readonly T[],
	folders: readonly F[],
	pinnedFolder = false,
	lifts?: (entry: T, filed: boolean) => boolean,
): { lifted: T[]; pinned: T[]; folders: { folder: F; entries: T[] }[]; rest: T[] } {
	const grouped = folders.map((folder) => ({ folder, entries: [] as T[] }));
	const folderOf = new Map(grouped.flatMap((group) => group.folder.sessionKeys.map((key) => [key, group] as const)));
	const lifted: T[] = [];
	const pinned: T[] = [];
	const rest: T[] = [];
	for (const entry of entries) {
		const isPinned = isPinnedWorker(entry.session);
		const folder = folderOf.get(entry.key);
		if (!isPinned && lifts?.(entry, folder !== undefined)) lifted.push(entry);
		else ((pinnedFolder && isPinned ? undefined : folder?.entries) ?? (isPinned ? pinned : rest)).push(entry);
	}
	return { lifted, pinned, folders: grouped, rest };
}

/** A session's slot in one part of its group's saved order: next to the session `id`. */
export type SessionSlot = { id: string; edge: "before" | "after" };
export type SessionPlace = SessionSlot & { key: string; pinned: boolean };
/** Saves a dragged place, and returns how to undo it: back beside its nearest old neighbour that `stays`, or out of the order when none does. */
export type PlaceSession = (place: SessionPlace) => (stays: (key: string) => boolean) => void;

/** Moves a session within one part of its group. The other part keeps it until its pin settles. */
export function placeInGroupOrder(order: GroupOrder, { key, pinned, id, edge }: SessionPlace): GroupOrder {
	const part = pinned ? "pinned" : "rest";
	const next = order[part].filter((other) => other !== key);
	const at = next.indexOf(id);
	if (at < 0) return order;
	next.splice(edge === "after" ? at + 1 : at, 0, key);
	return { ...order, [part]: next };
}

/** Adds the rows a list shows but its order does not place yet, on top as they show; one whose pin is still saving keeps its old slot too. */
export function coverGroupOrder(order: GroupOrder, shown: GroupOrder): GroupOrder {
	const cover = (saved: readonly string[], keys: readonly string[]) => [...keys.filter((key) => !saved.includes(key)), ...saved];
	return { pinned: cover(order.pinned, shown.pinned), rest: cover(order.rest, shown.rest) };
}

/** A session's own slot in its group: next to the nearest neighbour that still `stays` there. Null when none does. */
export function slotAmong(keys: readonly string[], key: string, stays: (key: string) => boolean): SessionSlot | null {
	const at = keys.indexOf(key);
	if (at < 0) return null;
	const above = keys.slice(0, at).reverse().find(stays);
	if (above !== undefined) return { id: above, edge: "after" };
	const below = keys.slice(at + 1).find(stays);
	return below === undefined ? null : { id: below, edge: "before" };
}

/** One place in a list with folders that keeps its own order: a folder's sessions, or the loose ones. */
export type DropGroup = { id: string; keys: readonly string[] };
/** A band of the list, and the drop target it stands for: a folder to file in, a row to land above, or a group's end. */
export type DropZone = { over: string; top: number; bottom: number };
type BoxOf = (id: string) => { top: number; bottom: number } | undefined;

export function groupEndDropId(groupId: string): string {
	return `end:${groupId}`;
}

/** The bands a dragged session can be over, top to bottom. `groups` ends with the loose sessions, `rootId`. */
export function sessionDropZones(groups: readonly DropGroup[], rootId: string, boxOf: BoxOf): DropZone[] {
	const zones: DropZone[] = [];
	for (const { id, keys } of groups) {
		const rows = keys.flatMap((key) => {
			const box = boxOf(key);
			return box ? [{ key, top: box.top, bottom: box.bottom }] : [];
		});
		const folder = id === rootId ? undefined : boxOf(id);
		if (folder) zones.push({ over: id, top: folder.top, bottom: rows[0]?.top ?? folder.bottom });
		if (rows.length === 0) {
			const bottom = zones.at(-1)?.bottom;
			if (id === rootId && bottom !== undefined) zones.push({ over: rootId, top: bottom, bottom });
			continue;
		}
		let top = rows[0].top;
		for (const row of rows) {
			const middle = (row.top + row.bottom) / 2;
			zones.push({ over: row.key, top, bottom: middle });
			top = middle;
		}
		zones.push({ over: groupEndDropId(id), top, bottom: folder?.bottom ?? rows[rows.length - 1].bottom });
	}
	return zones;
}

/** The bands a dragged folder can be over: above each folder, or after the last one. */
export function folderDropZones(folderIds: readonly string[], rootId: string, boxOf: BoxOf): DropZone[] {
	return sessionDropZones([{ id: rootId, keys: folderIds }], rootId, boxOf);
}

export function dropZoneAt(zones: readonly DropZone[], y: number): DropZone | undefined {
	return zones.filter((zone) => zone.top <= y).at(-1);
}

/** The id the sidebar keeps a list's Pinned folder's fold under. It is not a folder the daemon keeps. */
export function pinnedFolderId(scopeKey: string): string {
	return `@pinned:${scopeKey}`;
}

/**
 * `sessionOrders` key the Sessions list publishes under while it is not grouped
 * by project: every listed session's `sessionUiKey`, in the
 * order shown. Keyboard navigation then follows that list instead.
 */
export const FLAT_SESSION_ORDER_KEY = "@sidebar/flat";
export const FLAT_ATTENTION_ORDER_KEY = "@sidebar/attention";

/** A session in the Ready to merge lane: a person's review and the merge are next. */
export function isReadyToMerge(session: WorkspaceSession): boolean {
	return session.kanbanColumn === "ready";
}

/** Sessions ready to merge first, the others in the order they had. */
export function readyFirst(sessions: WorkspaceSession[]): WorkspaceSession[] {
	const ready = sessions.filter(isReadyToMerge);
	if (ready.length === 0 || ready.length === sessions.length) return sessions;
	return [...ready, ...sessions.filter((session) => !isReadyToMerge(session))];
}

/**
 * Sessions whose row shows the question mark (asksForDecision) first, the
 * others in the order they had. Applied after readyFirst, a decision leads a
 * session ready to merge.
 */
export function decisionsFirst(sessions: WorkspaceSession[]): WorkspaceSession[] {
	const asking = sessions.filter(asksForDecision);
	if (asking.length === 0 || asking.length === sessions.length) return sessions;
	return [...asking, ...sessions.filter((session) => !asksForDecision(session))];
}

/**
 * A tree's rows (depth-first, each with its depth) with every set of siblings
 * reordered: a subtree holding a pinned session first, then one holding a
 * session that asks for a decision, then one holding a session ready to merge,
 * so such a child lifts its parent; otherwise the order they had.
 */
export function readyFirstTree<T extends { session: WorkspaceSession; depth: number }>(rows: T[]): T[] {
	type Node = { row: T; children: Node[]; pinned: boolean; asking: boolean; ready: boolean };
	const roots: Node[] = [];
	const path: Node[] = [];
	for (const row of rows) {
		const node: Node = { row, children: [], pinned: false, asking: false, ready: false };
		path.length = Math.min(path.length, row.depth);
		(path.at(-1)?.children ?? roots).push(node);
		path.push(node);
	}
	const mark = (node: Node) => {
		for (const child of node.children) mark(child);
		node.pinned = isPinnedWorker(node.row.session) || node.children.some((child) => child.pinned);
		node.asking = asksForDecision(node.row.session) || node.children.some((child) => child.asking);
		node.ready = isReadyToMerge(node.row.session) || node.children.some((child) => child.ready);
	};
	roots.forEach(mark);
	const out: T[] = [];
	const walk = (siblings: Node[]) => {
		const sorted = [...siblings].sort(
			(a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.asking) - Number(a.asking) || Number(b.ready) - Number(a.ready),
		);
		for (const node of sorted) {
			out.push(node.row);
			walk(node.children);
		}
	};
	walk(roots);
	return out;
}

/** A tree row, with how many rows under it it holds. */
export type FramedRow = { session: WorkspaceSession; depth: number; holds: number };

/**
 * A tree's rows (depth-first, each with its depth) with every top-level row
 * that holds rows under it framed together with them, so a blocker and the
 * sessions waiting on it read as one block; other rows stay on their own.
 */
export function blockerFrames(rows: ReadonlyArray<{ session: WorkspaceSession; depth: number }>): Array<FramedRow | { frame: FramedRow[] }> {
	const framed = rows.map((row, i): FramedRow => {
		let end = i + 1;
		while (end < rows.length && rows[end].depth > row.depth) end++;
		return { session: row.session, depth: row.depth, holds: end - i - 1 };
	});
	const out: Array<FramedRow | { frame: FramedRow[] }> = [];
	for (let i = 0; i < framed.length; i += framed[i].holds + 1) {
		out.push(framed[i].holds > 0 ? { frame: framed.slice(i, i + framed[i].holds + 1) } : framed[i]);
	}
	return out;
}

export type SidebarNavSession = {
	sessionId: string;
	projectId: string;
	hostId?: string;
	session: WorkspaceSession;
};

export type SidebarOrderInput = {
	includeCollapsed?: boolean;
	workspaces: readonly WorkspaceSummary[];
	remoteWorkspaces?: readonly WorkspaceSummary[];
	/** Saved drag order of the project list. */
	projectOrder?: readonly string[];
	/** Projects pinned to the top of the list. */
	pinnedProjectIds?: readonly string[];
	/** Drag order of each project's sessions, keyed by `sessionUiKey(projectId, hostId)`. */
	sessionOrders?: Readonly<Record<string, readonly string[]>>;
	/** Each group is shown as a tree, whose published order is the rows' order as they are. */
	tree?: boolean;
};

/**
 * Sessions the sidebar lists for one project: workers only, terminated ones
 * and bot sessions dropped (the Bots section lists those).
 */
function listedSessions(
	workspace: WorkspaceSummary,
	sessionOrders: SidebarOrderInput["sessionOrders"],
	tree = false,
): WorkspaceSession[] {
	const visible = sortedWorkerSessions(workspace.sessions).filter((session) => session.isTerminated !== true);
	const published = sessionOrders?.[sessionUiKey(workspace.id, workspace.hostId)] ?? [];
	// As a tree, a pinned session follows the session that started it. Before
	// the group has published its rows, pins lead as in a list.
	if (tree && published.length > 0) return applyOrder(visible, (session) => session.id, published, "end");
	// The published order is what the group shows now, so splitting it by each
	// session's current pin reproduces that list exactly.
	return orderGroupSessions(visible, splitGroupOrder(published, visible));
}

/**
 * Every session reachable from the sidebar, in the order the sidebar shows
 * them: Sessions (the projectless agents), then projects (pinned first) in the
 * user's order, then remote hosts. Each group lists its own pinned sessions
 * first. A session is listed once, keyed by host. Keyboard navigation and the
 * V1 ⌘1–9 jump both walk this list so they always agree with what is on screen.
 */
export function buildSidebarSessionOrder({
	includeCollapsed = false,
	workspaces,
	remoteWorkspaces = [],
	projectOrder = [],
	pinnedProjectIds = [],
	sessionOrders,
	tree = false,
}: SidebarOrderInput): SidebarNavSession[] {
	const entries: SidebarNavSession[] = [];
	const seen = new Set<string>();
	const add = (session: WorkspaceSession, workspace: WorkspaceSummary) => {
		const key = sessionUiKey(session.id, session.hostId ?? workspace.hostId);
		if (seen.has(key)) return;
		seen.add(key);
		entries.push({
			sessionId: session.id,
			projectId: workspace.id,
			hostId: session.hostId ?? workspace.hostId,
			session,
		});
	};

	const scratchpads = ownScratchpadWorkspaces(workspaces);
	// The Sessions section, above Projects, lists its local sessions and the
	// person's Cloud standalone agents as one list, in its own order; each agent
	// still routes by its project.
	const scratchpadOf = new Map(scratchpads.flatMap((workspace) => workspace.sessions.map((session) => [session.id, workspace] as const)));
	const scratchpad: WorkspaceSummary = {
		...(scratchpads.find((workspace) => workspace.kind === STANDALONE_PROJECT_KIND) ??
			{ id: STANDALONE_WORKSPACE_ID, name: "", kind: STANDALONE_PROJECT_KIND, path: "" }),
		sessions: scratchpads.flatMap((workspace) => workspace.sessions),
	};
	for (const session of listedSessions(scratchpad, sessionOrders, tree)) add(session, scratchpadOf.get(session.id) ?? scratchpad);
	const projects = workspaces.filter((workspace) => !scratchpads.includes(workspace));
	const orderedProjects = orderedSidebarProjects(projects, projectOrder, pinnedProjectIds);
	for (const workspace of orderedProjects) {
		for (const session of listedSessions(workspace, sessionOrders, tree)) add(session, workspace);
	}
	for (const workspace of remoteWorkspaces) {
		for (const session of listedSessions(workspace, sessionOrders, tree)) add(session, workspace);
	}
	const flatOrder = (includeCollapsed && sessionOrders?.[FLAT_ATTENTION_ORDER_KEY]) || sessionOrders?.[FLAT_SESSION_ORDER_KEY];
	if (!flatOrder) return entries;
	// Flat list: walk the rows in the order shown.
	const byKey = new Map(entries.map((entry) => [sessionUiKey(entry.sessionId, entry.hostId), entry]));
	return flatOrder.flatMap((key) => {
		const entry = byKey.get(key);
		return entry ? [entry] : [];
	});
}

function pinnedTime(session: WorkspaceSession): number {
	return session.pinnedAt ? new Date(session.pinnedAt).getTime() || 0 : 0;
}

export function sessionWantsAttention(session: WorkspaceSession): boolean {
	return attentionZone(session) === "merge" || sessionNeedsAttention(session);
}

type NavCursor = { sessionId?: string; hostId?: string };

function indexOfCurrent<T extends { sessionId: string; hostId?: string }>(list: readonly T[], current: NavCursor): number {
	if (!current.sessionId) return -1;
	return list.findIndex((entry) => entry.sessionId === current.sessionId && (entry.hostId ?? "") === (current.hostId ?? ""));
}

/**
 * The entry `direction` steps from the current session, wrapping at the ends,
 * optionally skipping entries that fail `accept`. With no current session
 * (home, a project board) forward starts at the first entry and backward at
 * the last. The current session itself is never returned.
 *
 * `shown` is the order the current session's group shows its rows. A row the
 * list leaves out, such as an archived parent the tree shows for context,
 * steps from its place there: to the nearest listed row in that direction,
 * else past the group's last (or first) listed row.
 */
export function stepSessionNav<T extends { sessionId: string; hostId?: string }>(
	list: readonly T[],
	current: NavCursor,
	direction: -1 | 1,
	accept: (entry: T) => boolean = () => true,
	shown: readonly string[] = [],
): T | undefined {
	const currentIndex = indexOfCurrent(list, current);
	let start = currentIndex === -1 ? (direction === 1 ? -1 : list.length) : currentIndex;
	const at = currentIndex === -1 && current.sessionId ? shown.indexOf(current.sessionId) : -1;
	if (at !== -1) {
		const listed = (ids: readonly string[]) => ids.map((id) => indexOfCurrent(list, { sessionId: id, hostId: current.hostId })).filter((index) => index !== -1);
		const before = listed(shown.slice(0, at)).at(-1);
		const after = listed(shown.slice(at + 1))[0];
		if (direction === 1) start = after !== undefined ? after - 1 : before ?? start;
		else start = before !== undefined ? before + 1 : after ?? start;
	}
	for (let step = 1; step <= list.length; step += 1) {
		const index = (((start + direction * step) % list.length) + list.length) % list.length;
		if (index === currentIndex) return undefined;
		if (accept(list[index])) return list[index];
	}
	return undefined;
}

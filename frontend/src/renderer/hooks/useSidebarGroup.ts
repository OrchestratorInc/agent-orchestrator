import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { decisionsFirst, EMPTY_GROUP_ORDER, type GroupOrder, isPinnedWorker, orderGroupSessions, pruneGroupOrder, readyFirst } from "../lib/sidebar-order";
import { getSessionRowIndicator, type SessionRowIndicator } from "../lib/session-presentation";
import { isOrchestratorSession, type WorkspaceSession } from "../types/workspace";

export function isUrgentMarker(marker: SessionRowIndicator | null): boolean {
	return marker === "input" || marker === "attention";
}

type GroupSnapshot = {
	ids: Set<string>;
	hasCloud: boolean;
	arrivals: Set<string>;
	urgent: Set<string>;
};

export function useSidebarGroup(visible: readonly WorkspaceSession[], limit: number, group: "project" | "projectless") {
	const [order, setSessionOrder] = useState<GroupOrder>(EMPTY_GROUP_ORDER);
	useEffect(() => setSessionOrder((current) => pruneGroupOrder(current, visible)), [visible]);

	const [mountedAt] = useState(Date.now);
	const previous = useRef<GroupSnapshot | null>(null);
	const { sessions, sessionLimit, snapshot } = useMemo(() => {
		const last = previous.current;
		const ids = new Set(visible.map((session) => session.id));
		const hasCloud = visible.some((session) => session.cloud);
		const arrivals = new Set<string>();
		const urgent = new Set<string>();
		const manualOrder = order.pinned.length + order.rest.length > 0;
		const floatAttention = group === "project" && !manualOrder;
		const sessions = orderGroupSessions(visible, order, (rest) => {
			if (floatAttention) {
				for (const session of rest) {
					if (isUrgentMarker(getSessionRowIndicator(session))) urgent.add(session.id);
				}
			}
			let keepLeading = !rest.some(({ id }) => urgent.has(id) && last?.ids.has(id) && !last.urgent.has(id));
			const newest: WorkspaceSession[] = [];
			const flagged: WorkspaceSession[] = [];
			const other: WorkspaceSession[] = [];
			for (const session of rest) {
				const { id } = session;
				// Cloud history can arrive after the project or local Sessions list has rendered.
				const loadingCloud = session.cloud && !last?.hasCloud;
				const added = last && !last.ids.has(id) && !session.needsResume && !isOrchestratorSession(session)
					&& (!loadingCloud || Date.parse(session.createdAt ?? "") >= mountedAt);
				if (added || (keepLeading && last?.arrivals.has(id) && !order.rest.includes(id))) {
					arrivals.add(id);
					newest.push(session);
				} else {
					keepLeading = false;
					if (urgent.has(id)) flagged.push(session);
					else other.push(session);
				}
			}
			// Without the user's own order, a session waiting on the user's
			// decision leads the rest, then one ready to merge, below any that
			// just arrived.
			const settled = [...flagged, ...other];
			return [...newest, ...(manualOrder ? settled : decisionsFirst(readyFirst(settled)))];
		});
		const pinnedCount = sessions.findIndex((session) => !isPinnedWorker(session));
		const sessionLimit = Math.max(limit, pinnedCount < 0 ? sessions.length : pinnedCount + Number(arrivals.size > 0));
		return { sessions, sessionLimit, snapshot: { ids, hasCloud, arrivals, urgent } };
	}, [group, limit, mountedAt, order, visible]);

	useLayoutEffect(() => {
		previous.current = snapshot;
	}, [snapshot]);
	return { sessions, setSessionOrder, sessionLimit };
}

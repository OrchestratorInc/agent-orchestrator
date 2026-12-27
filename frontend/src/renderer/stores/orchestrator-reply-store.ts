import { useEffect, useRef } from "react";
import { create } from "zustand";
import { accountFailure, daemonTurnIds, ownTurnPlans, shownWakeItems, turnStanding } from "../components/chat/background-turns";
import { indexWorkerUpdates, placeBatchedReports } from "../components/chat/WorkerUpdates";
import { fetchRecentConversation } from "../hooks/useConversation";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { isUserQueuePrompt } from "../types/conversation";
import { worksOutOfSight, type WorkspaceSession } from "../types/workspace";

const STORAGE_KEY = "ao.orchestrator.replies";

/** Per project: when its orchestrator last finished a reply, up to when the user has seen them, and their last message it has taken up. */
type Stored = { replyAt: Record<string, number>; seenAt: Record<string, number>; handledAt: Record<string, number> };

function load(): Stored {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
		if (saved && typeof saved === "object") {
			const { replyAt, seenAt, handledAt } = saved as Partial<Stored>;
			if (replyAt && typeof replyAt === "object" && seenAt && typeof seenAt === "object") return { replyAt, seenAt, handledAt: handledAt && typeof handledAt === "object" ? handledAt : {} };
		}
	} catch {}
	return { replyAt: {}, seenAt: {}, handledAt: {} };
}

function persist(state: Stored) {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
	} catch {}
}

type OrchestratorReplyStore = Stored & {
	recordReply: (key: string, at: number) => void;
	markSeen: (key: string, at: number) => void;
	markHandled: (key: string, at: number) => void;
};

export const useOrchestratorReplyStore = create<OrchestratorReplyStore>((set, get) => {
	// Every mounted button observes the same turn end; record it once.
	const advance = (field: keyof Stored) => (key: string, at: number) => {
		const { replyAt, seenAt, handledAt } = get();
		const stored = { replyAt, seenAt, handledAt };
		if ((stored[field][key] ?? 0) >= at) return;
		const next = { ...stored, [field]: { ...stored[field], [key]: at } };
		persist(next);
		set(next);
	};
	return { ...load(), recordReply: advance("replyAt"), markSeen: advance("seenAt"), markHandled: advance("handledAt") };
});

export const orchestratorReplyKey = (projectId: string, hostId?: string) => `${hostId ?? ""}:${projectId}`;

type Check = { standsOut: boolean | "unsure"; yoursWaiting: boolean };

const checks = new Map<string, Promise<Check>>();

function settledTurnsStandOut(id: string, sessionId: string, hostId: string | undefined, since: number, until: number, v2: boolean): Promise<Check> {
	let check = checks.get(id);
	if (!check) {
		check = fetchRecentConversation(sessionId, hostId).then((snapshot): Check => {
			const prompted = new Set(snapshot.items.flatMap((item) => isUserQueuePrompt(item) && item.turnId ? [item.turnId] : []));
			const yoursWaiting = snapshot.turns.some((turn) => (turn.hasHumanPrompt || prompted.has(turn.id)) && (turn.state === "queued" || turn.state === "running"));
			if (snapshot.hasMoreBefore && !(Date.parse(snapshot.items[0]?.createdAt ?? "") <= since)) return { standsOut: true, yoursWaiting };
			const index = indexWorkerUpdates(snapshot.items);
			const { under } = placeBatchedReports(snapshot.batchedDeliveries ?? [], snapshot.items);
			const from = Math.floor(since / 1000) * 1000;
			const settled = snapshot.turns.filter((turn) => turn.state !== "cancelled" && Date.parse(turn.completedAt ?? "") >= from);
			const ids = new Set(settled.map((turn) => turn.id));
			const plans = ownTurnPlans(snapshot);
			const hiddenTurns = v2 ? daemonTurnIds(snapshot) : undefined;
			const drained = (snapshot.batchedDeliveries ?? []).filter((delivery) => ids.has(delivery.deliveredWithTurnId));
			const standsOut = [...settled, ...drained.map((delivery) => ({ id: delivery.turnId, state: "completed", hasHumanPrompt: false }))].some((turn) => {
				if (turn.hasHumanPrompt || accountFailure(turn)) return true;
				const items = snapshot.items.filter((item) => item.turnId === turn.id);
				if (items.length === 0 && !ids.has(turn.id)) return false;
				const shown = hiddenTurns ? shownWakeItems(items, turn, hiddenTurns) : items;
				if (hiddenTurns && shown.length === 0) return false;
				const standing = turnStanding(shown, turn, index, under, plans.get(turn.id));
				return standing !== "background" && standing !== "replaced";
			});
			const started = snapshot.turns.some((turn) => {
				const began = Date.parse(turn.startedAt ?? turn.requestedAt);
				return turn.state === "running" && began >= from && began <= until;
			});
			return { standsOut: standsOut || ((settled.length === 0 || started) && "unsure"), yoursWaiting };
		}).catch(() => ({ standsOut: true, yoursWaiting: true }));
		checks.set(id, check);
		void check.finally(() => checks.delete(id));
	}
	return check;
}

export type OrchestratorReplyState = "working" | "unread" | null;

/**
 * What a project's orchestrator buttons should signal: a reply the user has not
 * seen, or a turn in progress. A reply is the orchestrator's activity settling
 * from working back to idle or waiting for input, observed live from the
 * streamed workspace. Resets to idle on restore or resume never count, and tool
 * calls inside a turn keep it working. Viewing the orchestrator marks its
 * replies seen; both facts persist per project across restarts.
 */
export function useOrchestratorReplyState({ projectId, hostId, orchestrator, viewing }: {
	projectId?: string;
	hostId?: string;
	orchestrator?: WorkspaceSession;
	viewing: boolean;
}): OrchestratorReplyState {
	const key = projectId ? orchestratorReplyKey(projectId, hostId) : "";
	const replyAt = useOrchestratorReplyStore((state) => state.replyAt[key] ?? 0);
	const seenAt = useOrchestratorReplyStore((state) => state.seenAt[key] ?? 0);
	const handledAt = useOrchestratorReplyStore((state) => state.handledAt[key] ?? 0);
	const activityState = orchestrator?.activity?.state;
	const lastActivityAt = orchestrator?.activity?.lastActivityAt;
	const quiet = orchestrator?.mode === "chat" && !orchestrator.cloud;
	const lastUserAt = Date.parse(orchestrator?.lastUserMessageAt ?? "") || 0;
	const working = activityState === "active";
	const v2 = useOrchestratorMode(Boolean(orchestrator)) === "v2";
	const previous = useRef<{ id?: string; working: boolean; since: number; observed: boolean } | null>(null);
	const viewedAt = useRef(0);
	useEffect(() => {
		if (viewing) viewedAt.current = Date.now();
	}, [viewing]);
	useEffect(() => {
		const last = previous.current;
		const prev = last?.id === orchestrator?.id ? last : null;
		const parsed = Date.parse(lastActivityAt ?? "");
		const at = Number.isFinite(parsed) ? parsed : Date.now();
		previous.current = { id: orchestrator?.id, working, since: prev?.working ? prev.since : at, observed: Boolean(prev && (!prev.working || prev.observed)) };
		if (!key || !orchestrator || !prev?.working) return;
		if (activityState !== "idle" && activityState !== "waiting_input") return;
		const store = useOrchestratorReplyStore.getState();
		if (prev.observed && lastUserAt <= prev.since) store.markHandled(key, lastUserAt);
		if (!quiet || viewing || activityState === "waiting_input") {
			store.recordReply(key, at);
			return;
		}
		const checkedFrom = Date.now();
		void settledTurnsStandOut(`${key}:${at}:${prev.since}`, orchestrator.id, hostId, prev.since, at, v2).then(({ standsOut, yoursWaiting }) => {
			if (!yoursWaiting) useOrchestratorReplyStore.getState().markHandled(key, lastUserAt);
			const now = previous.current;
			if (standsOut === "unsure" && now?.id === orchestrator.id && now.working) {
				now.since = Math.min(now.since, prev.since);
				return;
			}
			if (!standsOut) return;
			const replies = useOrchestratorReplyStore.getState();
			replies.recordReply(key, at);
			if (viewedAt.current >= checkedFrom) replies.markSeen(key, at);
		});
	}, [activityState, hostId, key, lastActivityAt, lastUserAt, orchestrator, quiet, v2, viewing, working]);
	useEffect(() => {
		if (viewing && key && replyAt > seenAt) useOrchestratorReplyStore.getState().markSeen(key, replyAt);
	}, [key, replyAt, seenAt, viewing]);
	if (!orchestrator || viewing) return null;
	if (working && !worksOutOfSight(orchestrator, v2) && (!quiet || lastUserAt > handledAt)) return "working";
	return replyAt > seenAt ? "unread" : null;
}

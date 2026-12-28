import { useEffect, useState } from "react";
import type { DashboardSession, OrchestratorLink } from "../api";
import { useAppSelector } from "../store";
import type { ConversationSnapshot } from "./types";

/** The board's status can trail the end of a turn by a read. */
const SETTLE_MS = 2_000;

const atWork = (session: Pick<DashboardSession, "status">) => session.status === "working" || session.status === "spawning";

function startedHelpers(snapshot: ConversationSnapshot): boolean {
	return snapshot.items.some((item) => item.kind === "activity" && item.activityKind === "ao_action" && item.detail?.action === "session.spawned" && item.detail.subagent === true);
}

/**
 * Whether an orchestrator between turns still waits on agents it started. Its
 * workers are on the board; its subagents show only as its own working status.
 */
export function useWaitsOnAgents(orchestrator: OrchestratorLink | undefined, snapshot: ConversationSnapshot | undefined): boolean {
	const workerAtWork = useAppSelector((state) => Boolean(orchestrator) && state.sessions.some((worker) => worker.parentSessionId === orchestrator?.id && atWork(worker)));
	const resting = Boolean(orchestrator && !orchestrator.isTerminal && snapshot?.controller.state === "ready" && !snapshot.turns.some((turn) => turn.state === "running" || turn.state === "queued"));
	const waits = resting && (workerAtWork || (orchestrator?.status === "working" && Boolean(snapshot && startedHelpers(snapshot))));
	const [settled, setSettled] = useState(false);
	useEffect(() => {
		if (!waits) {
			setSettled(false);
			return;
		}
		const timer = setTimeout(() => setSettled(true), SETTLE_MS);
		return () => clearTimeout(timer);
	}, [waits]);
	return waits && settled;
}

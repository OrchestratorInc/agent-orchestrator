import { useEffect, useState } from "react";
import { isSettingUp, onlyGreetingNote } from "./orchestratorChat";
import type { ConversationSnapshot } from "./types";

/** A new orchestrator's agent is ready a moment before its hello starts. */
const GREETING_GAP_MS = 4_000;

/** `on`, and for `ms` after it stops. With `from`, it starts as though it had just been on. */
function useLinger(on: boolean, ms: number, from: boolean): boolean {
	const [held, setHeld] = useState(on || from);
	if (on && !held) setHeld(true);
	useEffect(() => {
		if (on || !held) return;
		const timer = setTimeout(() => setHeld(false), ms);
		return () => clearTimeout(timer);
	}, [on, held, ms]);
	return on || held;
}

/** Whether a V2 orchestrator's chat is still waiting for its hello, so there is no one to write to yet. */
export function useOrchestratorSetup(snapshot: ConversationSnapshot | undefined, { orchestrator, starting, failed, justMade }: { orchestrator: boolean; starting: boolean; failed: boolean; justMade: boolean }): boolean {
	const quiet = orchestrator && !failed && (!snapshot || onlyGreetingNote(snapshot.items));
	const waiting = useLinger(quiet && (starting || Boolean(snapshot && isSettingUp(snapshot.controller.state, snapshot.turns))), GREETING_GAP_MS, justMade);
	return quiet && waiting;
}

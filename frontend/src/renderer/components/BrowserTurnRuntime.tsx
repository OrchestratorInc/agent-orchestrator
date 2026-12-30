import { useEffect } from "react";
import { useBrowserTurnSessions } from "../hooks/useWorkspaceQuery";
import { aoBridge } from "../lib/bridge";

/** Tells the browser host which sessions' agents are mid-turn, for takeover and the agent's tab border. */
export function BrowserTurnRuntime() {
	const turns = useBrowserTurnSessions().data;
	const serialized = turns ? JSON.stringify(turns) : "";
	useEffect(() => {
		if (serialized) void aoBridge.browser.setAgentTurns(JSON.parse(serialized));
	}, [serialized]);
	return null;
}

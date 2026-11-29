import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useEffect, useRef } from "react";
import { AoError } from "../../../shared/telemetry/ao-error";
import { useApp } from "../store";
import { ApprovalOverlay } from "./ApprovalOverlay";
import { decideApproval, subscribeApprovals } from "./localApprovals";
import type { ApprovalCard, ApprovalDecision } from "./types";

/**
 * A paired machine's session, read in its chat or terminal: the approval its
 * agent waits on shows here too, inline, so someone who missed the push still
 * sees it before it times out. Preview shows the same card over the page.
 * It reads only while its screen is focused: Preview, Files or an artifact
 * pushed over the chat leaves it mounted, and must not poll twice.
 */
export function LocalSessionApprovals({ sessionId }: { sessionId: string }) {
	const { config } = useApp();
	const focused = useIsFocused();
	const currentConfig = useRef(config);
	useEffect(() => { currentConfig.current = config; }, [config]);
	const subscribe = useCallback((onChange: (cards: ApprovalCard[]) => void) =>
		config && sessionId && focused ? subscribeApprovals(config, sessionId, onChange) : () => {}, [config, focused, sessionId]);
	const decide = useCallback((id: string, decision: ApprovalDecision) => {
		if (!currentConfig.current) return Promise.reject(new AoError("BROWSER_APPROVAL_OFFLINE", "Not connected to this machine"));
		return decideApproval(currentConfig.current, id, decision);
	}, []);
	return <ApprovalOverlay subscribe={subscribe} decide={decide} />;
}

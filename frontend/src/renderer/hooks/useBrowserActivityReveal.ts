import { useEffect, useRef } from "react";
import { useUiStore } from "../stores/ui-store";
import type { ObservedBrowserAgentActivity } from "./useBrowserView";

const BROWSER_REVEAL_ACTIONS = new Set(["open", "tab-new", "run"]);
// The user message Browser last opened for, by session. Kept outside the view so
// coming back to the session does not open a panel the user closed.
const browserRevealedTurns = new Map<string, string>();

export function useBrowserActivityReveal({
	enabled,
	clearUnseenOnVisible,
	uiSessionId,
	viewId,
	agentBrowserActive,
	agentBrowserActivity,
	lastUserMessageAt,
	browserVisible,
	isBrowserVisible,
	onReveal,
	onPassiveActivity,
}: {
	enabled: boolean;
	clearUnseenOnVisible: boolean;
	uiSessionId: string;
	viewId: string;
	agentBrowserActive: boolean;
	agentBrowserActivity: ObservedBrowserAgentActivity | null;
	lastUserMessageAt?: string;
	browserVisible: boolean;
	isBrowserVisible: () => boolean;
	onReveal: () => void;
	onPassiveActivity?: () => void;
}) {
	const revealedCommandsRef = useRef<{ sessionId: string; commands: Set<string> }>({
		sessionId: uiSessionId,
		commands: new Set(),
	});
	const enteredActivityRef = useRef<ObservedBrowserAgentActivity | null>(null);
	const setBrowserUnseen = useUiStore((state) => state.setBrowserUnseen);

	// Explicit open commands reveal once per command. A fast command's start
	// and finish can share a React render, so either event can consume its ID.
	// Later completion and UI changes must not override a user's close. Only a
	// command whose start arrived while this session was on screen counts: one
	// begun while the user was elsewhere would otherwise pop Browser open a
	// moment after they switch in. browser_run reveals once per user message;
	// its later commands in that turn only badge Browser, as passive ones do.
	// Entering a session whose agent is mid-task in the browser opens Browser at
	// once, unless it already opened for this message.
	useEffect(() => {
		if (revealedCommandsRef.current.sessionId !== uiSessionId) {
			revealedCommandsRef.current = { sessionId: uiSessionId, commands: new Set() };
		}
		if (!enabled) return;
		const activity = agentBrowserActivity;
		const turn = lastUserMessageAt ?? "";
		if (activity?.action === "entered" && enteredActivityRef.current !== activity) {
			enteredActivityRef.current = activity;
			if (browserRevealedTurns.get(uiSessionId) !== turn) {
				browserRevealedTurns.set(uiSessionId, turn);
				onReveal();
				return;
			}
		}
		if (activity && (BROWSER_REVEAL_ACTIONS.has(activity.action) || activity.reveal)) {
			if (!activity.commandId || activity.viewId !== viewId || !activity.startObserved) {
				if (agentBrowserActive && !isBrowserVisible()) setBrowserUnseen(uiSessionId, true);
				return;
			}
			const commands = revealedCommandsRef.current.commands;
			if (commands.has(activity.commandId)) return;
			commands.add(activity.commandId);
			// Bound deduplication memory while retaining recent overlapping commands.
			if (commands.size > 64) commands.delete(commands.values().next().value!);
			if (activity.action !== "run" || browserRevealedTurns.get(uiSessionId) !== turn) {
				browserRevealedTurns.set(uiSessionId, turn);
				onReveal();
				return;
			}
			onPassiveActivity?.();
			if (!isBrowserVisible()) setBrowserUnseen(uiSessionId, true);
			return;
		}
		if (!agentBrowserActive) return;
		onPassiveActivity?.();
		if (!isBrowserVisible()) setBrowserUnseen(uiSessionId, true);
	}, [
		agentBrowserActive,
		agentBrowserActivity,
		browserVisible,
		enabled,
		isBrowserVisible,
		lastUserMessageAt,
		onPassiveActivity,
		onReveal,
		setBrowserUnseen,
		uiSessionId,
		viewId,
	]);

	// Opening Browser consumes the pending activity indicator, including the
	// case where the inspector was collapsed while already parked on Browser.
	useEffect(() => {
		if (clearUnseenOnVisible && isBrowserVisible()) {
			setBrowserUnseen(uiSessionId, false);
		}
	}, [browserVisible, clearUnseenOnVisible, isBrowserVisible, setBrowserUnseen, uiSessionId]);
}

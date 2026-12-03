import { useNavigation } from "expo-router";
import { useEffect } from "react";
import { Platform } from "react-native";
import { announceSessionShown } from "./agentSwitcherStore";

/** Whether a session page was opened from the agent switcher's cards (the route's `via`). */
export function openedFromSwitcher(params: unknown): boolean {
	return typeof params === "object" && params !== null && (params as { via?: unknown }).via === "switcher";
}

// The stack's own slide (stackScreenOptions), taken back for the way out.
const STACK_ANIMATION = Platform.OS === "android" ? "ios_from_right" : "default";
// Past the switcher's fade off the page.
const RESTORE_AFTER_MS = 900;

/**
 * A session page tells the switcher standing over it once it has drawn, so the
 * switcher fades off the chat itself. Opened from the switcher, the page came
 * in with no slide, under the switcher's card; it takes the stack's slide back
 * afterwards, or going back would snap it away.
 */
export function useSwitcherArrival(sessionId: string, via: string | undefined, shown: boolean): void {
	const navigation = useNavigation();
	useEffect(() => {
		if (shown && sessionId) announceSessionShown(sessionId);
	}, [sessionId, shown]);
	useEffect(() => {
		if (via !== "switcher") return;
		const timer = setTimeout(() => navigation.setOptions({ animation: STACK_ANIMATION }), RESTORE_AFTER_MS);
		return () => clearTimeout(timer);
	}, [navigation, via]);
}

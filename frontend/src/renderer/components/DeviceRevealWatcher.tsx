import { useEffect, useRef } from "react";
import { deviceRevealStep, type DeviceBaseline } from "../lib/device-reveal";
import { useSessionDevice } from "./DevicePanel";

/**
 * Opens the Device tab when an agent's `ao device open` gives the session a
 * device while it is on screen, as `ao preview` reveals Browser; entering a
 * session that already holds one does not. A component of its own so the lease
 * poll re-renders this, not the whole session view.
 */
export function DeviceRevealWatcher({
	enabled,
	onReveal,
	sessionId,
	terminated,
	uiSessionId,
}: {
	enabled: boolean;
	onReveal: () => void;
	sessionId: string;
	terminated: boolean;
	uiSessionId: string;
}) {
	const lease = useSessionDevice(sessionId, enabled && !terminated);
	const key = lease.data ? `${lease.data.device.id}:${lease.data.openedAt}` : "";
	const baselineRef = useRef<DeviceBaseline | null>(null);
	const updatedAt = lease.dataUpdatedAt;
	// The lease answer already cached when this session was entered: it is from
	// an earlier visit, not what the session holds now.
	const enteredRef = useRef({ sessionId: "", cachedAt: 0 });
	// Entering a session starts over: the baseline kept from another session,
	// or from an earlier visit here, would make a lease opened while away read
	// as news when this session's (possibly stale) answer arrives.
	if (enteredRef.current.sessionId !== uiSessionId) {
		enteredRef.current = { sessionId: uiSessionId, cachedAt: updatedAt };
		baselineRef.current = null;
	}
	const onRevealRef = useRef(onReveal);
	onRevealRef.current = onReveal;
	const pending = lease.isPending;
	useEffect(() => {
		if (!enabled || pending) return;
		const step = deviceRevealStep(baselineRef.current, { sessionId: uiSessionId, key, dataUpdatedAt: updatedAt, cachedAt: enteredRef.current.cachedAt });
		baselineRef.current = step.baseline;
		if (step.reveal && !terminated) onRevealRef.current();
	}, [enabled, key, pending, terminated, uiSessionId, updatedAt]);
	return null;
}

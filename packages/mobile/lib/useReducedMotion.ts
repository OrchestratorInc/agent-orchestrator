import { useSyncExternalStore } from "react";
import { AccessibilityInfo, type NativeEventSubscription } from "react-native";

const listeners = new Set<() => void>();
let lastReducedMotion = false;
let subscription: NativeEventSubscription | undefined;
let readState: "needed" | "pending" | "current" = "needed";

function update(enabled: boolean) {
	readState = "current";
	if (lastReducedMotion === enabled) return;
	lastReducedMotion = enabled;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	if (!subscription) {
		const current = AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
			if (subscription === current) update(enabled);
		});
		subscription = current;
	}
	if (readState === "needed") {
		const current = subscription;
		readState = "pending";
		void AccessibilityInfo.isReduceMotionEnabled()
			.then((enabled) => {
				if (subscription === current && readState === "pending") update(enabled);
			})
			.catch(() => {
				if (subscription === current && readState === "pending") readState = "needed";
			});
	}
	return () => {
		listeners.delete(listener);
		if (listeners.size > 0) return;
		subscription?.remove();
		subscription = undefined;
		readState = "needed";
	};
}

function snapshot() {
	return lastReducedMotion;
}

export function useReducedMotion(): boolean {
	return useSyncExternalStore(subscribe, snapshot);
}

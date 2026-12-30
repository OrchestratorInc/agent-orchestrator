import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

let lastReducedMotion = false;

/**
 * Whether the user has asked the OS to reduce motion.
 *
 * Lifted verbatim from the two sidebar shells, which each carried an identical
 * copy of this effect and were the only things in the app that honoured the
 * setting at all. Everything else — most visibly `Dot`, which loops forever —
 * animated regardless.
 *
 * Live, not read-once: the subscription matters because a user who turns the
 * setting on while the app is foregrounded expects it to take effect without
 * relaunching.
 *
 * The pure decisions that consume this live in motion.ts, so the rules stay
 * unit-testable without a React Native runtime — the same split as pushStatus.ts
 * against the screens that read it.
 */
export function useReducedMotion(): boolean {
	const [reduceMotion, setReduceMotion] = useState(lastReducedMotion);

	useEffect(() => {
		let acceptRead = true;
		void AccessibilityInfo.isReduceMotionEnabled()
			.then((enabled) => {
				if (!acceptRead) return;
				lastReducedMotion = enabled;
				setReduceMotion(enabled);
			})
			.catch(() => {});
		const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
			acceptRead = false;
			lastReducedMotion = enabled;
			setReduceMotion(enabled);
		});
		return () => {
			acceptRead = false;
			subscription.remove();
		};
	}, []);

	return reduceMotion;
}

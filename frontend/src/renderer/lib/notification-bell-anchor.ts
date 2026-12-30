import { type RefObject, useEffect } from "react";
import { BELL_RING_SPRING, BELL_RING_VELOCITY, springSwing } from "./motion";

const ringListeners = new Set<() => void>();

export function ringNotificationBell() {
	for (const listener of ringListeners) listener();
}

let ringKeyframes: Keyframe[] | undefined;
let ringDurationMs = 0;

function bellRing(): { keyframes: Keyframe[]; durationMs: number } {
	if (!ringKeyframes) {
		const { values, durationMs } = springSwing(BELL_RING_SPRING, BELL_RING_VELOCITY);
		ringKeyframes = values.map((degrees) => ({ transform: `rotate(${degrees.toFixed(2)}deg)` }));
		ringDurationMs = durationMs;
	}
	return { keyframes: ringKeyframes, durationMs: ringDurationMs };
}

function prefersReducedMotion(): boolean {
	return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Swings the bell icon from its top when it rings, like a bell struck once:
 * out, back past centre and settling (BELL_RING_SPRING). Only `transform`
 * moves, so it runs on the compositor. A ring while one is still swinging
 * lets that one finish rather than jump; reduced motion keeps the bell still.
 */
export function useNotificationBellRing(icon: RefObject<Element | null>, enabled: boolean) {
	useEffect(() => {
		if (!enabled) return;
		let swing: Animation | undefined;
		const ring = () => {
			const element = icon.current;
			if (!element || typeof element.animate !== "function" || prefersReducedMotion()) return;
			if (swing && swing.playState === "running") return;
			const { keyframes, durationMs } = bellRing();
			swing = element.animate(keyframes, { duration: durationMs });
		};
		ringListeners.add(ring);
		return () => {
			ringListeners.delete(ring);
			swing?.cancel();
		};
	}, [enabled, icon]);
}

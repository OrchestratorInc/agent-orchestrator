import { MOTION_MS } from "../../../../packages/shared/theme/foundations.generated";

export { MOTION_MS, EASE_OUT, EASE_IN_OUT, EASE_DRAWER } from "../../../../packages/shared/theme/foundations.generated";

/** MOTION_MS in seconds, for framer-motion. */
export const MOTION_S = {
	quick: MOTION_MS.quick / 1000,
	fast: MOTION_MS.fast / 1000,
	normal: MOTION_MS.normal / 1000,
	moderate: MOTION_MS.moderate / 1000,
	slow: MOTION_MS.slow / 1000,
	panel: MOTION_MS.panel / 1000,
	shell: MOTION_MS.shell / 1000,
} as const;

/** A bezier tuple as a CSS/Web Animations easing string. */
export function cssEase(curve: readonly [number, number, number, number]): string {
	return `cubic-bezier(${curve.join(", ")})`;
}

/**
 * Both sidebars' open/close under Interface v2: a critically damped spring
 * (no overshoot) that settles in about MOTION_MS.shell. Unlike a duration and
 * a curve, a spring keeps its velocity when a toggle reverses it mid-flight,
 * so it slows, turns and lands instead of snapping back or speeding up (a
 * reversed CSS transition replays in a fraction of its duration).
 */
// Critically damped: damping = 2 * sqrt(stiffness * mass). ω = sqrt(850) ≈ 29.2/s,
// so a sweep is 98% of the way there (ωt ≈ 5.8) at about 200ms.
export const SHELL_SPRING = { stiffness: 850, damping: 58.3, mass: 1 } as const;

export type SpringState = { x: number; v: number };

/** Advances `state` toward `target` by `dt` seconds. Returns true once it has landed (and snaps it there). */
export function stepSpring(state: SpringState, target: number, dt: number, spring: { stiffness: number; damping: number; mass: number } = SHELL_SPRING): boolean {
	// Semi-implicit Euler in small steps stays stable across long frames.
	let remaining = Math.min(dt, 0.1);
	while (remaining > 0) {
		const h = Math.min(remaining, 1 / 240);
		const force = -spring.stiffness * (state.x - target) - spring.damping * state.v;
		state.v += (force / spring.mass) * h;
		state.x += state.v * h;
		remaining -= h;
	}
	if (Math.abs(state.x - target) < 0.5 && Math.abs(state.v) < 20) {
		state.x = target;
		state.v = 0;
		return true;
	}
	return false;
}

/**
 * The notification bell's ring: an underdamped spring kicked sideways, so the
 * bell swings out, back past centre and settles in smaller swings (ding, dong,
 * ding), about three a second and still in under a second. Springs keep their
 * own rhythm (DESIGN.md §10); `springSwing` samples it for `element.animate`.
 */
// ω = sqrt(400) = 20/s, damping ratio 8 / (2 * 20) = 0.2: each swing is about half the last.
export const BELL_RING_SPRING = { stiffness: 400, damping: 8, mass: 1 } as const;
/** The kick, in degrees a second: the first swing reaches about 15°. */
export const BELL_RING_VELOCITY = 400;

/** A swiped chat bubble let go (useSwipeToReply): a short spring back to rest, overshooting it a little once. */
// ω = sqrt(700) ≈ 26.5/s, damping ratio 40 / (2 * 26.5) ≈ 0.75: settled in about 300ms.
export const SWIPE_BACK_SPRING = { stiffness: 700, damping: 40, mass: 1 } as const;

/**
 * A floating card let go after a drag, or moving out of another panel's way:
 * just underdamped, so it carries its weight a hair past the spot and settles
 * back, in about 350ms.
 */
// ω = sqrt(380 / 1.1) ≈ 18.6/s, damping ratio 34 / (2 * sqrt(380 * 1.1)) ≈ 0.83: about 0.5% overshoot.
export const FLOATING_CARD_SPRING = { stiffness: 380, damping: 34, mass: 1.1 } as const;

/**
 * Samples a spring let go at `from` (0 unless given) with `velocity`, one value a frame at
 * 60 frames a second, until it lands back on 0. Played with linear steps
 * between the samples, the frames are the spring itself, not a curve.
 */
export function springSwing(
	spring: { stiffness: number; damping: number; mass: number },
	velocity: number,
	from = 0,
): { values: number[]; durationMs: number } {
	const frame = 1 / 60;
	const state: SpringState = { x: from, v: velocity };
	const values = [from];
	// Three seconds at most, so a spring that never lands still ends.
	for (let step = 0; step < 180; step++) {
		const landed = stepSpring(state, 0, frame, spring);
		values.push(state.x);
		if (landed) break;
	}
	values[values.length - 1] = 0;
	return { values, durationMs: Math.round((values.length - 1) * frame * 1000) };
}

import { defineAnimation, Easing, type EasingFunction, type EasingFunctionFactory } from "react-native-reanimated";

export const STEADY_STEP_MS = 1000 / 60;

// A frame held up by a stall counts as one frame, so the motion pauses instead of jumping.
export function steadyElapsed(elapsed: number, sincePrevious: number): number {
	"worklet";
	return elapsed + Math.min(Math.max(sincePrevious, 0), STEADY_STEP_MS);
}

type SteadyAnimation = {
	current: number;
	toValue: number;
	startValue: number;
	elapsed: number;
	last: number;
	ease: EasingFunction;
	callback?: (finished?: boolean) => void;
	onFrame: (animation: SteadyAnimation, now: number) => boolean;
	onStart: (animation: SteadyAnimation, value: number, now: number) => void;
};

// `withTiming` on a clock a blocked UI thread stops. `callback` must be a worklet: Babel only marks Reanimated's own.
export function withSteadyTiming(
	toValue: number,
	{ duration, easing = Easing.inOut(Easing.quad) }: { duration: number; easing?: EasingFunction | EasingFunctionFactory },
	callback?: (finished?: boolean) => void,
): number {
	"worklet";
	return defineAnimation<SteadyAnimation>(toValue, () => {
		"worklet";
		const onFrame = (animation: SteadyAnimation, now: number) => {
			animation.elapsed = steadyElapsed(animation.elapsed, now - animation.last);
			animation.last = now;
			if (duration <= 0 || animation.elapsed >= duration) {
				animation.current = animation.toValue;
				return true;
			}
			animation.current = animation.startValue + (animation.toValue - animation.startValue) * animation.ease(animation.elapsed / duration);
			return false;
		};
		const onStart = (animation: SteadyAnimation, value: number, now: number) => {
			animation.startValue = value;
			animation.current = value;
			animation.elapsed = 0;
			animation.last = now;
			animation.ease = typeof easing === "object" ? easing.factory() : easing;
		};
		return { onFrame, onStart, callback, toValue, current: toValue, startValue: 0, elapsed: 0, last: 0, ease: (x: number) => x } as SteadyAnimation;
	}) as unknown as number;
}

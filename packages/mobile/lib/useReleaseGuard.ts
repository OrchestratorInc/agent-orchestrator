import { useMemo, useRef } from "react";

type DevicePlatform = "ios" | "android";

export type ReleaseGuard = {
	/** The platform's device was given back. */
	released: (platform: DevicePlatform) => void;
	/** Taken when a start is asked for: whether the platform's device is still held, not released since. */
	heldSince: (platform: DevicePlatform) => () => boolean;
};

/**
 * Counts each platform's releases where they outlive the device shown, so a
 * start answered after its device was given back (even across a switch to the
 * other platform and back, which remounts the device view) cannot bring it back.
 */
export function useReleaseGuard(): ReleaseGuard {
	const counts = useRef<Record<DevicePlatform, number>>({ ios: 0, android: 0 });
	return useMemo(() => ({
		released: (platform) => { counts.current[platform] += 1; },
		heldSince: (platform) => {
			const at = counts.current[platform];
			return () => counts.current[platform] === at;
		},
	}), []);
}

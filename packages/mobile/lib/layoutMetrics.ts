export type Rect = { x: number; y: number; width: number; height: number };

/** What `modules/layout-metrics` reports for one view, in that view's own points. */
export type LayoutMetrics = {
	width: number;
	height: number;
	/** Stays true while the device is folded. */
	hasHinge: boolean;
	horizontalSizeClass: "compact" | "regular";
	/** The iPhone Duo's vertical bar is part of these. */
	safeArea: { left: number; right: number };
	/** The fold's crease, where UIKit reserves one (iOS 27.1). */
	divisions: Rect[];
};

/** A hardware type, not the room a screen has: a narrow window on the unfolded Duo is still `duo-unfolded`. */
export type DeviceType = "phone" | "duo-folded" | "duo-unfolded" | "pad";

export function deriveDeviceType(isPad: boolean, metrics: LayoutMetrics | null): DeviceType {
	if (isPad) return "pad";
	if (!metrics?.hasHinge) return "phone";
	return metrics.horizontalSizeClass === "regular" ? "duo-unfolded" : "duo-folded";
}

export function isDuo(deviceType: DeviceType): boolean {
	return deviceType === "duo-folded" || deviceType === "duo-unfolded";
}

export type SideInsets = { left: number; right: number };

export const NO_SIDE_INSETS: SideInsets = { left: 0, right: 0 };

/** Clear of the side safe areas, and on the wider side of a crease that runs down the screen. */
export function contentSideInsets(metrics: LayoutMetrics | null): SideInsets {
	if (!metrics) return NO_SIDE_INSETS;
	let left = metrics.safeArea.left;
	let right = metrics.width - metrics.safeArea.right;
	for (const division of metrics.divisions) {
		if (division.height < metrics.height / 2) continue;
		const start = Math.max(left, division.x);
		const end = Math.min(right, division.x + division.width);
		if (end <= start) continue;
		if (right - end >= start - left) left = end;
		else right = start;
	}
	return { left, right: metrics.width - right };
}

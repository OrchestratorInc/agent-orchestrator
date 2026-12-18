import type { PanelBox } from "./cameraPanelLayout";
import type { PhotoLandingSpot } from "./photoLanding";

/**
 * How the photo a panel hands over flies into its composer tile, worked out
 * each frame against where the tile is then. The photo keeps the panel's box
 * for its layout the whole way and moves only by transforms, so no frame of
 * the flight has to lay the page out again.
 *
 * All lengths but `x`/`y` are in the box's own units, before `scale`: the
 * photo is cropped by `cropX`/`cropY` on each side to the tile's shape,
 * rounded by `corner`, and its picture shrunk by `imageScale` so it fills the
 * crop the way the tile's own picture fills the tile.
 */
export type PhotoFlight = {
	/** How far the box's centre moves, in points. */
	x: number;
	y: number;
	scale: number;
	cropX: number;
	cropY: number;
	corner: number;
	imageScale: number;
};

export function photoFlight(box: PanelBox, spot: PhotoLandingSpot, photo: { width: number; height: number } | null): PhotoFlight {
	"worklet";
	const aspect = spot.width / spot.height;
	// The largest part of the box with the tile's shape, around its centre.
	const wide = box.width / box.height > aspect;
	const width = wide ? box.height * aspect : box.width;
	const height = wide ? box.height : box.width / aspect;
	const scale = spot.width / width;
	// The picture covers the box; at the tile it covers the crop, as the tile's does.
	const known = photo !== null && photo.width > 0 && photo.height > 0;
	const imageScale = known ? Math.max(width / photo.width, height / photo.height) / Math.max(box.width / photo.width, box.height / photo.height) : 1;
	return {
		x: spot.x + spot.width / 2 - (box.x + box.width / 2),
		y: spot.y + spot.height / 2 - (box.y + box.height / 2),
		scale,
		cropX: (box.width - width) / 2,
		cropY: (box.height - height) / 2,
		corner: spot.corner / scale,
		imageScale,
	};
}

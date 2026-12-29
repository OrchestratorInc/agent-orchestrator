import { createContext, useContext } from "react";

type Point = { x: number; y: number };
type Bounds = { left: number; top: number; right: number; bottom: number };

/** A dialog places itself with a transform, so boxes inside it place from `origin` and clip to `bounds`. */
export type ArtifactOverlay = { container: HTMLElement; origin: () => Point; bounds: () => Bounds };

export const ArtifactOverlayContext = createContext<ArtifactOverlay | null>(null);

let windowOverlay: ArtifactOverlay | undefined;

/** The document's body, placed from the window's corner. */
export function windowArtifactOverlay(): ArtifactOverlay {
	return windowOverlay ??= {
		container: document.body,
		origin: () => ({ x: 0, y: 0 }),
		bounds: () => ({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }),
	};
}

export function useArtifactOverlay(): ArtifactOverlay {
	return useContext(ArtifactOverlayContext) ?? windowArtifactOverlay();
}

/** An overlay in `layer`, inside `element` (a dialog's content), whose fixed children are placed from its padding box. */
export function overlayInside(layer: HTMLElement, element: HTMLElement): ArtifactOverlay {
	const padding = (): Bounds => {
		const box = element.getBoundingClientRect();
		const left = box.left + element.clientLeft;
		const top = box.top + element.clientTop;
		return { left, top, right: left + element.clientWidth, bottom: top + element.clientHeight };
	};
	return {
		container: layer,
		origin: () => {
			const { left, top } = padding();
			return { x: left, y: top };
		},
		bounds: padding,
	};
}

/** Under `anchor`, or above without room, kept in the overlay's bounds even when `anchor` scrolls out. */
export function placeBeside(overlay: ArtifactOverlay, anchor: { top: number; bottom: number; left: number }, width: number, height: number, gap: number): { top: number; left: number; maxHeight: number } {
	const area = overlay.bounds();
	const origin = overlay.origin();
	const below = anchor.bottom + gap;
	const chosen = below + height <= area.bottom - gap ? below : anchor.top - gap - height;
	const top = Math.max(area.top + gap, Math.min(chosen, area.bottom - height - gap));
	// Too wide for the area, it keeps its left edge, where text starts.
	const left = Math.max(area.left + gap, Math.min(anchor.left, area.right - width - gap));
	return { top: top - origin.y, left: left - origin.x, maxHeight: Math.max(0, area.bottom - area.top - 2 * gap) };
}

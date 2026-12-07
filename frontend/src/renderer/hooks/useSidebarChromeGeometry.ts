import { useCallback, useLayoutEffect, useRef, type RefCallback, type RefObject } from "react";
import { isMacPlatform } from "../lib/platform";
import { isShellSweeping } from "../lib/shell-sweep";

/** `rail`: 0 open to 1 at the rail, set only for a sidebar that collapses to one. */
export type SidebarChromeGeometry = { width: number; progress: number; rail?: number };

const WIDTH_VAR = "--ao-sidebar-layout-width";
const PROGRESS_VAR = "--ao-sidebar-collapse-progress";
const RAIL_VAR = "--ao-sidebar-rail-progress";

// The sidebar animates its layout width every frame. Publishing that on <html>
// restyled the whole document each frame, so the value lives in this tiny store
// and only the session headers that consume it write it onto themselves.
let current: SidebarChromeGeometry | null = null;
const listeners = new Set<(geometry: SidebarChromeGeometry | null) => void>();

export function getSidebarChromeGeometry(): SidebarChromeGeometry | null {
	return current;
}

export function setSidebarChromeGeometry(next: SidebarChromeGeometry | null): void {
	if (next === current) return;
	if (next && current && next.width === current.width && next.progress === current.progress && next.rail === current.rail) return;
	current = next;
	for (const listener of [...listeners]) listener(next);
}

export function subscribeSidebarChromeGeometry(listener: (geometry: SidebarChromeGeometry | null) => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function collapseProgress(width: number, expandedWidth: number): number {
	return expandedWidth > 0 ? Math.max(0, Math.min(1, 1 - width / expandedWidth)) : 1;
}

/** Share the sidebar's actual animated layout with the fixed native chrome. */
/**
 * `rail`: the collapsed sidebar keeps a rail, so the gap's width alone says how
 * far the panel's chrome must clear the native buttons; progress stays 0.
 */
export function useSidebarChromeGeometry(ready: boolean, gapRef: RefObject<HTMLDivElement | null>, containerRef: RefObject<HTMLDivElement | null>, rail = false): void {
	useLayoutEffect(() => {
		if (!ready || !isMacPlatform()) return;
		const gap = gapRef.current;
		const container = containerRef.current;
		if (!gap || !container) return;
		// One synchronous read so the first paint is already correct. Every later
		// update comes from ResizeObserver entry sizes, which carry no forced layout.
		let width = gap.getBoundingClientRect().width;
		let expandedWidth = container.getBoundingClientRect().width;
		// The rail's width is a registered <length>, so this reads as pixels. Turning
		// Interface v2 on at runtime can run this before the shell sets the root
		// attribute that defines it, so keep reading until it is there.
		let railWidth = 0;
		const railProgress = () => {
			if (!railWidth) railWidth = Number.parseFloat(getComputedStyle(gap).getPropertyValue("--sidebar-width-rail")) || 0;
			return expandedWidth > railWidth ? Math.max(0, Math.min(1, (expandedWidth - width) / (expandedWidth - railWidth))) : 1;
		};
		const publish = () =>
			setSidebarChromeGeometry(rail ? { width, progress: 0, rail: railProgress() } : { width, progress: collapseProgress(width, expandedWidth) });
		publish();
		const observer = new ResizeObserver((entries) => {
			// During an animated sidebar sweep, ui/sidebar.tsx publishes the exact
			// gap width inside the animation rAF callback before layout, avoiding a
			// second post-layout style/layout cycle on every frame.
			if (isShellSweeping()) return;
			for (const entry of entries) {
				const size = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
				if (entry.target === gap) width = size;
				else if (entry.target === container) expandedWidth = size;
			}
			publish();
		});
		observer.observe(gap);
		observer.observe(container);
		// Native fullscreen widens the rail (Interface v2). Its class lands on the
		// shell root after the window's resize, through IPC and a render, so the
		// width is re-read when that class flips, never on the per-frame slide.
		const shellRoot = rail ? gap.closest(".app-shell-root") : null;
		let fullscreen = shellRoot?.classList.contains("native-fullscreen") ?? false;
		const classObserver = shellRoot
			? new MutationObserver(() => {
					const next = shellRoot.classList.contains("native-fullscreen");
					if (next === fullscreen) return;
					fullscreen = next;
					railWidth = 0;
					publish();
				})
			: null;
		if (shellRoot) classObserver?.observe(shellRoot, { attributes: true, attributeFilter: ["class"] });
		return () => {
			classObserver?.disconnect();
			observer.disconnect();
			setSidebarChromeGeometry(null);
		};
	}, [ready, gapRef, containerRef, rail]);
}

/**
 * Callback ref for a session header that clears the native macOS chrome. It
 * writes the sidebar geometry variables onto that one element (no React state,
 * no re-render per frame) and drops them when the header unmounts. Pass
 * `enabled: false` where the header does not use the clearance class.
 */
export function useSidebarChromeClearanceRef<T extends HTMLElement>(enabled = true): RefCallback<T> {
	const cleanup = useRef<(() => void) | null>(null);
	return useCallback(
		(element: T | null) => {
			cleanup.current?.();
			cleanup.current = null;
			if (!element || !enabled) return;
			let railSet = false;
			let lastWidth = "";
			let lastProgress = "";
			let lastRail = "";
			const apply = (geometry: SidebarChromeGeometry | null) => {
				if (geometry) {
					const nextWidth = `${geometry.width}px`;
					if (nextWidth !== lastWidth) {
						element.style.setProperty(WIDTH_VAR, nextWidth);
						lastWidth = nextWidth;
					}
					const nextProgress = String(geometry.progress);
					if (nextProgress !== lastProgress) {
						element.style.setProperty(PROGRESS_VAR, nextProgress);
						lastProgress = nextProgress;
					}
					// Only a rail sidebar (Interface v2) publishes this; otherwise it is
					// never touched, so the per-frame writes stay as they were.
					if (geometry.rail !== undefined) {
						const nextRail = String(geometry.rail);
						if (nextRail !== lastRail) {
							element.style.setProperty(RAIL_VAR, nextRail);
							lastRail = nextRail;
						}
						railSet = true;
					} else if (railSet) {
						element.style.removeProperty(RAIL_VAR);
						lastRail = "";
						railSet = false;
					}
				} else {
					element.style.removeProperty(WIDTH_VAR);
					element.style.removeProperty(PROGRESS_VAR);
					if (railSet) element.style.removeProperty(RAIL_VAR);
					lastWidth = "";
					lastProgress = "";
					lastRail = "";
					railSet = false;
				}
			};
			apply(current);
			const unsubscribe = subscribeSidebarChromeGeometry(apply);
			cleanup.current = () => {
				unsubscribe();
				apply(null);
			};
		},
		[enabled],
	);
}

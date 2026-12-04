import { useEffect, useRef, type RefObject } from "react";
import { aoBridge } from "../lib/bridge";
import { isWebLink, openLinkInSystemBrowser } from "../lib/external-link-policy";

/** A page that keeps following links is not opened in the browser more often than this. */
const MIN_OPEN_INTERVAL_MS = 1000;
let lastOpenedAt = Number.NEGATIVE_INFINITY;

function originOf(url: string): string | undefined {
	try {
		return new URL(url).origin;
	} catch {
		return undefined;
	}
}

/**
 * Opens links out of a shared or cloud artifact page in the browser. The page
 * is sandboxed without popups, so a link it follows can only move its frame,
 * which the app's frame-src refuses with an error page; the main process
 * reports each refused link. One is opened only when this frame shows the
 * page it came from and is the focused element, as after the person clicks
 * in it, so a script in a page nobody is using (a thumbnail, a background
 * tab) opens nothing. onRefused then reloads the page over the error (also
 * when a quick second link is not opened).
 */
export function useArtifactFrameLinks(frameRef: RefObject<HTMLIFrameElement | null>, onRefused: () => void): void {
	const onRefusedRef = useRef(onRefused);
	onRefusedRef.current = onRefused;
	useEffect(
		() =>
			aoBridge.cloudArtifact.onLinkRefused((link) => {
				const frame = frameRef.current;
				if (!frame || frame.ownerDocument.activeElement !== frame) return;
				const origin = originOf(frame.src);
				if (origin === undefined || origin !== originOf(link.frameUrl) || !isWebLink(link.url)) return;
				const now = Date.now();
				if (now - lastOpenedAt >= MIN_OPEN_INTERVAL_MS) {
					lastOpenedAt = now;
					void openLinkInSystemBrowser(link.url);
				}
				onRefusedRef.current();
			}),
		[frameRef],
	);
}

/** Test hook: forget the last open, so the interval does not span tests. */
export function resetArtifactFrameLinksForTest(): void {
	lastOpenedAt = Number.NEGATIVE_INFINITY;
}

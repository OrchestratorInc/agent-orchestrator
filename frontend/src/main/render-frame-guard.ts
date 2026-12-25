import type { WebContents, WebFrameMain } from "electron";
import { isAgentPageUrl, isCloudRenderPageUrl } from "../shared/agent-page-url";
import type { RemoteRegistry } from "./remote-registry";

const TRACKED_ARTIFACT_FRAME_PREFIXES = ["ao-artifact-frame-", "ao-cloud-frame-"];

function isTrackedArtifactFrameName(name: string | undefined): name is string {
	return typeof name === "string" && TRACKED_ARTIFACT_FRAME_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function createCloudArtifactFrameRegistry() {
	const pinnedByTreeNodeId = new Map<number, string>();
	const claimedNames = new Set<string>();
	return {
		pin(frameTreeNodeId: number, name: string | undefined): string | undefined {
			const existing = pinnedByTreeNodeId.get(frameTreeNodeId);
			if (existing) return existing;
			if (!isTrackedArtifactFrameName(name) || claimedNames.has(name)) return undefined;
			pinnedByTreeNodeId.set(frameTreeNodeId, name);
			claimedNames.add(name);
			return name;
		},
		resolve(frameTreeNodeId: number): string | undefined {
			return pinnedByTreeNodeId.get(frameTreeNodeId);
		},
		clear(): void {
			pinnedByTreeNodeId.clear();
			claimedNames.clear();
		},
	};
}

/** The access prefix of a cloud artifact file URL, or undefined for any other URL. */
export function cloudArtifactPrefix(url: URL): string | undefined {
	return /^(.*\/api\/cloud\/v1\/artifact-files\/[^/]+\/)/.exec(url.pathname)?.[1];
}

/**
 * Whether a subframe showing an agent page may not navigate to targetUrl.
 * The page's scripts can set their own frame's location; a frame that is a
 * render, or an HTML artifact framed in the chat, stays on that page (hash
 * changes only), as does a cloud session's render page on its control
 * plane. A cloud artifact file may open another file of its session,
 * under the same access prefix, and nothing else. isRemoteRender names a
 * remote host's render on its proxy's render origin, held like a render;
 * isRemoteArtifact its HTML artifact, held to its session's artifact origin.
 */
export function blocksRenderFrameNavigation(
	currentUrl: string,
	targetUrl: string,
	isRemoteRender: (url: string) => boolean = () => false,
	isRemoteArtifact: (url: string) => boolean = () => false,
): boolean {
	let currentParsed: URL;
	try {
		currentParsed = new URL(currentUrl);
	} catch {
		return false;
	}
	const prefix = cloudArtifactPrefix(currentParsed);
	if (prefix !== undefined) {
		try {
			const target = new URL(targetUrl);
			return target.origin !== currentParsed.origin || !target.pathname.startsWith(prefix);
		} catch {
			return true;
		}
	}
	if (isRemoteArtifact(currentUrl)) return !isRemoteArtifact(targetUrl) || new URL(targetUrl).origin !== currentParsed.origin;
	if (!isAgentPageUrl(currentUrl) && !isCloudRenderPageUrl(currentUrl) && !isRemoteRender(currentUrl)) return false;
	const current = new URL(currentUrl);
	try {
		const target = new URL(targetUrl);
		return target.origin !== current.origin || target.pathname !== current.pathname || target.search !== current.search;
	} catch {
		return true;
	}
}

/**
 * Applies blocksRenderFrameNavigation to every frame in one of the app's own
 * windows. The app moving its own frame (to the daemon's new port, or to an
 * artifact's inline origin) is not the page navigating away: onAppMove gets it.
 */
export function guardFrameNavigation(
	contents: Pick<WebContents, "on" | "mainFrame">,
	remotePages: Pick<RemoteRegistry, "isRenderUrl" | "isArtifactUrl">,
	onAppMove: (frame: WebFrameMain) => void = () => undefined,
): void {
	contents.on("will-frame-navigate", (event) => {
		if (event.isMainFrame || !event.frame) return;
		const app = contents.mainFrame;
		if (event.initiator?.processId === app.processId && event.initiator.routingId === app.routingId) return onAppMove(event.frame);
		if (blocksRenderFrameNavigation(event.frame.url, event.url, (url) => remotePages.isRenderUrl(url), (url) => remotePages.isArtifactUrl(url))) event.preventDefault();
	});
}

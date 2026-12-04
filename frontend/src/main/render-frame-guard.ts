import { isAgentPageUrl } from "../shared/agent-page-url";

/** The access prefix of a cloud artifact file URL, or undefined for any other URL. */
export function cloudArtifactPrefix(url: URL): string | undefined {
	return /^(.*\/api\/cloud\/v1\/artifact-files\/[^/]+\/)/.exec(url.pathname)?.[1];
}

/**
 * Whether a subframe showing an agent page may not navigate to targetUrl.
 * The page's scripts can set their own frame's location; a frame that is a
 * render, or an HTML artifact framed in the chat, stays on that page (hash
 * changes only). A cloud artifact file may open another file of its session,
 * under the same access prefix, and nothing else. isRemoteRender names a
 * remote host's render on its proxy's render origin, held like a render.
 */
export function blocksRenderFrameNavigation(currentUrl: string, targetUrl: string, isRemoteRender: (url: string) => boolean = () => false): boolean {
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
	if (!isAgentPageUrl(currentUrl) && !isRemoteRender(currentUrl)) return false;
	const current = new URL(currentUrl);
	try {
		const target = new URL(targetUrl);
		return target.origin !== current.origin || target.pathname !== current.pathname || target.search !== current.search;
	} catch {
		return true;
	}
}

/** Where published artifact links serve their files: one subdomain per link (the renderer CSP's frame-src lists these). */
const SHARE_CONTENT_DOMAINS = [".orchestratorusercontent.com", ".orchestratorusercontent-staging.com"];

/** Whether a URL is a shared link's file, served from its file host. */
export function isSharedArtifactFileUrl(url: URL): boolean {
	return url.protocol === "https:" && SHARE_CONTENT_DOMAINS.some((domain) => url.hostname.endsWith(domain));
}

/**
 * The link to open in the browser when an artifact page framed in the app,
 * a shared link's file or a cloud session's file, navigates its own frame
 * to targetUrl on another site; undefined otherwise. Such a page is sandboxed
 * without popups by its host, so a link it follows can only move its frame,
 * where the app's frame-src replaces the page with an error. Its own site
 * (another page of the shared link, another file of the session) is not a
 * link out.
 */
export function artifactFrameExternalLink(currentUrl: string, targetUrl: string): string | undefined {
	let current: URL;
	let target: URL;
	try {
		current = new URL(currentUrl);
		target = new URL(targetUrl);
	} catch {
		return undefined;
	}
	if (target.protocol !== "https:" && target.protocol !== "http:") return undefined;
	if (!isSharedArtifactFileUrl(current) && cloudArtifactPrefix(current) === undefined) return undefined;
	return target.origin === current.origin ? undefined : target.href;
}

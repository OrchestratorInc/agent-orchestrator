import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isAgentPageUrl, isCloudRenderPageUrl, isOwnPageRequest } from "../shared/agent-page-url";
import { isLocalAddress } from "./render-check-proxy";

type Resolve = (host: string) => Promise<Array<{ address: string; family: number }>>;

const resolveAll: Resolve = (host) => lookup(host, { all: true, verbatim: true }).catch(() => []);

const SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);

/** A frame as the request guard walks it: its URL, and the frame around it. */
export type GuardedFrame = { url: string; parent: GuardedFrame | null };

/**
 * The agent page a request is judged by: the nearest frame, from the
 * request's own outwards, showing a render or HTML artifact from the daemon,
 * a remote host's page (isRemotePage), or a cloud session's render page.
 * undefined for a request of the app's own.
 */
export function nearestAgentPage(frame: GuardedFrame | null | undefined, isRemotePage: (url: string) => boolean = () => false): string | undefined {
	for (let current = frame; current; current = current.parent) {
		if (isAgentPageUrl(current.url) || isCloudRenderPageUrl(current.url) || isRemotePage(current.url)) return current.url;
	}
	return undefined;
}

/**
 * The agent page a request is judged by, for the guard in main.ts. Loading a
 * remote host's artifact into a frame is the request of the page around that
 * frame: undefined when the app frames it, and that page's own rule otherwise.
 */
export function requestingAgentPage(
	request: { url: string; resourceType: string; frame?: GuardedFrame | null },
	isRemoteRender: (url: string) => boolean,
	isRemoteArtifact: (url: string) => boolean,
): string | undefined {
	const from = request.resourceType === "subFrame" && isRemoteArtifact(request.url) ? request.frame?.parent : request.frame;
	return nearestAgentPage(from, (url) => isRemoteRender(url) || isRemoteArtifact(url));
}

/**
 * Whether a request that carries no frame comes from another page than the
 * app's. Only shared and service workers send these, and no frame is left to
 * judge them by; an ordinary worker's requests carry its page's frame.
 */
export function isOtherPagesFramelessRequest(initiatorOrigin: string | undefined, appOrigin: string): boolean {
	return initiatorOrigin !== undefined && initiatorOrigin !== appOrigin;
}

/** Left out of the app's windows (disableBlinkFeatures): the request guard judges by frame, and a shared worker has none. */
export const UNGUARDED_BLINK_FEATURES = "SharedWorker";

/**
 * Whether a request made from agent page `pageUrl` in the chat may go out. A
 * page may load public addresses and its own files on this computer; nothing
 * else here or on its network: not the daemon's API, not another session's
 * origin (a preview origin the daemon trusts, say), not another port.
 * The same rule the render check enforces, here for the reader's frames.
 * A remote host's artifact page (isRemoteArtifact) has its session's artifact
 * origin on the proxy as its own.
 *
 * ponytail: the name is resolved here and again by Chromium, so a name that
 * changes its answer in between (DNS rebinding) can get past; the check
 * window's proxy connects only to the addresses it checked, if this ever needs
 * the same guarantee.
 */
export async function agentPageRequestAllowed(
	requestUrl: string,
	pageUrl: string,
	resolve: Resolve = resolveAll,
	isRemoteArtifact: (url: string) => boolean = () => false,
): Promise<boolean> {
	let url: URL;
	let page: URL;
	try {
		url = new URL(requestUrl);
		page = new URL(pageUrl);
	} catch {
		return false;
	}
	if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:") return true;
	if (!SCHEMES.has(url.protocol)) return false;
	if (url.origin === page.origin && isRemoteArtifact(pageUrl)) return true;
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (host === "localhost" || host.endsWith(".localhost")) return isOwnPageRequest(page, url);
	const family = isIP(host);
	const addresses = family ? [{ address: host, family }] : await resolve(host);
	if (!addresses.some(({ address }) => isLocalAddress(address))) return true;
	// Only the page's own route on the daemon, named as loopback; any other local address is refused.
	return isOwnPageRequest(page, url);
}

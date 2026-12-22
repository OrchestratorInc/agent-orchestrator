import { isAgentPageUrl, isCloudRenderPageUrl, isOwnPageRequest } from "../shared/agent-page-url";
type Resolve = (host: string) => Promise<Array<{ address: string; family: number }>>;

/** A frame as the request guard walks it: its URL, and the frame around it. */
export type GuardedFrame = { url: string; parent: GuardedFrame | null };

/**
 * The agent page a request is judged by: the nearest frame, from the
 * request's own outwards, showing a render or HTML artifact from the daemon,
 * a remote host's render, or a cloud session's render page. undefined for a
 * request of the app's own.
 */
export function nearestAgentPage(frame: GuardedFrame | null | undefined, isRemoteRender: (url: string) => boolean = () => false): string | undefined {
	for (let current = frame; current; current = current.parent) {
		if (isAgentPageUrl(current.url) || isCloudRenderPageUrl(current.url) || isRemoteRender(current.url)) return current.url;
	}
	return undefined;
}

export async function agentPageRequestAllowed(requestUrl: string, pageUrl: string, _resolve?: Resolve): Promise<boolean> {
	let url: URL;
	let page: URL;
	try {
		url = new URL(requestUrl);
		page = new URL(pageUrl);
	} catch {
		return false;
	}
	if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:") return true;
	return !isCloudRenderPageUrl(page) && isAgentPageUrl(page) && isOwnPageRequest(page, url);
}

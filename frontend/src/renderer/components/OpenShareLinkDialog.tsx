
import { CloudCpError } from "../lib/cloud-cp/errors";
import { type ShareLinkTarget } from "../lib/share-links";

/**
 * What went wrong opening a link, in terms the person can act on: a link that
 * no longer works, or one for someone else, rather than the control plane's
 * generic access error. A short link the control plane refuses as a bad
 * request (a code it can't read, or a control plane from before codes) says
 * to ask for a new link instead of showing the server's text.
 */
export function shareLinkErrorMessage(
	error: unknown,
	t: (key: "shareLink.expired" | "shareLink.notForYou" | "shareLink.unavailable") => string,
	target?: ShareLinkTarget,
): string {
	if (error instanceof CloudCpError && error.status === 404) return t("shareLink.expired");
	if (error instanceof CloudCpError && error.status === 403) return t("shareLink.notForYou");
	if (error instanceof CloudCpError && error.status === 400 && target && "code" in target) return t("shareLink.unavailable");
	return error instanceof Error ? error.message : String(error);
}

/** Asks the shell to open a shared session's link: with one, opens it; without, asks for it. */
export function requestOpenShareLink(_link?: string): void { throw new Error("Online services are unavailable."); }

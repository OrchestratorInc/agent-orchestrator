import { CloudError, cloudErrorMessage } from "./errors";

// Share links for Cloud sessions, as the desktop reads them
// (frontend/src/renderer/lib/share-links.ts). The control plane mints a short
// code per link; the link a person shares is https://<cp>/s/<code>, a page
// that opens the app through ao-app://share/<code>. A control plane without
// codes shares https://<cp>/app/share#<orgId>/<token>, which opens
// ao-app://share/<orgId>/<token>. Pasting any of these, an older
// https://<host>/share/<orgId>/<token> link, or the phone's own
// aomobile://share/… opens the same share.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A share code is exactly 22 letters or digits; nothing else is one.
const CODE = /^[A-Za-z0-9]{22}$/;
// What a chat app can leave after a pasted link: punctuation, quotes, a
// trailing slash, invisible characters. A code never contains any of them.
const AFTER_CODE = /[^A-Za-z0-9]+$/;
const APP_SCHEMES = new Set(["ao-app:", "aomobile:"]);

/** The share a link names: its short code, or the organization and token of a link from before codes. */
export type ShareLinkTarget = { code: string } | { orgId: string; token: string };

export const SHARE_LINK_COPY = {
	title: "Open a shared session",
	description: "Paste a link someone shared with you.",
	label: "Share link",
	placeholder: "ao-app://share/…",
	open: "Open",
	opening: "Opening the shared session",
	cantOpen: "Can't open this link",
	invalid: "That isn't a share link.",
	signInFirst: "Sign in to Orchestrator.inc to open shared sessions.",
	expired: "This link has expired or was revoked. Ask for a new one.",
	notForYou: "This link is for other people. Ask its sender to share it with your account.",
	unavailable: "This link can't be opened right now. Ask for a new link.",
} as const;

export function isShareCode(value: unknown): value is string {
	return typeof value === "string" && CODE.test(value);
}

/** The share a pasted or opened link names, or undefined when it names none. */
export function parseShareLink(text: string): ShareLinkTarget | undefined {
	const trimmed = text.trim();
	const target = parseShareUrl(trimmed);
	if (target) return target;
	// A short link with punctuation after it ("…/s/<code>).") still opens. A
	// token link is only ever read as pasted.
	const stripped = parseShareUrl(trimmed.replace(AFTER_CODE, ""));
	return stripped && "code" in stripped ? stripped : undefined;
}

function parseShareUrl(text: string): ShareLinkTarget | undefined {
	// Hermes's URL leaves a custom scheme's host and path unparsed, so the
	// app's own links are read by hand.
	const app = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)/i.exec(text);
	if (!app) return undefined;
	const protocol = app[1]!.toLowerCase();
	let segments: string[];
	if (APP_SCHEMES.has(protocol)) {
		// ao-app://share/<code> or ao-app://share/<org>/<token>: "share" is the host.
		if (app[2]!.toLowerCase() !== "share") return undefined;
		segments = app[3]!.split("/").filter(Boolean);
		if (segments.length === 1) return isShareCode(segments[0]) ? { code: segments[0] } : undefined;
	} else if (protocol === "https:" || protocol === "http:") {
		const hash = /#(.*)$/.exec(text)?.[1] ?? "";
		const parts = app[3]!.split("/").filter(Boolean);
		if (parts.length === 2 && parts[0] === "s") {
			// https://<cp>/s/<code>
			return isShareCode(parts[1]) ? { code: parts[1] } : undefined;
		}
		if (parts.length === 2 && parts[0] === "app" && parts[1] === "share") {
			// https://<cp>/app/share#<org>/<token>
			segments = hash.split("/").filter(Boolean);
		} else if (parts[0] === "share") {
			segments = parts.slice(1);
		} else {
			return undefined;
		}
	} else {
		return undefined;
	}
	if (segments.length !== 2) return undefined;
	const [orgId, token] = segments.map((segment) => {
		try {
			return decodeURIComponent(segment);
		} catch {
			return "";
		}
	}) as [string, string];
	if (!UUID.test(orgId) || !token) return undefined;
	return { orgId, token };
}

/**
 * What went wrong opening a link, in terms the person can act on: a link that
 * no longer works, or one for someone else, rather than the control plane's
 * generic access error. A short link refused as a bad request says to ask for
 * a new link instead of showing the server's text.
 */
export function shareLinkErrorMessage(error: unknown, target?: ShareLinkTarget): string {
	if (error instanceof CloudError && error.status === 404) return SHARE_LINK_COPY.expired;
	if (error instanceof CloudError && error.status === 403) return SHARE_LINK_COPY.notForYou;
	if (error instanceof CloudError && error.status === 400 && target && "code" in target) return SHARE_LINK_COPY.unavailable;
	return cloudErrorMessage(error);
}

/** The app's own link for a share, the one the paste page reads. */
export function shareAppLink(target: ShareLinkTarget): string {
	return "code" in target ? `ao-app://share/${target.code}` : `ao-app://share/${target.orgId}/${encodeURIComponent(target.token)}`;
}

/**
 * The share an opened link names, as the system hands it to the app: the
 * whole URL, or only its path ("/share/<code>") once the scheme is dropped.
 */
export function shareLinkInPath(path: string): ShareLinkTarget | undefined {
	const bare = /^\/*share\//i.test(path) ? `ao-app://${path.replace(/^\/+/, "")}` : path;
	return /^(?:ao-app|aomobile):\/\/share\//i.test(bare) ? parseShareLink(bare) : undefined;
}

/** The link a person shares from a control plane without codes: a page on it that opens the app. */
export function shareTokenLinkUrl(controlPlaneUrl: string, orgId: string, token: string): string {
	return `${controlPlaneUrl.replace(/\/+$/, "")}/app/share#${encodeURIComponent(orgId)}/${encodeURIComponent(token)}`;
}

/** The short link a person shares for a link with a code. */
export function shareCodeLinkUrl(controlPlaneUrl: string, code: string): string {
	return `${controlPlaneUrl.replace(/\/+$/, "")}/s/${encodeURIComponent(code)}`;
}

/**
 * The link to share for a link just made, as the desktop picks it: with a
 * well-formed code, the short link the control plane names on its public
 * site when it names one, else its own /s/<code> page; without one (codes
 * off), the token link; undefined when the answer carries neither.
 */
export function createdShareLinkUrl(
	controlPlaneUrl: string,
	orgId: string,
	link: { code?: string; token?: string; shortUrl?: string },
): string | undefined {
	if (isShareCode(link.code)) {
		const named = link.shortUrl ? parseShareLink(link.shortUrl) : undefined;
		if (named && "code" in named && named.code === link.code && link.shortUrl!.startsWith("https://")) return link.shortUrl;
		return shareCodeLinkUrl(controlPlaneUrl, link.code);
	}
	return link.token ? shareTokenLinkUrl(controlPlaneUrl, orgId, link.token) : undefined;
}

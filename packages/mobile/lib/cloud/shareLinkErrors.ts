import { AoError } from "../../../shared/telemetry/ao-error";

// What can go wrong changing a session's links, apart from Cloud's own refusals.

/** Thrown when a create answer carries no link to share. */
export const MISSING_URL = "share-link-missing-url";
/** Thrown instead of making a link to stand in for one that has already expired. */
export const LINK_EXPIRED = "share-link-expired";
/** Thrown instead of changing a link that was turned off elsewhere: a change must not turn link access back on. */
export const LINK_OFF = "share-link-off";
/** Thrown instead of copying a link that another device replaced: the copy must have the access the owner saw. */
export const LINK_CHANGED = "share-link-changed";

const CODES = {
	[MISSING_URL]: "SHARE_LINK_MISSING_URL",
	[LINK_EXPIRED]: "SHARE_LINK_EXPIRED",
	[LINK_OFF]: "SHARE_LINK_OFF",
	[LINK_CHANGED]: "SHARE_LINK_CHANGED",
} as const;

/** One of the errors above, with a stable code; its message is the constant, which the Share page reads. */
export function linkError(kind: keyof typeof CODES): AoError {
	return new AoError(CODES[kind], kind);
}

/** Some links could not be turned off, so they still work. After a replacement, the new link's URL is here. */
export class LinkRevokeError extends Error {
	readonly code = "LINK_REVOKE_ERROR";
	constructor(readonly failed: number, readonly reason: unknown, readonly url?: string) {
		super(reason instanceof Error ? reason.message : String(reason));
		this.name = "LinkRevokeError";
	}
}

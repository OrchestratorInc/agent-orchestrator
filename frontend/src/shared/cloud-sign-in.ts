// Cloud sign-in progress shared by main (cloud-auth.ts), the preload bridge and the renderer.

/** Why a sign-in callback failed, as a fixed code (never a message or a URL). */
export type CloudSignInFailureReason =
	| "store_unreadable"
	| "cancelled"
	| "expired"
	| "unverified"
	| "network"
	| "other";

export const CLOUD_SIGN_IN_FAILURE_REASONS: readonly CloudSignInFailureReason[] = [
	"store_unreadable",
	"cancelled",
	"expired",
	"unverified",
	"network",
	"other",
];

/** Where a return link came from: the browser opening ao-app://, or pasted into the app. */
export type CloudSignInLinkSource = "browser" | "paste";

export type CloudSignInState =
	/** linkPrompt: offer to take the return link by hand if the browser never hands it back (Linux only). */
	| { phase: "waiting"; startedAt: number; linkPrompt: boolean }
	/** Sent only when a callback completed a new sign-in, never for a replayed one. */
	| { phase: "completed" }
	| { phase: "failed"; reason: CloudSignInFailureReason; source: CloudSignInLinkSource };

/** invalid_link: not a return link; already_used: an earlier sign-in's link while a newer one is pending. */
export type CloudSignInLinkResult =
	| { ok: true }
	| { ok: false; reason: CloudSignInFailureReason | "invalid_link" | "already_used" };

export const CLOUD_SIGN_IN_LINK_RESULTS: readonly string[] = ["completed", "invalid_link", "already_used", ...CLOUD_SIGN_IN_FAILURE_REASONS];

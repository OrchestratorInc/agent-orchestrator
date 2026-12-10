// Cloud sign-in progress shared by main (cloud-auth.ts), the preload bridge and
// the renderer (CloudSignInLinkPrompt).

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

/**
 * Where a Cloud sign-in started from this app stands: waiting once the browser
 * opened, then completed or failed when its return link arrives (from the
 * browser, or pasted into the app).
 */
export type CloudSignInState =
	| { phase: "waiting"; startedAt: number }
	| { phase: "completed" }
	| { phase: "failed"; reason: CloudSignInFailureReason };

/** The answer to a pasted return link; invalid_link is text that is not one. */
export type CloudSignInLinkResult =
	| { ok: true }
	| { ok: false; reason: CloudSignInFailureReason | "invalid_link" };

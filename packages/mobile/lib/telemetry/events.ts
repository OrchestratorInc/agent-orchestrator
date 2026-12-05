// The mobile app's event vocabulary and the property allowlist for each event.
//
// Split from any React Native import so the rules are unit-testable, the same
// split the codebase already uses for onboarding.ts vs onboardingStore.ts.
//
// The allowlist is the privacy contract. The phone can see session titles, PR
// titles, project names, terminal output, and the connection password, none of
// which may ever reach PostHog. sanitize.ts iterates THIS allowlist, never the
// caller's payload, so a property nobody registered here is dropped rather than
// forwarded. Adding a field is a deliberate edit to this file, reviewable in one
// place.

import { NOTIFICATION_TYPES } from "./notificationOpened";
export const MOBILE_EVENTS = {
	// Once per UTC day, the phone's counterpart of ao.app.active (desktop) and
	// ao.cli.active (CLI). Same shape; union the three for total active users.
	active: "mobile.app.active",

	// A brand-new credential was validated by scanning a QR or manual entry. The
	// phone-side confirmation of the daemon's ao.mobile.device_connected.
	paired: "mobile.app.paired",
	// The stored config reconnected on launch (no user pairing action).
	connected: "mobile.app.connected",

	onboardingStarted: "mobile.app.onboarding_started",
	onboardingCompleted: "mobile.app.onboarding_completed",
	onboardingSkipped: "mobile.app.onboarding_skipped",

	// A push notification opened the app. The retention signal.
	notificationOpened: "mobile.app.notification_opened",

	// A core action was taken (spawn, merge, kill, ...). Drives "most-used
	// feature". Screen-view tracking was dropped by product decision: feature
	// events answer the usage question without a second per-navigation stream.
	featureUsed: "mobile.app.feature_used",

} as const;

export type MobileEventName = (typeof MOBILE_EVENTS)[keyof typeof MOBILE_EVENTS];

/**
 * Allowed property keys per event, with the closed vocabulary for enum fields.
 *
 * A key absent here is dropped. A key present with a `oneOf` is dropped unless
 * the value is in that set. A key present with `kind: "count"` keeps a finite
 * non-negative integer; `kind: "flag"` keeps a boolean; `hash` keeps only a
 * 64-character lowercase hex digest. No `kind: "string"`
 * exists on purpose: there is no free-text field in the mobile vocabulary, so a
 * title or path can never ride along.
 */
export type PropRule =
	| { readonly oneOf: readonly string[] }
	| { readonly kind: "count" }
	| { readonly flag: true }
	// A lowercase hex SHA-256 (64 characters): an ID that has already been
	// hashed on the device, never free text.
	| { readonly hash: true };

const COUNT = { kind: "count" } as const;

export const MOBILE_ALLOWLIST: Record<string, Readonly<Record<string, PropRule>>> = {
	[MOBILE_EVENTS.active]: {},
	[MOBILE_EVENTS.paired]: {
		method: { oneOf: ["qr", "manual"] },
		from_onboarding: { flag: true },
	},
	[MOBILE_EVENTS.connected]: {
		trigger: { oneOf: ["launch", "reconnect"] },
	},
	[MOBILE_EVENTS.onboardingStarted]: {},
	[MOBILE_EVENTS.onboardingCompleted]: {},
	[MOBILE_EVENTS.onboardingSkipped]: {},
	[MOBILE_EVENTS.notificationOpened]: {
		// notificationView already maps a push to a small set of destinations.
		target: { oneOf: ["session", "prs"] },
		cold_start: { flag: true },
		// Join ao.notifications.sent (channel mobile_push) on the hashed ID.
		type: { oneOf: NOTIFICATION_TYPES },
		channel: { oneOf: ["mobile_push"] },
		notification_id_hash: { hash: true },
		ms_since_sent: COUNT,
	},
	[MOBILE_EVENTS.featureUsed]: {
		feature: {
			oneOf: ["spawn", "merge", "kill", "restore", "conductor", "send", "handoff"],
		},
		outcome: { oneOf: ["succeeded", "failed"] },
		// The chat/tui interface. Set on spawn and conductor (the mode the session
		// starts in) and on handoff (the mode it switches to). Absent on the other
		// features, which are mode-agnostic. Only the two enum values ever leave the
		// device; no titles or paths ride on this.
		mode: { oneOf: ["chat", "tui"] },
	},
};

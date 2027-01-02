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

import { EXPERIMENT_IDS } from "../experiments/registry";
import { JOURNEY_SCREENS } from "./journeys";
import { LAUNCH_EVENT } from "./launchTiming";
import { NOTIFICATION_TYPES } from "./notificationOpened";
import { SURFACES } from "./surfaces";
import { ERROR_KINDS, ERROR_PRESENTATIONS, SESSION_ENTRY_POINTS, SESSION_KINDS, SESSION_OPEN_SOURCES, UI_EVENTS } from "./uiUsage";
import { perfPropertyNames } from "./uiPerformance";

export const MOBILE_EVENTS = {
	// Once per UTC day, the phone's counterpart of ao.app.active (desktop) and
	// ao.cli.active (CLI). Same shape; union the three for total active users.
	active: "mobile.app.active",

	// A brand-new credential was validated by scanning a QR or manual entry. The
	// phone-side confirmation of the daemon's ao.mobile.device_connected.
	paired: "mobile.app.paired",
	// The stored config reconnected on launch (no user pairing action).
	connected: "mobile.app.connected",
	// Each return to the app, timed until the selected machine's route is
	// verified again (resumeTiming.ts), and each chat action that had to wait
	// for that (useConversation.ts).
	resumeTimed: "mobile.resumes.timed",
	connectionWaitFinished: "mobile.connection_waits.finished",

	// Onboarding has no skip since the native rebuild (#7838): a start with no
	// completion is the drop-off. mobile.app.onboarding_skipped is retired.
	onboardingStarted: "mobile.app.onboarding_started",
	onboardingCompleted: "mobile.app.onboarding_completed",

	// A push notification opened the app. The retention signal.
	notificationOpened: "mobile.app.notification_opened",
	// The app's own ask before the OS prompt was answered: `allow` spends the
	// OS prompt, `granted` is what the person chose there. `from` is where it
	// was asked: the onboarding screen or the alert after the first task.
	pushPromptAnswered: "mobile.app.push_prompt_answered",

	// A core action was taken (spawn, merge, kill, ...). Drives "most-used
	// feature". Screen-view tracking was dropped by product decision: feature
	// events answer the usage question without a second per-navigation stream.
	featureUsed: "mobile.app.feature_used",
	// One message the person sent into a session from a chat or terminal
	// composer, and whether it went through (messagesSent.ts). Its own name, so
	// the client's per-name cap never drops a spawn or kill for it.
	messageSent: "mobile.messages.sent",

	// The phone stopped being signed in to its Orchestrator account: the person
	// signed out, or WorkOS ended the session (an expired session, which the app
	// then asks to sign in again). And how each sign-in ended.
	accountSignedOut: "mobile.app.account_signed_out",
	signInResult: "mobile.app.sign_in_result",

	// UI usage and launch timing, the counterparts of the desktop's
	// ao.surfaces.viewed, ao.ui.usage_summary, ao.ui.error_shown and
	// ao.launches.timed. Counted in uiUsage.ts and launchTiming.ts.
	surfaceViewed: UI_EVENTS.viewed,
	usageSummary: UI_EVENTS.summary,
	errorShown: UI_EVENTS.errorShown,
	// Each screen in the order it was visited, from a share of phones (journeys.ts).
	journeyStep: UI_EVENTS.journeyStep,
	launchTimed: LAUNCH_EVENT,
	// Responsiveness per usage window, the counterpart of ao.usage.ui_performance.
	uiPerformance: UI_EVENTS.performance,

	// A switch on Settings › Experimental was flipped: the master switch or one
	// experiment's own. Which experiments are running rides on every event as
	// experiment_<id> flags (telemetry.ts).
	experimentToggled: "mobile.app.experiment_toggled",

	// The Try Orchestrator V2 sheet, the counterpart of the desktop's
	// ao.orchestrators.v2_intro_action.
	orchestratorV2IntroAction: "mobile.app.orchestrator_v2_intro_action",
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

// One key per surface and per session-open source, so a summary is plain
// numeric properties that PostHog can sum without unpacking a list.
const SUMMARY_RULES: Record<string, PropRule> = {
	measurement_schema_version: COUNT,
	window_seconds: COUNT,
	active_seconds: COUNT,
	flush_reason: { oneOf: ["background", "startup"] },
	foreground_count: COUNT,
	error_shown_count: COUNT,
	session_open_count: COUNT,
	...Object.fromEntries(SESSION_OPEN_SOURCES.map((source) => [`session_open_from_${source}_count`, COUNT])),
	...Object.fromEntries(SESSION_KINDS.flatMap((kind) => [
		[`${kind}_open_count`, COUNT],
		...SESSION_ENTRY_POINTS.map((entry) => [`${kind}_open_from_${entry}_count`, COUNT]),
	])),
	...Object.fromEntries(SURFACES.flatMap((surface) => [[`surface_${surface}_seconds`, COUNT], [`surface_${surface}_opens`, COUNT]])),
};

export const MOBILE_ALLOWLIST: Record<string, Readonly<Record<string, PropRule>>> = {
	[MOBILE_EVENTS.active]: {},
	[MOBILE_EVENTS.paired]: {
		method: { oneOf: ["qr", "manual"] },
		from_onboarding: { flag: true },
	},
	[MOBILE_EVENTS.connected]: {
		trigger: { oneOf: ["launch", "reconnect"] },
	},
	[MOBILE_EVENTS.resumeTimed]: {
		outcome: { oneOf: ["connected", "unreachable", "backgrounded"] },
		route: { oneOf: ["previous", "raced"] },
		endpoint_kind: { oneOf: ["lan", "tailscale", "tunnel", "relay"] },
		duration_ms: COUNT,
		away_seconds: COUNT,
		had_previous_route: { flag: true },
	},
	[MOBILE_EVENTS.connectionWaitFinished]: {
		action: { oneOf: ["send", "steer", "other"] },
		outcome: { oneOf: ["connected", "unreachable", "backgrounded", "failed"] },
		waited_ms: COUNT,
	},
	// Which composer and whether it went through: never the message itself.
	[MOBILE_EVENTS.messageSent]: {
		mode: { oneOf: ["chat", "tui"] },
		outcome: { oneOf: ["succeeded", "failed"] },
	},
	[MOBILE_EVENTS.onboardingStarted]: {},
	[MOBILE_EVENTS.onboardingCompleted]: {},
	[MOBILE_EVENTS.pushPromptAnswered]: {
		choice: { oneOf: ["allow", "not_now"] },
		granted: { flag: true },
		from: { oneOf: ["onboarding", "first_task"] },
	},
	[MOBILE_EVENTS.notificationOpened]: {
		// notificationView maps a push to a small set of destinations; `cloud` is
		// an Orchestrator Cloud notification, opened on its Cloud page.
		target: { oneOf: ["session", "review", "prs", "cloud"] },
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
	[MOBILE_EVENTS.accountSignedOut]: {
		reason: { oneOf: ["user", "expired"] },
	},
	[MOBILE_EVENTS.signInResult]: {
		result: { oneOf: ["succeeded", "cancelled", "failed", "timed_out"] },
	},
	[MOBILE_EVENTS.surfaceViewed]: {
		surface: { oneOf: SURFACES },
	},
	[MOBILE_EVENTS.usageSummary]: SUMMARY_RULES,
	[MOBILE_EVENTS.errorShown]: {
		presentation: { oneOf: ERROR_PRESENTATIONS },
		error_kind: { oneOf: ERROR_KINDS },
		surface: { oneOf: SURFACES },
	},
	[MOBILE_EVENTS.journeyStep]: {
		screen: { oneOf: JOURNEY_SCREENS },
		previous_screen: { oneOf: JOURNEY_SCREENS },
		step_number: COUNT,
	},
	[MOBILE_EVENTS.uiPerformance]: {
		...Object.fromEntries(perfPropertyNames().map((name) => [name, COUNT])),
		window_seconds: COUNT,
		active_seconds: COUNT,
		flush_reason: { oneOf: ["background", "startup"] },
	},
	[MOBILE_EVENTS.experimentToggled]: {
		toggle: { oneOf: ["master", "experiment"] },
		// Only an id the registry lists; never anything the person typed.
		experiment: { oneOf: EXPERIMENT_IDS },
		enabled: { flag: true },
	},
	[MOBILE_EVENTS.orchestratorV2IntroAction]: {
		action: { oneOf: ["shown", "turn_on", "not_now", "dismissed"] },
		opened_from: { oneOf: ["offer", "settings"] },
	},
	[MOBILE_EVENTS.launchTimed]: {
		launch_kind: { oneOf: ["first", "cold", "update"] },
		outcome: { oneOf: ["usable", "timeout", "no_machine", "backgrounded"] },
		clock_origin: { oneOf: ["process", "runtime"] },
		landing_surface: { oneOf: SURFACES },
		to_js_start_ms: COUNT,
		to_visible_ms: COUNT,
		to_usable_ms: COUNT,
	},
};

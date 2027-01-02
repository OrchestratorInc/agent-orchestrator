import { CLOUD_SIGN_IN_FAILURE_REASONS as SHARED_CLOUD_SIGN_IN_FAILURE_REASONS, CLOUD_SIGN_IN_LINK_RESULTS as SHARED_CLOUD_SIGN_IN_LINK_RESULTS } from "../../shared/cloud-sign-in";
import type posthogModule from "posthog-js/dist/module.full.no-external";
import { bindSessionReplay, stopSessionReplay, sanitizeReplaySnapshot } from "./session-replay";
import { setAnalyticsOptedOut } from "./analytics-opt-out";
import { aoBridge } from "./bridge";
import {
	ARTIFACT_LINK_ACCESSES,
	ARTIFACT_LINK_COPY_SURFACES,
	ARTIFACT_PUBLISH_BLOCKS,
	ARTIFACT_PUBLISH_FAILURES,
	ARTIFACT_RECENT_OPEN_FAILURES,
	ARTIFACT_RECENT_OWNERS,
	ARTIFACT_RECENT_REMOVE_ACTIONS,
	ARTIFACT_RECENT_SOURCES,
	ARTIFACT_SESSION_SCOPES,
	ARTIFACT_SIGN_IN_PROMPT_REASONS,
	ARTIFACT_VIDEO_SIZES,
} from "./artifact-telemetry";
import { sanitizeSensitiveString } from "../../shared/telemetry-text";
import { ONBOARDING_EVENTS, onboardingRateLimitKey, sanitizeOnboardingProperties } from "./onboarding-telemetry-schema";
import { ORCHESTRATOR_SPAWN_SOURCES } from "./orchestrator-spawn-sources";
import { IMPORTABLE_AGENTS } from "./session-import-agents";
import { TOPBAR_ACTIONS, TOPBAR_VIEWS } from "./topbar-actions";
import { isUiControl, isUiUsageEvent, sanitizeUiUsageProperties } from "./ui-usage-registry";
import { isUiSurface } from "./ui-surfaces";
import { isCloudSuggestionEvent, sanitizeCloudSuggestionProperties } from "./cloud-suggestions/telemetry";
import { isNudgeEvent, sanitizeNudgeProperties } from "./nudges/telemetry-schema";
import { isWebDistinctId } from "../../shared/cloud-account";
import { DEFAULT_POSTHOG_HOST, DEFAULT_POSTHOG_PROJECT_KEY } from "../../shared/posthog-config";
import { EDITOR_IDS } from "../../shared/editor-handoff";
import { cloudPlan as cloudPlanValue, isPaidCloudPlan, type CloudPlan } from "../../shared/cloud-plan";
import type { TelemetryInstallContext } from "../../shared/telemetry";
import { captureExceptionToSentry, initSentry } from "./sentry";
import { reserveException } from "./reported-errors";
import { installRendererErrorHandlers } from "../../shared/renderer-error-handlers";
import { launchProperties, takeLaunchStart } from "./launch-telemetry";
import { PERFORMANCE_EVENTS, sanitizePerformanceProperties } from "./performance-telemetry-properties";
import { archiveOnMergeSnapshot } from "./archive-on-merge-snapshot";
import { orchestratorModeSnapshot } from "./orchestrator-mode-snapshot";
import { DAEMON_EXIT_REASONS } from "../../shared/daemon-exit-reason";
import { EXIT_FEEDBACK_EVENTS, sanitizeExitFeedbackProperties } from "../../shared/exit-feedback";

export { sanitizeExitFeedbackProperties };

const POSTHOG_KEY = import.meta.env.VITE_AO_POSTHOG_KEY?.trim() || DEFAULT_POSTHOG_PROJECT_KEY;
const POSTHOG_HOST = import.meta.env.VITE_AO_POSTHOG_HOST?.trim() || DEFAULT_POSTHOG_HOST;
const RELEASE_TAG = "2026-01-30";
// 3 marks the renamed events; 2 used the ao.v2.* names. Matches the daemon.
const TELEMETRY_SCHEMA_VERSION = 3;
const ACTIVE_STORAGE_KEY = "ao.telemetry.activeSlotsByDate";
const ROUTE_VIEW_STORAGE_KEY = "ao.telemetry.routeViewsByDate";
const UPDATE_FAILURE_STORAGE_KEY = "ao.telemetry.updateFailures.v1";
// Mirrors openOrchestratorOnProjectClickStorageKey in stores/ui-store.ts
// without introducing a telemetry -> ui-store -> ui-usage-telemetry cycle.
const PROJECT_CLICK_OPENS_ORCHESTRATOR_STORAGE_KEY = "ao.openOrchestratorOnProjectClick";
const PROJECT_CLICK_CHANGE_SOURCES = ["notice_modal", "settings", "cmdk"] as const;
const ARCHIVE_ON_MERGE_CHANGE_SOURCES = ["notice_modal", "settings"] as const;
export type ArchiveOnMergeChangeSource = (typeof ARCHIVE_ON_MERGE_CHANGE_SOURCES)[number];
const ORCHESTRATOR_MODES = ["v1", "v2"] as const;
const ORCHESTRATOR_MODE_CHANGE_SOURCES = ["settings", "intro_offer", "intro_not_now"] as const;
export type OrchestratorModeChangeSource = (typeof ORCHESTRATOR_MODE_CHANGE_SOURCES)[number];
const ORCHESTRATOR_V2_INTRO_ACTIONS = ["shown", "turn_on", "not_now", "dismissed"] as const;
const ORCHESTRATOR_V2_INTRO_OPENERS = ["offer", "settings"] as const;
// session_management_summary keeps its shipped exported name; every other
// event is exported under the name it is captured with.
const POSTHOG_EVENT_NAME_ALIASES: Record<string, string> = {
	"ao.renderer.session_management_summary": "ao.v2.renderer.session_management_summary",
};
// Names a renderer event was exported under before the
// {product}.{object}.{past_tense_verb} rename. Only the kill switch reads these,
// so a deny entry written against an old name still silences the renamed stream.
export const LEGACY_EVENT_NAMES: Record<string, string[]> = {
	"ao.app.active": ["ao.v2.app.active"],
	"ao.app.loaded": ["ao.renderer.loaded", "ao.v2.renderer.loaded"],
	"ao.routes.viewed": ["ao.renderer.route_viewed", "ao.v2.renderer.route_viewed"],
	"ao.requests.failed": ["ao.renderer.api_error", "ao.v2.renderer.api_error"],
	"ao.daemon.failed": ["ao.renderer.daemon_failure", "ao.v2.renderer.daemon_failure"],
	"ao.sessions.killed": ["ao.renderer.session_kill_succeeded"],
	"ao.sessions.kill_failed": ["ao.renderer.session_kill_failed"],
	"ao.orchestrators.spawned": ["ao.renderer.orchestrator_spawn_succeeded"],
	"ao.orchestrators.spawn_failed": ["ao.renderer.orchestrator_spawn_failed"],
	"ao.projects.added": ["ao.renderer.project_add_succeeded"],
	"ao.projects.add_failed": ["ao.renderer.project_add_failed"],
	"ao.projects.clone_failed": ["ao.renderer.project_clone_failed"],
	"ao.projects.removed": ["ao.renderer.project_removed"],
	"ao.tasks.created": ["ao.renderer.task_create_succeeded"],
	"ao.tasks.create_failed": ["ao.renderer.task_create_failed"],
	"ao.settings.saved": ["ao.renderer.settings_save_succeeded"],
	"ao.notifications.read": ["ao.renderer.notification_mark_read_succeeded"],
	"ao.notifications.opened": ["ao.renderer.notification_opened"],
	"ao.editor.opened": ["ao.renderer.open_in_editor_succeeded"],
	"ao.automations.create_opened": ["ao.renderer.automation_create_opened"],
	"ao.terminals.attach_failed": ["ao.renderer.terminal_attach_failed"],
	"ao.support.opened": ["ao.renderer.support_opened"],
	"ao.updates.failed": ["ao.renderer.update_failed"],
	"ao.usage.update_failures_daily": ["ao.renderer.update_failures_daily"],
	"ao.updates.downloaded": ["ao.renderer.update_downloaded"],
	"ao.mobile.connect_opened": ["ao.renderer.mobile_connect_opened"],
	"ao.mobile.bridge_toggled": ["ao.renderer.mobile_bridge_toggled"],
	"ao.artifacts.session_started": ["ao.renderer.artifact_create_succeeded"],
	"ao.artifacts.session_start_failed": ["ao.renderer.artifact_create_failed"],
};
// Removed from PostHog by the rename; written to the renderer log instead.
const LOG_ONLY_EVENTS = new Set(["ao.renderer.agents_available", "ao.renderer.cloud_offering_resolved"]);

let initPromise: Promise<boolean> | null = null;
let errorHandlersBound = false;
let telemetryContext: TelemetryProperties = {};
let installTimestampMs: number | undefined;
let installId = "";
let fallbackActiveDate = "";
let fallbackRouteViewDate = "";
let fallbackRouteViewSurfaces = new Set<string>();

// Bounds how many captures of a single event or exception name leave the
// renderer. Mirrors the daemon-side RateLimitedSink: a re-render loop or
// repeatedly-thrown exception must not create an unbounded error stream.
// A per-minute cap alone doesn't bound the daily total. A loop paced just
// under it would sit under the ceiling forever, so this pairs a small burst
// allowance with a hard daily ceiling per name.
const EVENTS_PER_NAME_PER_MINUTE = 5;
const EVENTS_PER_NAME_PER_DAY = 200;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;
const minuteWindows = new Map<string, { start: number; count: number }>();
const dayWindows = new Map<string, { start: number; count: number }>();

function reserveWindow(
	windows: Map<string, { start: number; count: number }>,
	name: string,
	now: number,
	size: number,
	limit: number,
): boolean {
	const window = windows.get(name);
	if (!window || now - window.start >= size) {
		windows.set(name, { start: now, count: 1 });
		return true;
	}
	if (window.count >= limit) return false;
	window.count += 1;
	return true;
}

export function reserveCapture(name: string, now = Date.now()): boolean {
	if (!reserveWindow(minuteWindows, name, now, MINUTE_MS, EVENTS_PER_NAME_PER_MINUTE)) return false;
	return reserveWindow(dayWindows, name, now, DAY_MS, EVENTS_PER_NAME_PER_DAY);
}

// The caller already sends these at most once per slot per day (a surface, a
// feature), so several can land in the same minute at launch. Only the daily
// ceiling applies to them.
const DAILY_SLOT_EVENTS = new Set(["ao.surfaces.viewed", "ao.features.first_used", "ao.ui.rage_clicked"]);

// One per OS notification, joined to its opens by a hashed ID: a dropped send
// overstates the open rate, so no minute cap, and a daily backstop matching
// the daemon's for the same event (its usage ceiling).
const NOTIFICATION_SEND_EVENT = "ao.notifications.sent";
const NOTIFICATION_SENDS_PER_DAY = 100_000;

type PendingUpdateDay = { day: string; failure_count: number };

type UpdateFailureState = {
	streaks?: Record<string, number>;
	day?: string;
	dayCount?: number;
	pendingDays?: PendingUpdateDay[];
	pendingDay?: string;
	pendingCount?: number;
};

const PENDING_UPDATE_DAY_CAP = 14;

function utcDay(now: number): string {
	return new Date(now).toISOString().slice(0, 10);
}

function readUpdateFailureState(storage: DailyActiveStorage): UpdateFailureState {
	try {
		const parsed = JSON.parse(storage.getItem(UPDATE_FAILURE_STORAGE_KEY) ?? "{}") as Record<string, unknown>;
		if (parsed && typeof parsed.streaks === "object" && parsed.streaks !== null) return parsed as UpdateFailureState;
		const streaks: Record<string, number> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value === "number" && Number.isFinite(value)) streaks[key] = value;
		}
		return { streaks };
	} catch {
		return { streaks: {} };
	}
}

// One streak event until a successful download of that target clears it, plus
// one daily count after the UTC day that accumulated the retries has ended.
export function claimUpdateFailure(
	storage: DailyActiveStorage,
	properties: TelemetryProperties,
	now = Date.now(),
): { emit: boolean; extra: TelemetryProperties; streak?: boolean; daily?: TelemetryProperties; dailies?: TelemetryProperties[]; ackDaily: (day: string) => void; rollback: () => void } {
	const none = { emit: false, extra: {}, streak: false, ackDaily: () => undefined, rollback: () => undefined };
	const snapshot = storage.getItem(UPDATE_FAILURE_STORAGE_KEY);
	let restore = snapshot;
	const rollback = () => {
		if (restore === null) storage.removeItem?.(UPDATE_FAILURE_STORAGE_KEY);
		else storage.setItem(UPDATE_FAILURE_STORAGE_KEY, restore);
	};
	const ackDaily = (day: string) => {
		const state = restore === null ? {} : JSON.parse(restore) as UpdateFailureState;
		state.pendingDays = (state.pendingDays ?? []).filter((pending) => pending.day !== day);
		if (state.pendingDay === day) {
			delete state.pendingDay;
			delete state.pendingCount;
		}
		if (state.day === day) state.dayCount = 0;
		restore = JSON.stringify(state);
	};
	try {
		const state = readUpdateFailureState(storage);
		state.streaks ??= {};
		const day = utcDay(now);
		state.pendingDays ??= [];
		if (state.pendingDay && (state.pendingCount ?? 0) > 0) {
			state.pendingDays.push({ day: state.pendingDay, failure_count: state.pendingCount ?? 0 });
			delete state.pendingDay;
			delete state.pendingCount;
		}
		if (state.day && state.day !== day) {
			if ((state.dayCount ?? 0) > 0) {
				state.pendingDays.push({ day: state.day, failure_count: state.dayCount ?? 0 });
			}
			if (state.pendingDays.length > PENDING_UPDATE_DAY_CAP) {
				state.pendingDays = state.pendingDays.slice(-PENDING_UPDATE_DAY_CAP);
			}
			state.day = day;
			state.dayCount = 0;
		}
		if (!state.day) state.day = day;
		const key = updateFailureKey(properties);
		const streakOpen = state.streaks[key] !== undefined;
		state.dayCount = (state.dayCount ?? 0) + 1;
		if (!streakOpen) state.streaks[key] = now;
		const dailies = state.pendingDays.map((pending) => ({
			report: "daily" as const,
			day: pending.day,
			failure_count: pending.failure_count,
		}));
		const daily = dailies[0];
		if (dailies.length > 0) state.pendingDays = [];
		storage.setItem(UPDATE_FAILURE_STORAGE_KEY, JSON.stringify(state));
		if (streakOpen && dailies.length === 0) return none;
		return { emit: true, extra: {}, streak: !streakOpen, daily, dailies, ackDaily, rollback };
	} catch {
		return { emit: true, extra: {}, streak: true, ackDaily: () => undefined, rollback: () => undefined };
	}
}

function updateFailureKey(properties: TelemetryProperties): string {
	return [properties.phase, properties.error_category, properties.to_version ?? ""].join("|");
}



export function clearUpdateFailures(storage: DailyActiveStorage, version: unknown): void {
	try {
		const state = readUpdateFailureState(storage);
		const suffix = `|${version ?? ""}`;
		for (const key of Object.keys(state.streaks ?? {})) {
			if (key.endsWith(suffix)) delete state.streaks?.[key];
		}
		storage.setItem(UPDATE_FAILURE_STORAGE_KEY, JSON.stringify(state));
	} catch {
		// A storage failure cannot affect the updater.
	}
}

export function clearCheckUpdateFailures(storage: DailyActiveStorage): void {
	try {
		const state = readUpdateFailureState(storage);
		for (const key of Object.keys(state.streaks ?? {})) {
			if (key.startsWith("check|")) delete state.streaks?.[key];
		}
		storage.setItem(UPDATE_FAILURE_STORAGE_KEY, JSON.stringify(state));
	} catch {
		// A storage failure cannot affect the updater.
	}
}

type TelemetryProperties = Record<string, unknown>;
type DailyActiveStorage = Pick<Storage, "getItem" | "setItem"> & { removeItem?: Storage["removeItem"] };
type DailyActiveEventTarget = {
	addEventListener: (type: string, listener: EventListener, options?: AddEventListenerOptions) => void;
	removeEventListener: (type: string, listener: EventListener, options?: EventListenerOptions) => void;
};

export type DailyActiveHeartbeatOptions = {
	storage?: DailyActiveStorage;
	now?: () => Date;
	capture: (signal: AbortSignal) => boolean | void | Promise<boolean | void>;
	window: DailyActiveEventTarget;
	document: DailyActiveEventTarget & Pick<Document, "visibilityState">;
};

/**
 * Release channel, read from the user's own Updates setting.
 *
 * Previously this had to be inferred by looking for "-nightly." inside the
 * version string, which broke for anyone pinned to a feature build and told you
 * nothing about someone who had switched channels but not yet updated. The
 * setting is the truth; the version is a consequence of it.
 */
export type ReleaseChannel = "stable" | "nightly" | "rc" | "feature" | "unknown";

export function releaseChannelFrom(settings: { channel?: unknown; feature?: unknown } | null | undefined): ReleaseChannel {
	if (!settings) return "unknown";
	if (settings.feature != null) return "feature";
	if (settings.channel === "nightly") return "nightly";
	if (settings.channel === "rc") return "rc";
	if (settings.channel === "latest") return "stable";
	return "unknown";
}

/**
 * Channel of the build actually running, read from the version string.
 *
 * Distinct from release_channel, which is what the user opted into. A nightly
 * build carries "-nightly." in its version (CI stamps 0.11.3-nightly.5); a plain
 * semver is stable. This is "what am I running", release_channel is "what did I
 * choose". The two disagree exactly when someone switched channels but has not
 * updated yet, and that gap is the adoption-lag signal.
 */
export type VersionChannel = "stable" | "nightly" | "rc" | "unknown";

export function versionChannelFrom(appVersion: string): VersionChannel {
	const v = appVersion.trim();
	if (!v || v === "unknown") return "unknown";
	return /-rc\./i.test(v) ? "rc" : /-nightly\./i.test(v) ? "nightly" : "stable";
}

export function buildTelemetryContext(
	appVersion: string,
	platform: string,
	channel: ReleaseChannel = "unknown",
	install?: TelemetryInstallContext,
	experimentCohort?: number,
): TelemetryProperties {
	const version = appVersion.trim() || "unknown";
	return {
		// The install's fixed 0-99 bucket, shared with the daemon, so an
		// onboarding test can split installs by range without feature flags.
		...(experimentCohort === undefined ? {} : { experiment_cohort: experimentCohort }),
		// Same names and values as the daemon stamps (backend/internal/adapters/
		// telemetry/environment.go), so desktop and CLI events segment alike.
		...(install
			? {
					arch: install.arch,
					// posthog-js reads the OS version from Chromium's user agent,
					// which freezes macOS at 10.15.7; the real one replaces it.
					...(install.osVersion ? { $os_version: install.osVersion } : {}),
					install_source: install.installSource,
					...(install.installedAt ? { installed_at: install.installedAt } : {}),
					is_ci: install.isCi,
					is_container: install.isContainer,
					...(install.machineIdHash ? { machine_id_hash: install.machineIdHash } : {}),
				}
			: {}),
		// Classifies this install as the desktop app across every event, so a
		// shared event like ao.app.active splits cleanly by `client` alongside
		// the mobile app (client="mobile") and the CLI (client="cli"), rather
		// than by inferring from the platform value set.
		client: "desktop",
		app_version: version,
		ao_version: version,
		platform,
		// What they opted into.
		release_channel: channel,
		// What they are actually running.
		version_channel: versionChannelFrom(version),
		build_mode: import.meta.env.DEV ? "dev" : "packaged",
		...(import.meta.env.VITE_AO_OFFICIAL_BUILD === "true" ? { official_build: true } : {}),
		telemetry_schema_version: TELEMETRY_SCHEMA_VERSION,
	};
}

/** Refreshes the channel in context after the user changes it, without a restart. */
export function setReleaseChannelContext(channel: ReleaseChannel): void {
	telemetryContext = { ...telemetryContext, release_channel: channel };
}

/**
 * Best-effort read of the Updates setting for the initial context.
 *
 * Never throws and never blocks startup: if the bridge is unavailable the
 * channel reports "unknown" rather than delaying the first heartbeat.
 */
async function readUpdateSettingsForTelemetry(): Promise<{ channel?: unknown; feature?: unknown } | null> {
	try {
		return (await aoBridge.updateSettings.get()) as { channel?: unknown; feature?: unknown };
	} catch {
		return null;
	}
}

export function withTelemetryContext(properties: TelemetryProperties): TelemetryProperties {
	// Anonymous until an AO Cloud sign-in identifies this install. Once signed in
	// the flag is left to the SDK, which processes the identified person.
	const currentAge = installTimestampMs === undefined ? undefined : Math.floor((Date.now() - installTimestampMs) / 86_400_000);
	return { ...telemetryContext, ...cloudContext, ...properties, ...(currentAge === undefined || currentAge < 0 ? {} : { days_since_install: currentAge }), is_signed_in: cloudUser !== null, ...(cloudUser ? {} : { $process_person_profile: false }), install_id: installId };
}

// Who this install is. The GitHub login and AO Cloud user ID ride every event as
// super properties; email is only ever a person property set at identify time.
let cloudUser: { id: string; email: string } | null = null;
let signInKnown = false;
let githubLogin: string | null = null;
// The ID the SDK is identified as, and the account identify() last ran for.
// A launch that boots identified (bootstrap.cloudUserId) has the first but not
// the second, so the person properties are still set once that launch.
let identifiedId: string | null = null;
let identifyCalledFor: string | null = null;
let posthogReady = false;
let analyticsOptedOut = false;
/** Counts opt-outs, so work measured before one is never sent after a later opt-in. */
let optOutGeneration = 0;

/** Whether Share usage analytics is off, so local counters are neither kept nor written. */
export function isAnalyticsOptedOut(): boolean {
	return analyticsOptedOut;
}

function registerBaseProperties(): void {
	posthog.register({
		...telemetryContext,
		surface: "renderer",
		...(githubLogin ? { github_actor: githubLogin } : {}),
		...(cloudUser ? { ao_cloud_user_id: cloudUser.id } : {}),
	});
}

/**
 * Identifies the signed-in AO Cloud user with the AO Cloud user ID. Email is a
 * person property only. An unlinked install starts with its ins_ ID and can be
 * merged into the Cloud person; a linked install starts with a fresh anon_ ID.
 * The signed-in daemon sends events under the Cloud user ID directly.
 */
export async function identifyCloudUser(user: { id: string; email: string }): Promise<void> {
	cloudUser = user;
	signInKnown = true;
	if (analyticsOptedOut || identifyCalledFor === user.id || !(await initTelemetry())) return;
	// A sign-out, a different account or an opt-out may have landed while init
	// was pending; this continuation must not identify who is no longer current.
	if (analyticsOptedOut || cloudUser?.id !== user.id) return;
	// Switching accounts without a sign-out: never layer B onto A's person.
	if (identifiedId !== null && identifiedId !== user.id) posthog.reset();
	registerBaseProperties();
	const personProperties = {
		email: user.email,
		ao_cloud_user_id: user.id,
		...(githubLogin ? { github_login: githubLogin } : {}),
		...cloudPlanPersonProperties(),
	};
	const firstAppVersion = telemetryContext.first_app_version;
	// Set once and never overwritten, so the person keeps the release the
	// install started on even after it updates.
	if (typeof firstAppVersion === "string") posthog.identify(user.id, personProperties, { first_app_version: firstAppVersion });
	else posthog.identify(user.id, personProperties);
	identifiedId = user.id;
	identifyCalledFor = user.id;
	linkPendingWebVisitor(user.id);
}

// A website visit to link to the account a sign-in just completed. The
// orchestrator.inc return page adds the visitor's website PostHog id only for
// visitors who accepted analytics there, and main hands it over once, with that
// sign-in's notification. Held in memory only, and spent by the first identify
// of that account, or at once when the account is already identified.
let pendingWebVisitor: { userId: string; webDistinctId: string } | null = null;
// alias() queues $create_alias; PostHog can still refuse the merge (the
// website id already belongs to an identified person), so this records that
// the link was asked for, not that it happened.
const WEB_VISITOR_LINK_REQUESTED_EVENT = "ao.renderer.cloud_web_visitor_link_requested";

/**
 * Notes a cloud session notification: the signed-in WorkOS user (null when
 * signed out or local) and the website visitor id a new sign-in carried. Another
 * account or a sign-out drops a visit not yet linked; a token refresh of the
 * same account keeps it.
 */
export function noteCloudSignInWebVisitor(userId: string | null, webDistinctId?: unknown): void {
	if (pendingWebVisitor && pendingWebVisitor.userId !== userId) pendingWebVisitor = null;
	if (!userId || webDistinctId === undefined) return;
	pendingWebVisitor = null;
	if (analyticsOptedOut || !isWebDistinctId(webDistinctId) || webDistinctId === userId) return;
	pendingWebVisitor = { userId, webDistinctId };
	if (identifiedId === userId) linkPendingWebVisitor(userId);
}

function linkPendingWebVisitor(userId: string): void {
	const pending = pendingWebVisitor;
	if (!pending || pending.userId !== userId) return;
	pendingWebVisitor = null;
	if (analyticsOptedOut || !posthogReady) return;
	if (isDeniedEvent("$create_alias") || isDeniedEvent(WEB_VISITOR_LINK_REQUESTED_EVENT)) return;
	// alias(alias, original) sends $create_alias, which merges the website
	// visitor's distinct id into the person already identified as this user.
	const aliased = posthog.alias(pending.webDistinctId, userId);
	if (typeof aliased !== "object" || aliased === null) return;
	void captureRendererEvent(WEB_VISITOR_LINK_REQUESTED_EVENT, { website_distinct_id: pending.webDistinctId });
}

/**
 * Sign-out: stop attributing renderer events to the user.
 * ponytail: reset() mints a random anonymous ID that lasts until the next
 * launch, when the bootstrap restores the ins_ install ID.
 */
export function clearCloudUser(): void {
	cloudUser = null;
	signInKnown = true;
	pendingWebVisitor = null;
	identifyCalledFor = null;
	// The departing person keeps its last plan; only events and Sentry move to none.
	setCloudPlan("none", false, false);
	if (!posthogReady || identifiedId === null) return;
	identifiedId = null;
	posthog.reset();
	registerBaseProperties();
}

/**
 * Applies the in-app analytics opt-out. Opting out stops capture and calls
 * posthog.reset() so no identity survives in the SDK. Opting back in resumes
 * capture, initializing the client first if this launch started opted out.
 * ponytail: after an in-session opt-in the SDK uses a fresh anonymous ID until
 * the next launch chooses an install ID or a fresh anonymous ID from the
 * durable binding state.
 */
type PostHogFlagControls = Pick<PostHogClient, "set_config" | "opt_out_capturing" | "opt_in_capturing" | "reset" | "reloadFeatureFlags" | "stopSessionRecording">;

/**
 * Stops capture and flag requests for an in-session opt-out. reset() reloads
 * feature flags, and opt_out_capturing does not stop /flags, so flags are
 * disabled through configuration first.
 */
export function stopPostHogForOptOut(client: PostHogFlagControls): void {
	stopSessionReplay(client);
	client.set_config({ advanced_disable_flags: true });
	client.opt_out_capturing();
	client.reset();
}

/** Resumes capture and feature flags after an in-session opt-in. */
export function resumePostHogAfterOptIn(client: PostHogFlagControls): void {
	client.set_config({ advanced_disable_flags: false });
	client.opt_in_capturing({ captureEventName: false });
	client.reloadFeatureFlags();
}

export async function applyAnalyticsOptOut(optedOut: boolean): Promise<void> {
	analyticsOptedOut = optedOut;
	setAnalyticsOptedOut(optedOut);
	if (optedOut) {
		optOutGeneration += 1;
		// A website visit not linked yet is dropped, not kept for a later opt-in.
		pendingWebVisitor = null;
		// Updater failures counted before the opt-out must not be exported
		// after a later opt-in, so the streak and pending daily counts go too.
		try {
			telemetryStorage()?.removeItem?.(UPDATE_FAILURE_STORAGE_KEY);
		} catch {
			// Storage is best-effort; capture is already gated on the flag.
		}
		if (posthogReady) stopPostHogForOptOut(posthog);
		identifiedId = null;
		identifyCalledFor = null;
		return;
	}
	if (posthogReady) {
		resumePostHogAfterOptIn(posthog);
		registerBaseProperties();
	} else {
		initPromise = null;
		await initTelemetry();
	}
	if (cloudUser) await identifyCloudUser(cloudUser);
}

// A fresh install often has no GitHub token yet, so the daemon-resolved login is
// polled on a short bounded schedule rather than read once.
const GITHUB_LOGIN_RETRY_MS = [2_000, 30_000, 120_000, 600_000];

async function syncGithubLogin(): Promise<void> {
	for (const delay of GITHUB_LOGIN_RETRY_MS) {
		await new Promise((resolve) => setTimeout(resolve, delay));
		if (analyticsOptedOut) return;
		const login = await Promise.resolve()
			.then(() => aoBridge.telemetry.getGithubLogin())
			.catch(() => null);
		if (!login) continue;
		githubLogin = login;
		// A resolved login means GitHub sign-in is done, even when it happened
		// outside the app or after the onboarding step was closed.
		void import("./onboarding-telemetry").then((onboarding) => onboarding.completeOnboardingStepIfViewed("github_auth"));
		registerBaseProperties();
		if (identifiedId) posthog.setPersonProperties({ github_login: login });
		return;
	}
}

// The bootstrap usually runs before the daemon is ready, which leaves
// lifetime_sessions off every renderer event for the launch. Fill it in once
// the daemon answers, on the same bounded schedule.
async function syncLifetimeSessions(): Promise<void> {
	for (const delay of GITHUB_LOGIN_RETRY_MS.slice(0, 3)) {
		await new Promise((resolve) => setTimeout(resolve, delay));
		if (analyticsOptedOut) return;
		if (await refreshLifetimeSessions()) return;
	}
}

/** Reads the daemon's lifetime session count into the event context. */
async function refreshLifetimeSessions(): Promise<boolean> {
	const count = await Promise.resolve()
		.then(() => aoBridge.telemetry.getLifetimeSessions())
		.catch(() => null);
	if (typeof count !== "number" || analyticsOptedOut) return false;
	telemetryContext = { ...telemetryContext, lifetime_sessions: count };
	if (posthogReady) registerBaseProperties();
	return true;
}

// daemon_version: the release of the daemon this desktop is connected to. It
// differs from app_version when the desktop reuses a running daemon of
// another release, so it is read from the daemon itself and read again each
// time the desktop (re)connects.
const DAEMON_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

// Only the latest read may write: a slow answer from a daemon the desktop has
// since left must not replace the current one.
let daemonVersionGeneration = 0;
async function refreshDaemonVersion(): Promise<boolean> {
	const generation = ++daemonVersionGeneration;
	const version = await Promise.resolve()
		.then(() => aoBridge.telemetry.getDaemonVersion())
		.catch(() => null);
	if (typeof version !== "string" || !DAEMON_VERSION_PATTERN.test(version) || analyticsOptedOut) return false;
	// A read a newer one superseded did not register: keep retrying.
	if (generation !== daemonVersionGeneration) return false;
	if (telemetryContext.daemon_version !== version) {
		telemetryContext = { ...telemetryContext, daemon_version: version };
		if (posthogReady) registerBaseProperties();
	}
	return true;
}

let daemonVersionWatched = false;
/** Watches reconnects, and retries when the launch read (readOk) found no daemon. */
async function syncDaemonVersion(readOk: boolean): Promise<void> {
	if (!daemonVersionWatched) {
		daemonVersionWatched = true;
		try {
			aoBridge.daemon.onStatus((status) => {
				if (status.state === "ready") void refreshDaemonVersion();
			});
		} catch {
			// No status feed (tests, web): the launch-time read stands.
		}
	}
	if (readOk) return;
	for (const delay of GITHUB_LOGIN_RETRY_MS.slice(0, 3)) {
		await new Promise((resolve) => setTimeout(resolve, delay));
		if (analyticsOptedOut) return;
		if (await refreshDaemonVersion()) return;
	}
}

/** The launch read, bounded so a slow daemon never delays the launch events. */
async function initialDaemonVersion(): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			refreshDaemonVersion(),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), 1_000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

let liveProjectClickOpensOrchestrator: boolean | undefined;

export function setProjectClickOpensOrchestratorSnapshot(value: boolean): void {
	liveProjectClickOpensOrchestrator = value;
}

/** Reads whether clicking a project row opens its orchestrator (default on). */
function readProjectClickOpensOrchestrator(storage: DailyActiveStorage | undefined): boolean {
	if (typeof liveProjectClickOpensOrchestrator === "boolean") {
		return liveProjectClickOpensOrchestrator;
	}
	try {
		return storage?.getItem(PROJECT_CLICK_OPENS_ORCHESTRATOR_STORAGE_KEY) !== "false";
	} catch {
		return true;
	}
}

/** Live sessions per display status for the ao.app.active heartbeat. */
async function heartbeatSessionStates(): Promise<Record<string, unknown>> {
	const states = await Promise.resolve()
		.then(() => aoBridge.telemetry.getSessionStates())
		.catch(() => null);
	const live = states && typeof states === "object" ? states : {};
	return { orchestrator_mode: orchestratorModeSnapshot(), ...live };
}

// The desktop just created a session: the count it reports has moved.
const LIFETIME_SESSION_REFRESH_EVENTS = new Set(["ao.tasks.created", "ao.orchestrators.spawned"]);

// ao.app.first_opened is claimed from main only when it is about to be sent,
// so an opt-out or a kill-switch entry never spends the one-time marker. Main
// answers "unknown" until the daemon can say whether a session already exists.
async function sendFirstOpen(): Promise<void> {
	for (const delay of [0, ...GITHUB_LOGIN_RETRY_MS.slice(0, 3)]) {
		if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
		if (analyticsOptedOut || isDeniedEvent("ao.app.first_opened")) return;
		const claim = await Promise.resolve()
			.then(() => aoBridge.telemetry.claimFirstOpen())
			.catch(() => "unknown" as const);
		if (claim === "claimed") {
			posthog.capture("ao.app.first_opened", withTelemetryContext({}));
			void sendWebDownloadMatch();
			return;
		}
		if (claim !== "unknown") return;
	}
}

const WEB_DOWNLOAD_MATCHED_EVENT = "ao.app.web_download_matched";

// Right after the first open: main asks orchestrator.inc whether this network
// just downloaded this build from the website, and on a hit this sends the
// website visitor id, so the install can be joined to that visit. A rough
// match by network and build; see docs/telemetry.md.
async function sendWebDownloadMatch(): Promise<void> {
	if (analyticsOptedOut || isDeniedEvent(WEB_DOWNLOAD_MATCHED_EVENT)) return;
	const generation = optOutGeneration;
	const match = await Promise.resolve()
		.then(() => aoBridge.telemetry.claimWebDownload())
		.catch(() => null);
	// An opt-out while the request was out, even one undone since, discards it.
	if (!match || analyticsOptedOut || generation !== optOutGeneration || !posthogReady) return;
	// Ask main for the stored choice too: an opt-out saved while the request was
	// out may not have reached this renderer yet.
	const optedOut = await Promise.resolve()
		.then(() => aoBridge.telemetry.getAnalyticsOptOut())
		.catch(() => true);
	if (optedOut || analyticsOptedOut || generation !== optOutGeneration) return;
	posthog.capture(WEB_DOWNLOAD_MATCHED_EVENT, withTelemetryContext({
		website_distinct_id: match.websiteDistinctId,
		minutes_since_download: match.minutesSinceDownload,
		match_method: "network_build_6h",
	}));
}

// The signed-in cloud org, tagged on every event and exception once /me has
// resolved: the org id only as a hash, plus the offering's kind and billing
// mode from a fixed vocabulary.
let cloudContext: TelemetryProperties = {};
const CLOUD_ORG_KINDS = new Set(["b2b", "b2c", "both", "none", "unknown"]);
const CLOUD_BILLING_MODES = new Set(["self_serve", "contract", "off", "unknown"]);

function enumValue(value: unknown, allowed: ReadonlySet<string>, fallback = "unknown"): string {
	return typeof value === "string" && allowed.has(value) ? value : fallback;
}

export function setCloudTelemetryContext(context: { orgId?: string; orgKind?: string; billingMode?: string; plan?: string; paid?: boolean; trial?: boolean }): void {
	const next: TelemetryProperties = {
		cloud_org_kind: enumValue(context.orgKind, CLOUD_ORG_KINDS),
		cloud_billing_mode: enumValue(context.billingMode, CLOUD_BILLING_MODES),
	};
	cloudContext = { ...cloudContext, ...next };
	const plan = cloudPlanValue(context.plan);
	const paid = context.paid === true && isPaidCloudPlan(plan);
	setCloudPlan(plan, paid, true, paid && context.trial === true);
	void hashedTelemetryID(context.orgId).then((hash) => {
		cloudContext = hash ? { ...cloudContext, cloud_org_id_hash: hash } : omitKey(cloudContext, "cloud_org_id_hash");
	});
}

/**
 * The plan on every event (cloud_plan, cloud_paid), on the identified person,
 * and in Electron main, which tags Sentry events with it. Only a change is
 * passed on; main keeps it in memory and sends nothing itself.
 */
function setCloudPlan(plan: CloudPlan, paid: boolean, updatePerson = true, trial = false): void {
	const planChanged = cloudContext.cloud_plan !== plan;
	const changed = planChanged || cloudContext.cloud_paid !== paid || cloudContext.cloud_trial !== trial;
	cloudContext = { ...cloudContext, cloud_plan: plan, cloud_paid: paid, cloud_trial: trial };
	if (!changed) return;
	// Sentry keys only on the plan; a trial is a paid plan there.
	if (planChanged) void Promise.resolve().then(() => aoBridge.telemetry.setPlan(plan)).catch(() => false);
	if (updatePerson && posthogReady && identifiedId && !analyticsOptedOut) posthog.setPersonProperties(cloudPlanPersonProperties());
}

function cloudPlanPersonProperties(): TelemetryProperties {
	return typeof cloudContext.cloud_plan === "string"
		? { cloud_plan: cloudContext.cloud_plan, cloud_paid: cloudContext.cloud_paid === true, cloud_trial: cloudContext.cloud_trial === true }
		: {};
}

function omitKey(properties: TelemetryProperties, key: string): TelemetryProperties {
	const { [key]: _omitted, ...rest } = properties;
	return rest;
}

/** Test seam. */
export function resetCloudTelemetryContextForTest(): void {
	cloudContext = {};
}

export function postHogEventName(event: string): string {
	return POSTHOG_EVENT_NAME_ALIASES[event] ?? event;
}

// Streams the supervisor has silenced, delivered on the telemetry bootstrap.
// The daemon enforces the same list on its own sink, but renderer events go
// straight to PostHog, so without this the kill switch would only cover half
// the producers.
let disabledEventMatchers: string[] = [];

/**
 * Whether a stream is silenced.
 *
 * Mirrors the daemon's DenylistSink: case-insensitive, `*` matches by prefix,
 * and the current, exported and pre-rename names are all checked, so a deny
 * entry written before the rename keeps working.
 */
export function isDeniedEvent(event: string, denied: string[] = disabledEventMatchers): boolean {
	if (denied.length === 0) return false;
	const candidates = [event, postHogEventName(event), ...(LEGACY_EVENT_NAMES[event] ?? [])].map((name) => name.trim().toLowerCase());
	return denied.some((raw) => {
		const rule = raw.trim().toLowerCase();
		if (rule === "" || rule === "*") return false;
		if (rule.endsWith("*")) {
			const prefix = rule.slice(0, -1);
			return prefix !== "" && candidates.some((name) => name.startsWith(prefix));
		}
		return candidates.includes(rule);
	});
}

/** Test seam: the real value arrives with the bootstrap in initTelemetry. */
export function setDisabledEventsForTest(denied: string[]): void {
	disabledEventMatchers = denied;
}

export function reserveDailyActiveCapture(storage?: DailyActiveStorage, now = new Date()): boolean {
	const utcDate = now.toISOString().slice(0, 10);
	const reserveFallback = () => {
		if (fallbackActiveDate === utcDate) return false;
		fallbackActiveDate = utcDate;
		return true;
	};

	if (!storage) return reserveFallback();
	try {
		const raw = storage.getItem(ACTIVE_STORAGE_KEY);
		const parsed = raw ? (JSON.parse(raw) as { date?: unknown }) : {};
		// Any record carrying today's date counts as reserved, which includes the
		// older { date, slots } shape written by builds that emitted four times a
		// day. That is what stops an install upgrading mid-day from emitting a
		// second time on a day it has already reported.
		if (parsed.date === utcDate) return false;
		storage.setItem(ACTIVE_STORAGE_KEY, JSON.stringify({ date: utcDate }));
		return true;
	} catch {
		return reserveFallback();
	}
}

function releaseDailyActiveCapture(storage?: DailyActiveStorage, now = new Date()): void {
	const utcDate = now.toISOString().slice(0, 10);
	if (fallbackActiveDate === utcDate) fallbackActiveDate = "";
	if (!storage) return;

	try {
		const raw = storage.getItem(ACTIVE_STORAGE_KEY);
		const parsed = raw ? (JSON.parse(raw) as { date?: unknown }) : {};
		if (parsed.date !== utcDate) return;
		// DailyActiveStorage is deliberately narrow (getItem/setItem only), so the
		// reservation is cleared by blanking the date rather than widening it.
		storage.setItem(ACTIVE_STORAGE_KEY, JSON.stringify({ date: "" }));
	} catch {
		// The fallback reservation was already released above.
	}
}

export function reserveRouteViewCapture(
	storage: DailyActiveStorage | undefined,
	surface: string,
	now = new Date(),
): boolean {
	const normalizedSurface = surface.trim() || "unknown";
	const utcDate = now.toISOString().slice(0, 10);
	const reserveFallback = () => {
		if (fallbackRouteViewDate !== utcDate) {
			fallbackRouteViewDate = utcDate;
			fallbackRouteViewSurfaces = new Set<string>();
		}
		if (fallbackRouteViewSurfaces.has(normalizedSurface)) return false;
		fallbackRouteViewSurfaces.add(normalizedSurface);
		return true;
	};

	if (!storage) return reserveFallback();
	try {
		const raw = storage.getItem(ROUTE_VIEW_STORAGE_KEY);
		const parsed = raw ? (JSON.parse(raw) as { date?: unknown; surfaces?: unknown }) : {};
		const surfaces =
			parsed.date === utcDate && Array.isArray(parsed.surfaces)
				? parsed.surfaces.filter((value): value is string => typeof value === "string")
				: [];
		if (surfaces.includes(normalizedSurface)) return false;
		surfaces.push(normalizedSurface);
		storage.setItem(ROUTE_VIEW_STORAGE_KEY, JSON.stringify({ date: utcDate, surfaces }));
		return true;
	} catch {
		return reserveFallback();
	}
}

export function telemetryStorage(): DailyActiveStorage | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

export function startDailyActiveHeartbeat({
	storage,
	now = () => new Date(),
	capture,
	window,
	document,
}: DailyActiveHeartbeatOptions): () => void {
	const maybeCapture = () => {
		const captureTime = now();
		if (!reserveDailyActiveCapture(storage, captureTime)) return;

		const controller = new AbortController();
		const cancel = () => {
			controller.abort();
			releaseDailyActiveCapture(storage, captureTime);
		};
		window.addEventListener("pagehide", cancel, { once: true });
		const finish = (captured: boolean | void) => {
			window.removeEventListener("pagehide", cancel);
			if (!controller.signal.aborted && captured === false) releaseDailyActiveCapture(storage, captureTime);
		};
		try {
			const result = capture(controller.signal);
			if (result instanceof Promise) void result.then(finish, () => finish(false));
			else finish(result);
		} catch {
			finish(false);
		}
	};
	const onVisibilityChange = () => {
		if (document.visibilityState === "visible") {
			maybeCapture();
		}
	};
	const activityEvents = ["pointerdown", "keydown"] as const;
	const passiveOptions = { passive: true };

	maybeCapture();
	window.addEventListener("focus", maybeCapture);
	document.addEventListener("visibilitychange", onVisibilityChange);
	for (const event of activityEvents) {
		document.addEventListener(event, maybeCapture, passiveOptions);
	}

	return () => {
		window.removeEventListener("focus", maybeCapture);
		document.removeEventListener("visibilitychange", onVisibilityChange);
		for (const event of activityEvents) {
			document.removeEventListener(event, maybeCapture);
		}
	};
}

function routeSurface(pathname: string): string {
	if (pathname === "/") return "home";
	if (/^\/settings(?:\/|$)/.test(pathname)) return "global_settings";
	if (/^\/projects\/[^/]+\/sessions\/[^/]+$/.test(pathname)) return "session_detail";
	if (/^\/projects\/[^/]+(?:\/|$)/.test(pathname)) {
		if (/\/settings$/.test(pathname)) return "project_settings";
		return "project_board";
	}
	if (/^\/sessions\/[^/]+$/.test(pathname)) return "session_detail";
	if (/^\/automations(?:\/|$)/.test(pathname)) return "automations";
	if (/^\/artifacts(?:\/|$)/.test(pathname)) return "artifacts";
	return "other";
}

const AUTOMATION_SCHEDULE_PRESET_SET = new Set(["daily", "weekly", "custom"]);
const AUTOMATION_PROMPT_LENGTH_BUCKET_SET = new Set(["xs", "s", "m", "l", "xl"]);

/**
 * Coarse size of an automation prompt, never the prompt itself. Measured in
 * bytes: counting UTF-16 units instead would compress the bands for
 * non-Latin prompts.
 */
export function automationPromptLengthBucket(prompt: string): string {
	const length = new TextEncoder().encode(prompt).length;
	if (length <= 80) return "xs";
	if (length <= 240) return "s";
	if (length <= 800) return "m";
	if (length <= 2000) return "l";
	return "xl";
}

async function sha256Hex(raw: string): Promise<string> {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) return "redacted";
	const bytes = new TextEncoder().encode(raw);
	const digest = await subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashedTelemetryID(value: unknown): Promise<string | undefined> {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	return sha256Hex(trimmed);
}

function sanitizePostHogValue(value: unknown): unknown {
	if (typeof value === "string") return sanitizeSensitiveString(value);
	if (Array.isArray(value)) return value.map((item) => sanitizePostHogValue(item));
	// The SDK stamps every event with a Date. Rebuilding it gives {}, and an
	// immediately sent event such as $identify then goes out with "timestamp": {},
	// which PostHog does not store. A Date serializes to an ISO string, no path
	// or URL. Any other object keeps the rebuild, which reads only its own
	// enumerable values (a URL instance would otherwise serialize its href).
	if (value instanceof Date) return value;
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, sanitizePostHogValue(nested)]));
	}
	return value;
}

export function sanitizePostHogEvent(event: Record<string, unknown>): Record<string, unknown> {
	return sanitizePostHogValue(event) as Record<string, unknown>;
}

export function sanitizeReplayRequestName(name: string): string {
	const withoutQuery = name.split("?")[0] ?? name;
	return sanitizeSensitiveString(withoutQuery);
}

function sanitizePostHogCaptureResult<T>(event: T): T {
	const safe = sanitizePostHogEvent(event as unknown as Record<string, unknown>);
	if (installId) safe.properties = { ...((safe.properties as Record<string, unknown>) ?? {}), install_id: installId };
	return safe as T;
}

async function sanitizeRendererContextProperties(properties?: TelemetryProperties): Promise<TelemetryProperties> {
	const safe: TelemetryProperties = {};
	if (typeof properties?.source === "string" && properties.source.trim() !== "") {
		safe.source = properties.source;
	}
	if (typeof properties?.operation === "string" && properties.operation.trim() !== "") {
		safe.operation = properties.operation;
	}
	if (typeof properties?.surface === "string" && properties.surface.trim() !== "") {
		safe.surface = properties.surface;
	}
	if (typeof properties?.unhandled === "boolean") {
		safe.unhandled = properties.unhandled;
	}
	const projectIDHash = await hashedTelemetryID(properties?.project_id);
	if (projectIDHash) {
		safe.project_id_hash = projectIDHash;
	}
	const sessionIDHash = await hashedTelemetryID(properties?.session_id);
	if (sessionIDHash) {
		safe.session_id_hash = sessionIDHash;
	}
	return safe;
}

// Values the cloud funnel events may carry. Anything outside a vocabulary is
// reported as "other" so a free-form string can never leak through.
const CLOUD_PROVIDERS = new Set(["coder", "freestyle", "boat", "docker", "nodeops", "ecs", "daytona", "default"]);
const CLOUD_SIGN_IN_METHODS = new Set(["workos", "local"]);
const CLOUD_SIGN_IN_SOURCES = new Set(["artifact_publish", "onboarding", "cloud_suggestion", "nudge", "move", "other"]);
const CLOUD_SESSION_KINDS = new Set(["worker", "orchestrator"]);
const CLOUD_FAILURE_STAGES = new Set(["create", "startup"]);
const CLOUD_UPGRADE_SOURCES = new Set([
	"settings", "plan_refusal", "limit_refusal", "limit_notice", "artifact_limit", "free_cloud_used", "checkout_return", "banner", "nudge", "other",
]);
const CLOUD_CHECKOUT_SOURCES = new Set(["settings", "free_cloud_used"]);
const CLOUD_FREE_CARD_REASONS = new Set(["paused", "refused", "create_refused"]);
const PROJECT_PLACEMENT_VARIANTS = new Set(["control", "benefit"]);
const PROJECT_PLACEMENT_BADGES = new Set(["free", "starter", "none"]);
const PROJECT_PLACEMENTS = new Set(["local", "cloud"]);
const CLOUD_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CLOUD_PLAN_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const PLAN_CHANGE_DIRECTIONS = new Set(["upgrade", "downgrade", "cancel", "same_tier"]);

function cloudCode(value: unknown): string {
	return typeof value === "string" && CLOUD_CODE_PATTERN.test(value) ? value : "other";
}

function cloudPlan(value: unknown): string {
	return typeof value === "string" && CLOUD_PLAN_PATTERN.test(value) ? value : "other";
}

function nonNegativeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

async function sanitizeCloudFunnelProperties(event: string, properties?: TelemetryProperties): Promise<TelemetryProperties> {
	const safe: TelemetryProperties = {};
	switch (event) {
		case "ao.renderer.cloud_signed_in":
			safe.method = enumValue(properties?.method, CLOUD_SIGN_IN_METHODS, "other");
			// Whether Publish's Sign in (artifact_publish) or onboarding's started it, or anything else.
			if (typeof properties?.source === "string" && CLOUD_SIGN_IN_SOURCES.has(properties.source)) safe.source = properties.source;
			// Signing in again as the account already signed in; absent on events sent before it was counted.
			if (typeof properties?.same_account === "boolean") safe.same_account = properties.same_account;
			break;
		case "ao.renderer.cloud_sign_in_failed":
			safe.reason = enumValue(properties?.reason, CLOUD_SIGN_IN_FAILURE_REASONS, "other");
			safe.source = enumValue(properties?.source, CLOUD_SIGN_IN_LINK_SOURCES, "browser");
			break;
		case "ao.renderer.cloud_sign_in_link_submitted":
			safe.result = enumValue(properties?.result, CLOUD_SIGN_IN_LINK_RESULTS, "other");
			break;
		case "ao.renderer.cloud_web_visitor_link_requested":
			// The website's own pseudonymous PostHog id, never anything typed.
			if (isWebDistinctId(properties?.website_distinct_id)) safe.website_distinct_id = properties.website_distinct_id;
			break;
		case "ao.renderer.cloud_offering_resolved": {
			safe.org_kind = enumValue(properties?.org_kind, CLOUD_ORG_KINDS);
			safe.billing_mode = enumValue(properties?.billing_mode, CLOUD_BILLING_MODES);
			safe.default_provider = enumValue(properties?.default_provider, CLOUD_PROVIDERS, "other");
			for (const key of ["provider_count", "org_count"]) {
				const value = nonNegativeNumber(properties?.[key]);
				if (value !== undefined) safe[key] = value;
			}
			break;
		}
		case "ao.renderer.cloud_project_created":
		case "ao.renderer.cloud_session_create_requested":
		case "ao.renderer.cloud_session_ready":
		case "ao.renderer.cloud_session_failed": {
			safe.provider = enumValue(properties?.provider, CLOUD_PROVIDERS, "other");
			const projectIDHash = await hashedTelemetryID(properties?.project_id);
			if (projectIDHash) safe.project_id_hash = projectIDHash;
			if (event !== "ao.renderer.cloud_project_created") {
				safe.session_kind = enumValue(properties?.session_kind, CLOUD_SESSION_KINDS, "other");
			}
			const ttr = nonNegativeNumber(properties?.ttr_ms);
			if (ttr !== undefined && event !== "ao.renderer.cloud_session_create_requested") safe.ttr_ms = ttr;
			if (event === "ao.renderer.cloud_session_failed") {
				safe.stage = enumValue(properties?.stage, CLOUD_FAILURE_STAGES, "other");
				safe.code = cloudCode(properties?.code);
				const status = nonNegativeNumber(properties?.status);
				if (status !== undefined) safe.status = status;
			}
			break;
		}
		case "ao.renderer.cloud_upgrade_viewed":
			safe.source = enumValue(properties?.source, CLOUD_UPGRADE_SOURCES, "other");
			break;
		case "ao.renderer.cloud_checkout_started":
		case "ao.renderer.cloud_checkout_completed": {
			safe.plan = cloudPlan(properties?.plan);
			if (typeof properties?.trial === "boolean") safe.trial = properties.trial;
			if (properties?.interval === "month" || properties?.interval === "year") safe.interval = properties.interval;
			// Where the Checkout started: Plans, or the free-hour-used card. Absent on events sent before it was recorded.
			if (properties?.source !== undefined) safe.source = enumValue(properties.source, CLOUD_CHECKOUT_SOURCES, "other");
			const duration = nonNegativeNumber(properties?.duration_ms);
			if (duration !== undefined && event === "ao.renderer.cloud_checkout_completed") safe.duration_ms = duration;
			break;
		}
		case "ao.renderer.cloud_trial_started_from_free": {
			safe.plan = cloudPlan(properties?.plan);
			if (properties?.interval === "month" || properties?.interval === "year") safe.interval = properties.interval;
			const duration = nonNegativeNumber(properties?.duration_ms);
			if (duration !== undefined) safe.duration_ms = duration;
			break;
		}
		case "ao.renderer.cloud_free_card_shown":
			safe.reason = enumValue(properties?.reason, CLOUD_FREE_CARD_REASONS, "other");
			for (const key of ["manager", "move_here"]) {
				if (typeof properties?.[key] === "boolean") safe[key] = properties[key];
			}
			break;
		case "ao.renderer.project_placement_shown":
		case "ao.renderer.project_placement_chosen":
		case "ao.renderer.project_placement_backed_out":
			safe.variant = enumValue(properties?.variant, PROJECT_PLACEMENT_VARIANTS, "other");
			safe.badge = enumValue(properties?.badge, PROJECT_PLACEMENT_BADGES, "other");
			if (typeof properties?.signed_in === "boolean") safe.signed_in = properties.signed_in;
			if (event === "ao.renderer.project_placement_chosen") safe.placement = enumValue(properties?.placement, PROJECT_PLACEMENTS, "other");
			break;
		case "ao.billing.plan_changed":
			safe.from_plan = cloudPlanValue(properties?.from_plan);
			safe.to_plan = cloudPlanValue(properties?.to_plan);
			safe.direction = enumValue(properties?.direction, PLAN_CHANGE_DIRECTIONS);
			for (const key of ["from_trial", "to_trial"]) {
				if (typeof properties?.[key] === "boolean") safe[key] = properties[key];
			}
			break;
		case "ao.renderer.cloud_plan_refusal_shown":
		case "ao.renderer.cloud_limit_reached":
			safe.code = cloudCode(properties?.code);
			if (typeof properties?.shown === "boolean") safe.shown = properties.shown;
			if (properties?.source === "chat") safe.source = "chat";
			break;
	}
	return safe;
}

// Bring-your-own compute (cloud-telemetry.ts reportCompute*): provider types,
// closed results and stages, and error codes only.
const COMPUTE_EVENTS = new Set([
	"ao.compute_connections.added",
	"ao.compute_connections.validated",
	"ao.compute_connections.prepared",
	"ao.compute_connections.failed",
]);
const COMPUTE_PROVIDER_TYPES = new Set(["freestyle", "daytona", "e2b", "boat", "agent37", "nodeops", "coder"]);
const COMPUTE_VALIDATION_RESULTS = new Set(["valid", "invalid"]);
const COMPUTE_FAILURE_STAGES = new Set(["add", "validate", "prepare", "rotate", "delete"]);

function sanitizeComputeProperties(event: string, properties?: TelemetryProperties): TelemetryProperties {
	const safe: TelemetryProperties = { provider: enumValue(properties?.provider, COMPUTE_PROVIDER_TYPES, "other") };
	switch (event) {
		case "ao.compute_connections.validated":
			safe.result = enumValue(properties?.result, COMPUTE_VALIDATION_RESULTS, "other");
			if (safe.result === "invalid") safe.code = cloudCode(properties?.code);
			break;
		case "ao.compute_connections.failed":
			safe.stage = enumValue(properties?.stage, COMPUTE_FAILURE_STAGES, "other");
			safe.code = cloudCode(properties?.code);
			break;
	}
	return safe;
}

const CLOUD_SIGN_IN_FAILURE_REASONS = new Set<string>(SHARED_CLOUD_SIGN_IN_FAILURE_REASONS);
const CLOUD_SIGN_IN_LINK_RESULTS = new Set<string>(SHARED_CLOUD_SIGN_IN_LINK_RESULTS);
const CLOUD_SIGN_IN_LINK_SOURCES = new Set<string>(["browser", "paste"]);

const CLOUD_FUNNEL_EVENTS = new Set([
	"ao.renderer.cloud_signed_in",
	"ao.renderer.cloud_sign_in_started",
	"ao.renderer.cloud_sign_in_failed",
	"ao.renderer.cloud_sign_in_link_prompt_shown",
	"ao.renderer.cloud_sign_in_link_submitted",
	"ao.renderer.cloud_web_visitor_link_requested",
	"ao.renderer.cloud_offering_resolved",
	"ao.renderer.cloud_project_created",
	"ao.renderer.cloud_session_create_requested",
	"ao.renderer.cloud_session_ready",
	"ao.renderer.cloud_session_failed",
	"ao.renderer.cloud_upgrade_viewed",
	"ao.renderer.cloud_checkout_started",
	"ao.renderer.cloud_checkout_completed",
	"ao.billing.plan_changed",
	"ao.renderer.cloud_plan_refusal_shown",
	"ao.renderer.cloud_limit_reached",
	"ao.renderer.cloud_free_card_shown",
	"ao.renderer.cloud_trial_started_from_free",
	"ao.renderer.project_placement_shown",
	"ao.renderer.project_placement_chosen",
	"ao.renderer.project_placement_backed_out",
]);

const ORCHESTRATOR_SPAWN_SOURCE_SET = new Set<string>(ORCHESTRATOR_SPAWN_SOURCES);

const EDITOR_ID_SET = new Set<string>(EDITOR_IDS);
const OPEN_TARGET_KIND_SET = new Set(["editor", "file_manager", "terminal"]);
const TOPBAR_ACTION_SET = new Set<string>(TOPBAR_ACTIONS);
// The live-session counts the daemon serves (backend/internal/sessionstates
// CountKeys): one per display status but terminated, plus the totals.
const SESSION_STATE_COUNT_KEYS = [
	...["working", "needs_input", "idle", "no_signal", "exited", "pr_open", "draft", "ci_failed", "review_pending", "changes_requested", "commented", "approved", "mergeable", "merged"].map((status) => `sessions_${status}`),
	"workers_live",
	"orchestrators_live",
	"oldest_needs_input_age_ms",
] as const;
// backend/internal/domain/notification.go.
const NOTIFICATION_TYPE_SET = new Set<string>(["needs_input", "ready_to_merge", "pr_merged", "pr_closed_unmerged", "review_completed", "review_changes_requested", "orchestrator_message", "turn_finished"]);
const TOPBAR_VIEW_SET = new Set<string>(TOPBAR_VIEWS);
const SESSION_IMPORT_SURFACE_SET = new Set(["onboarding", "project_board"]);
const SESSION_IMPORT_SOURCE_SET = new Set(["home_folders", "onboarding", "project_offer", "project_dialog", "settings"]);
const SESSION_IMPORT_OPEN_OUTCOME_SET = new Set(["succeeded", "failed", "open_elsewhere"]);

function oneOf(value: unknown, allowed: readonly string[]): string | undefined {
	return typeof value === "string" && allowed.includes(value) ? value : undefined;
}

/** The artifact publish funnel's properties: enums and booleans only, never a file name, path, URL, title or invitee. */
function sanitizeArtifactProperties(event: string, properties?: TelemetryProperties): TelemetryProperties {
	const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
	let candidates: TelemetryProperties = {};
	switch (event) {
		case "ao.artifacts.session_started":
			candidates = { scope: oneOf(properties?.scope, ARTIFACT_SESSION_SCOPES) };
			break;
		case "ao.artifacts.session_start_failed": {
			const code = properties?.error_code;
			const status = properties?.http_status;
			candidates = {
				scope: oneOf(properties?.scope, ARTIFACT_SESSION_SCOPES),
				// Daemon codes are upper case (AGENT_NOT_READY), the control plane's lower (validation_error).
				error_code: typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : undefined,
				http_status: typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined,
			};
			break;
		}
		case "ao.artifacts.publish_clicked":
			candidates = { already_published: flag(properties?.already_published), signed_in: flag(properties?.signed_in) };
			break;
		case "ao.artifacts.sign_in_prompt_shown":
			candidates = { reason: oneOf(properties?.reason, ARTIFACT_SIGN_IN_PROMPT_REASONS) };
			break;
		case "ao.artifacts.published":
			candidates = { is_republish: flag(properties?.is_republish), video_size: oneOf(properties?.video_size, ARTIFACT_VIDEO_SIZES) };
			break;
		case "ao.artifacts.publish_cancelled":
			candidates = { is_republish: flag(properties?.is_republish) };
			break;
		case "ao.artifacts.publish_blocked":
			candidates = { is_republish: flag(properties?.is_republish), reason: oneOf(properties?.reason, ARTIFACT_PUBLISH_BLOCKS) };
			break;
		case "ao.artifacts.publish_failed":
			candidates = { is_republish: flag(properties?.is_republish), reason: oneOf(properties?.reason, ARTIFACT_PUBLISH_FAILURES) };
			break;
		case "ao.artifacts.link_copied":
			candidates = { surface: oneOf(properties?.surface, ARTIFACT_LINK_COPY_SURFACES) };
			break;
		case "ao.artifacts.recent_recorded":
			candidates = {
				source: oneOf(properties?.source, ARTIFACT_RECENT_SOURCES),
				access: oneOf(properties?.access, ARTIFACT_LINK_ACCESSES),
				evicted: flag(properties?.evicted),
			};
			break;
		case "ao.artifacts.recent_opened":
			candidates = { owner: oneOf(properties?.owner, ARTIFACT_RECENT_OWNERS) };
			break;
		case "ao.artifacts.recent_open_failed":
			candidates = { reason: oneOf(properties?.reason, ARTIFACT_RECENT_OPEN_FAILURES) };
			break;
		case "ao.artifacts.recent_removed": {
			const count = properties?.count;
			candidates = {
				action: oneOf(properties?.action, ARTIFACT_RECENT_REMOVE_ACTIONS),
				count: typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= 100 ? count : undefined,
			};
			break;
		}
		// sign_in_clicked and unpublished carry no properties.
	}
	const safe: TelemetryProperties = {};
	for (const [key, value] of Object.entries(candidates)) if (value !== undefined) safe[key] = value;
	return safe;
}

const EXIT_FEEDBACK_EVENT_SET = new Set<string>(EXIT_FEEDBACK_EVENTS);

function agentList(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const agents = value.split(",").filter((agent) => IMPORTABLE_AGENTS.has(agent));
	return agents.length ? agents.join(",") : undefined;
}

export async function sanitizeRendererProperties(
	event: string,
	properties?: TelemetryProperties,
): Promise<TelemetryProperties> {
	if (CLOUD_FUNNEL_EVENTS.has(event)) return sanitizeCloudFunnelProperties(event, properties);
	if (isCloudSuggestionEvent(event)) return sanitizeCloudSuggestionProperties(event, properties);
	if (isNudgeEvent(event)) return sanitizeNudgeProperties(event, properties);
	if (COMPUTE_EVENTS.has(event)) return sanitizeComputeProperties(event, properties);
	if (ONBOARDING_EVENTS.has(event)) return sanitizeOnboardingProperties(event, properties);
	if (PERFORMANCE_EVENTS.has(event)) return sanitizePerformanceProperties(event, properties);
	if (isUiUsageEvent(event)) return sanitizeUiUsageProperties(event, properties);
	const safe: TelemetryProperties = {};
	switch (event) {
		case "ao.app.active":
			if (properties?.channel === "renderer") safe.channel = "renderer";
			if (typeof properties?.project_click_opens_orchestrator === "boolean") {
				safe.project_click_opens_orchestrator = properties.project_click_opens_orchestrator;
			}
			if (typeof properties?.archive_on_merge === "boolean") safe.archive_on_merge = properties.archive_on_merge;
			if (oneOf(properties?.orchestrator_mode, ORCHESTRATOR_MODES)) safe.orchestrator_mode = properties?.orchestrator_mode;
			// Live sessions per display status (ao.sessions.state_snapshot keys).
			for (const key of SESSION_STATE_COUNT_KEYS) {
				const value = nonNegativeNumber(properties?.[key]);
				if (value !== undefined) safe[key] = Math.round(value);
			}
			break;
		case "ao.routes.viewed":
			if (typeof properties?.surface === "string" && properties.surface.trim() !== "") {
				safe.surface = properties.surface;
			}
			break;
		case "ao.app.loaded":
			if (typeof properties?.project_click_opens_orchestrator === "boolean") {
				safe.project_click_opens_orchestrator = properties.project_click_opens_orchestrator;
			}
			break;
		case "ao.projects.click_target_changed": {
			if (typeof properties?.opens_orchestrator === "boolean") {
				safe.opens_orchestrator = properties.opens_orchestrator;
			}
			const source = oneOf(properties?.source, PROJECT_CLICK_CHANGE_SOURCES);
			if (source) safe.source = source;
			break;
		}
		case "ao.sessions.archive_on_merge_changed": {
			if (typeof properties?.enabled === "boolean") safe.enabled = properties.enabled;
			const source = oneOf(properties?.source, ARCHIVE_ON_MERGE_CHANGE_SOURCES);
			if (source) safe.source = source;
			break;
		}
		case "ao.orchestrators.mode_changed": {
			const from = oneOf(properties?.from, ORCHESTRATOR_MODES);
			const to = oneOf(properties?.to, ORCHESTRATOR_MODES);
			const source = oneOf(properties?.source, ORCHESTRATOR_MODE_CHANGE_SOURCES);
			if (from) safe.from = from;
			if (to) safe.to = to;
			if (source) safe.source = source;
			break;
		}
		case "ao.orchestrators.v2_intro_action": {
			const action = oneOf(properties?.action, ORCHESTRATOR_V2_INTRO_ACTIONS);
			const openedFrom = oneOf(properties?.opened_from, ORCHESTRATOR_V2_INTRO_OPENERS);
			if (action) safe.action = action;
			if (openedFrom) safe.opened_from = openedFrom;
			break;
		}
		case "ao.exit_feedback.shown":
		case "ao.exit_feedback.answered":
		case "ao.exit_feedback.dismissed":
			Object.assign(safe, sanitizeExitFeedbackProperties(event, properties));
			break;
		case "ao.agents.missing":
			if (properties?.reason === "none_installed") safe.reason = properties.reason;
			break;
		case "ao.setup.checked":
			for (const key of ["git", "gh", "gh_signed_in"] as const) {
				if (typeof properties?.[key] === "boolean") safe[key] = properties[key];
			}
			for (const key of ["agents_installed", "agents_signed_in"] as const) {
				const value = properties?.[key];
				if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100) safe[key] = value;
			}
			for (const key of ["agents_installed_ids", "agents_signed_in_ids"] as const) {
				const value = properties?.[key];
				if (typeof value === "string" && value.length <= 200 && /^(?:[a-z][a-z0-9-]{0,39}(?:,[a-z][a-z0-9-]{0,39})*)?$/.test(value)) safe[key] = value;
			}
			break;
		case "ao.agents.install_clicked":
			if (typeof properties?.agent === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(properties.agent)) safe.agent = properties.agent;
			break;
		case "ao.projects.added":
		case "ao.projects.removed":
		case "ao.tasks.created":
		case "ao.tasks.create_failed":
		case "ao.sessions.killed":
		case "ao.sessions.kill_failed":
		case "ao.settings.saved":
		case "ao.renderer.settings_save_failed": {
			const projectIDHash = await hashedTelemetryID(properties?.project_id);
			if (projectIDHash) safe.project_id_hash = projectIDHash;
			if ((event === "ao.tasks.create_failed" || event === "ao.tasks.created") && properties?.scope === "standalone") {
				safe.scope = "standalone";
			}
			if (event === "ao.renderer.settings_save_failed" && typeof properties?.error_code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(properties.error_code)) {
				safe.error_code = properties.error_code;
			}
			break;
		}
		case "ao.renderer.cloud_orchestrator_spawn_succeeded":
		case "ao.renderer.cloud_orchestrator_spawn_failed": {
			// Cloud orchestrator spawns are the adoption signal for the hosted
			// offering's core loop; only a hashed project id rides along.
			const cloudProjectIDHash = await hashedTelemetryID(properties?.project_id);
			if (cloudProjectIDHash) safe.project_id_hash = cloudProjectIDHash;
			break;
		}
		case "ao.renderer.cloud_workers_viewed":
			// How many workers an orchestrator is coordinating when the human
			// looks: the count alone answers "do people use one worker or many".
			if (typeof properties?.worker_count === "number") safe.worker_count = properties.worker_count;
			break;
		case "ao.renderer.cloud_worker_opened":
			// Whether the click-through happens before or after a PR exists
			// separates "checking on a worker" from "reviewing its output".
			if (typeof properties?.has_pr === "boolean") safe.has_pr = properties.has_pr;
			break;
		case "ao.orchestrators.spawned":
		case "ao.orchestrators.spawn_failed": {
			const projectIDHash = await hashedTelemetryID(properties?.project_id);
			if (projectIDHash) safe.project_id_hash = projectIDHash;
			if (typeof properties?.source === "string" && ORCHESTRATOR_SPAWN_SOURCE_SET.has(properties.source)) safe.source = properties.source;
			if (event === "ao.orchestrators.spawn_failed") {
				if (typeof properties?.error_code === "string" && /^[A-Z0-9_]+$/.test(properties.error_code)) safe.error_code = properties.error_code;
				if (typeof properties?.http_status === "number" && Number.isInteger(properties.http_status) && properties.http_status >= 400 && properties.http_status <= 599) safe.http_status = properties.http_status;
			}
			break;
		}
		case "ao.automations.create_opened":
			break;
		case "ao.renderer.automation_create_succeeded":
		case "ao.renderer.automation_create_failed": {
			// Which kind of automation a prompt describes stays on the machine;
			// only the schedule shape and a size band ride along.
			const projectIDHash = await hashedTelemetryID(properties?.project_id);
			if (projectIDHash) safe.project_id_hash = projectIDHash;
			if (typeof properties?.schedule_preset === "string" && AUTOMATION_SCHEDULE_PRESET_SET.has(properties.schedule_preset)) {
				safe.schedule_preset = properties.schedule_preset;
			}
			if (typeof properties?.prompt_length_bucket === "string" && AUTOMATION_PROMPT_LENGTH_BUCKET_SET.has(properties.prompt_length_bucket)) {
				safe.prompt_length_bucket = properties.prompt_length_bucket;
			}
			break;
		}
		case "ao.artifacts.session_started":
		case "ao.artifacts.session_start_failed":
		case "ao.artifacts.publish_clicked":
		case "ao.artifacts.sign_in_prompt_shown":
		case "ao.artifacts.sign_in_clicked":
		case "ao.artifacts.published":
		case "ao.artifacts.publish_failed":
		case "ao.artifacts.publish_cancelled":
		case "ao.artifacts.publish_blocked":
		case "ao.artifacts.link_copied":
		case "ao.artifacts.unpublished":
		case "ao.artifacts.recent_recorded":
		case "ao.artifacts.recent_opened":
		case "ao.artifacts.recent_open_failed":
		case "ao.artifacts.recent_removed":
			Object.assign(safe, sanitizeArtifactProperties(event, properties));
			break;
		case "ao.session_imports.offer_shown":
			if (typeof properties?.surface === "string" && SESSION_IMPORT_SURFACE_SET.has(properties.surface)) safe.surface = properties.surface;
			break;
		case "ao.session_imports.scan_completed":
			if (properties?.outcome === "succeeded" || properties?.outcome === "failed") safe.outcome = properties.outcome;
			for (const key of ["candidate_count", "duration_ms"] as const) {
				const value = nonNegativeNumber(properties?.[key]);
				if (value !== undefined) safe[key] = value;
			}
			break;
		case "ao.session_imports.completed": {
			if (typeof properties?.source === "string" && SESSION_IMPORT_SOURCE_SET.has(properties.source)) safe.source = properties.source;
			for (const key of ["created_count", "existing_count", "failed_count", "folder_count"] as const) {
				const value = nonNegativeNumber(properties?.[key]);
				if (value !== undefined) safe[key] = value;
			}
			const agents = agentList(properties?.agents);
			if (agents) safe.agents = agents;
			break;
		}
		case "ao.session_imports.first_opened": {
			if (typeof properties?.outcome === "string" && SESSION_IMPORT_OPEN_OUTCOME_SET.has(properties.outcome)) safe.outcome = properties.outcome;
			if (typeof properties?.agent === "string" && IMPORTABLE_AGENTS.has(properties.agent)) safe.agent = properties.agent;
			if (typeof properties?.error_code === "string" && /^[A-Z0-9_]+$/.test(properties.error_code)) safe.error_code = properties.error_code;
			const duration = nonNegativeNumber(properties?.duration_ms);
			if (duration !== undefined) safe.duration_ms = duration;
			break;
		}
		case "ao.notifications.opened": {
			if (properties?.target === "pr" || properties?.target === "session" || properties?.target === "threads") safe.target = properties.target;
			// Joins ao.notifications.sent: same type vocabulary and the same
			// SHA-256 of the notification ID, never the ID itself.
			if (typeof properties?.type === "string" && NOTIFICATION_TYPE_SET.has(properties.type)) safe.type = properties.type;
			if (properties?.channel === "in_app" || properties?.channel === "desktop_os") safe.channel = properties.channel;
			const idHash = await hashedTelemetryID(properties?.notification_id);
			if (idHash) safe.notification_id_hash = idHash;
			const sinceSent = nonNegativeNumber(properties?.ms_since_sent);
			if (sinceSent !== undefined) safe.ms_since_sent = Math.round(sinceSent);
			break;
		}
		case "ao.notifications.sent": {
			// The desktop OS toast; the daemon sends in_app and mobile_push.
			if (typeof properties?.type === "string" && NOTIFICATION_TYPE_SET.has(properties.type)) safe.type = properties.type;
			if (properties?.channel === "desktop_os") safe.channel = properties.channel;
			const idHash = await hashedTelemetryID(properties?.notification_id);
			if (idHash) safe.notification_id_hash = idHash;
			if (typeof properties?.held_out === "boolean") safe.held_out = properties.held_out;
			break;
		}
		case "ao.renderer.topbar_action_clicked":
			if (typeof properties?.action === "string" && TOPBAR_ACTION_SET.has(properties.action)) safe.action = properties.action;
			if (typeof properties?.view === "string" && TOPBAR_VIEW_SET.has(properties.view)) safe.view = properties.view;
			break;
		case "ao.notifications.read":
		case "ao.renderer.notification_mark_read_failed":
			if (properties?.scope === "single" || properties?.scope === "all") safe.scope = properties.scope;
			break;
		case "ao.daemon.failed":
			if (typeof properties?.daemon_state === "string") safe.daemon_state = properties.daemon_state;
			if (typeof properties?.code === "string") safe.code = properties.code;
			if (typeof properties?.exit_code === "number") safe.exit_code = properties.exit_code;
			if (typeof properties?.signal === "string") safe.signal = properties.signal;
			// Read from the daemon's last output line in main; only the fixed reason is sent.
			if (typeof properties?.exit_reason === "string" && (DAEMON_EXIT_REASONS as readonly string[]).includes(properties.exit_reason)) safe.exit_reason = properties.exit_reason;
			break;
		case "ao.requests.failed":
			if (typeof properties?.operation === "string") safe.operation = properties.operation;
			if (typeof properties?.error_category === "string") safe.error_category = properties.error_category;
			if (typeof properties?.status === "number") safe.status = properties.status;
			// The daemon's stable error code, so expected states and real bugs at
			// the same status can be told apart. Never a message.
			if (typeof properties?.error_code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(properties.error_code)) safe.error_code = properties.error_code;
			break;
		case "ao.terminals.attach_failed":
			if (properties?.reason === "open_timeout" || properties?.reason === "pane_error") {
				safe.reason = properties.reason;
			}
			break;
		case "ao.renderer.agents_available": {
			// Agent ids come from AO's registry, never from user input.
			for (const key of ["installed_count", "authorized_count", "supported_count"] as const) {
				if (typeof properties?.[key] === "number") safe[key] = properties[key];
			}
			if (typeof properties?.authorized_agents === "string") safe.authorized_agents = properties.authorized_agents;
			break;
		}
		case "ao.editor.opened": {
			const projectIDHash = await hashedTelemetryID(properties?.project_id);
			if (projectIDHash) safe.project_id_hash = projectIDHash;
			if (typeof properties?.editor_id === "string" && EDITOR_ID_SET.has(properties.editor_id)) {
				safe.editor_id = properties.editor_id;
			}
			if (typeof properties?.target_kind === "string" && OPEN_TARGET_KIND_SET.has(properties.target_kind)) {
				safe.target_kind = properties.target_kind;
			}
			break;
		}
		case "ao.renderer.open_in_editor_failed": {
			const projectIDHash = await hashedTelemetryID(properties?.project_id);
			if (projectIDHash) safe.project_id_hash = projectIDHash;
			break;
		}
		case "ao.renderer.session_state_unknown":
			if (properties?.field === "status" || properties?.field === "activity") safe.field = properties.field;
			if (properties?.reason === "missing" || properties?.reason === "unrecognized") safe.reason = properties.reason;
			break;
		case "ao.projects.add_failed":
		case "ao.projects.clone_failed":
			if (typeof properties?.error_code === "string" && (/^[A-Z0-9_]+$/.test(properties.error_code) || properties.error_code === "unknown")) {
				safe.error_code = properties.error_code;
			}
			break;
		case "ao.usage.update_failures_daily":
			if (typeof properties?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(properties.day)) safe.day = properties.day;
			if (typeof properties?.failure_count === "number" && Number.isFinite(properties.failure_count) && properties.failure_count >= 0) {
				safe.failure_count = properties.failure_count;
			}
			break;
		case "ao.updates.failed":
		case "ao.updates.downloaded":
		case "ao.renderer.update_unsupported":
			// Version strings are release identifiers, not user data. The updater's
			// raw error message is deliberately absent: it can carry feed URLs and
			// local paths, so update-telemetry.ts maps it to error_category first.
			if (properties?.report === "daily") safe.report = "daily";
			if (typeof properties?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(properties.day)) safe.day = properties.day;
			if (typeof properties?.failure_count === "number" && Number.isFinite(properties.failure_count) && properties.failure_count >= 0) {
				safe.failure_count = properties.failure_count;
			}
			if (typeof properties?.to_version === "string") safe.to_version = properties.to_version;
			if (typeof properties?.error_category === "string") safe.error_category = properties.error_category;
			if (properties?.phase === "check" || properties?.phase === "download") safe.phase = properties.phase;
			if (properties?.trigger === "automatic" || properties?.trigger === "manual") safe.trigger = properties.trigger;
			for (const key of ["differential_eligible", "fallback"] as const) {
				if (typeof properties?.[key] === "boolean") safe[key] = properties[key];
			}
			if (properties?.transfer_mode === "differential" || properties?.transfer_mode === "full") {
				safe.transfer_mode = properties.transfer_mode;
			}
			for (const key of ["transferred_bytes", "target_bytes"] as const) {
				const value = properties?.[key];
				if (typeof value === "number" && Number.isFinite(value) && value >= 0) safe[key] = value;
			}
			break;
		case "ao.mobile.connect_opened":
			// Whether the bridge was already on when the modal opened separates
			// "came to set this up" from "came back to re-scan the QR".
			if (typeof properties?.bridge_enabled === "boolean") safe.bridge_enabled = properties.bridge_enabled;
			break;
		case "ao.renderer.update_channel_changed":
			// Closed vocabulary on both ends. A feature build's PR number or branch
			// name is deliberately absent: it names unreleased work.
			for (const key of ["from_channel", "to_channel"] as const) {
				const value = properties?.[key];
				if (value === "stable" || value === "nightly" || value === "feature" || value === "unknown") {
					safe[key] = value;
				}
			}
			break;
		case "ao.support.opened":
			break;
		case "ao.renderer.support_submitted":
			// The report's summary, details, and diagnostics block are the user's own
			// words and machine state. Only the chosen destination and whether the
			// hand-off worked are reported.
			if (properties?.destination === "agent" || properties?.destination === "terminal" || properties?.destination === "github" || properties?.destination === "discord" || properties?.destination === "email") {
				safe.destination = properties.destination;
			}
			if (properties?.outcome === "succeeded" || properties?.outcome === "failed") safe.outcome = properties.outcome;
			break;
		case "ao.renderer.review_auto_review_toggled":
			// The session-scoped switch duplicates a project-level setting, so
			// whether anyone reaches for it decides if it stays a separate control.
			if (typeof properties?.enabled === "boolean") safe.enabled = properties.enabled;
			break;
		case "ao.mobile.bridge_toggled":
			// The host, port, and connection password in the QR never leave the
			// machine: only the direction of the switch and whether it worked.
			if (typeof properties?.enabled === "boolean") safe.enabled = properties.enabled;
			if (properties?.outcome === "succeeded" || properties?.outcome === "failed") safe.outcome = properties.outcome;
			break;
		case "ao.renderer.session_management_summary": {
			const numericKeys = [
				"measurement_schema_version",
				"window_duration_seconds",
				"orchestrator_active_seconds",
				"worker_active_seconds",
				"transition_orchestrator_to_worker_count",
				"transition_orchestrator_same_count",
				"transition_orchestrator_switch_count",
				"transition_worker_to_orchestrator_count",
				"transition_worker_same_count",
				"transition_worker_switch_count",
				"manual_worker_open_count",
				"direct_worker_chat_steer_count",
				"direct_worker_terminal_input_burst_count",
				"direct_worker_lifecycle_action_count",
				"pattern_orchestrator_worker_orchestrator_count",
				"pattern_orchestrator_multiple_workers_count",
			] as const;
			for (const key of numericKeys) {
				const value = properties?.[key];
				if (typeof value === "number" && Number.isFinite(value) && value >= 0) safe[key] = value;
			}
			if (typeof properties?.window_id === "string" && /^[0-9a-f-]{36}$/i.test(properties.window_id)) {
				safe.window_id = properties.window_id;
			}
			if (properties?.flush_reason === "interval" || properties?.flush_reason === "startup") {
				safe.flush_reason = properties.flush_reason;
			}
			break;
		}
	}
	return safe;
}

function exceptionName(error: unknown): string {
	if (error instanceof Error && error.name.trim() !== "") return error.name.trim();
	if (typeof error === "string") return "string";
	return "unknown";
}

export async function sanitizeRendererExceptionProperties(
	error: unknown,
	properties?: TelemetryProperties,
): Promise<TelemetryProperties> {
	const safe: TelemetryProperties = {
		error_name: exceptionName(error),
	};
	return { ...safe, ...(await sanitizeRendererContextProperties(properties)) };
}

export function bindRendererErrorHandlers() {
	if (errorHandlersBound) return;
	errorHandlersBound = true;
	installRendererErrorHandlers((error, source, event) => { void captureRendererException(error, { source, unhandled: true }, event); });
}

type PostHogClient = typeof posthogModule;
type PostHogInitOptions = NonNullable<Parameters<PostHogClient["init"]>[1]>;

// The SDK (~650 KB) is loaded inside initTelemetry instead of at module load, so
// it stays off the renderer's first-paint path. Every use below runs after
// initTelemetry() resolved true, which is where this is assigned.
let posthog!: PostHogClient;

async function loadPostHog(): Promise<PostHogClient> {
	return (await import("posthog-js/dist/module.full.no-external")).default;
}

export function buildPostHogConfig(distinctId: string, identified = false): PostHogInitOptions {
	return {
		api_host: POSTHOG_HOST,
		defaults: RELEASE_TAG,
		autocapture: false,
		mask_all_text: true,
		mask_all_element_attributes: true,
		rageclick: false,
		capture_dead_clicks: false,
		capture_pageview: false,
		capture_exceptions: false,
		capture_performance: false,
		// Scroll depth only decorates pageview and pageleave events, which AO
		// never sends. Measuring it adds a capture-phase scroll listener on the
		// window that reads the document's scroll size on every scroll of every
		// list in the app (chat, sidebar, menus).
		disable_scroll_properties: true,
		// Default off, including while flags load. Only the explicit replay flag
		// can start the recorder, in an official release build with analytics enabled.
		disable_session_recording: true,
		enable_recording_console_log: false,
		// Feature flags load (the SDK default) so experiments can target
		// installs. advanced_disable_flags is deliberately left out: an explicit
		// init value would override the set_config an in-session opt-out uses to
		// stop /flags (stopPostHogForOptOut). An opted-out launch never creates
		// the client. AO ships no surveys.
		disable_surveys: true,
		// The SDK otherwise stores the first URL and referrer as $initial_*
		// person properties and sends them in /flags, which before_send never
		// sees: the raw route would carry project and session identifiers.
		save_campaign_params: false,
		save_referrer: false,
		// AO owns the stable random installation ID. Memory-only SDK
		// persistence prevents legacy identified state from replacing it after
		// an upgrade; the AO-owned heartbeat and route reservations continue to
		// use window.localStorage independently.
		persistence: "memory",
		// Anonymous (no profile) until identifyCloudUser() runs on an AO Cloud
		// sign-in; only then does PostHog process a person.
		person_profiles: "identified_only",
		// The SDK flags a localhost page as an internal user, which turns person
		// processing on for every event; a dev build driving the real export path
		// would otherwise bill anonymous events as identified.
		internal_or_test_user_hostname: null,
		bootstrap: {
			distinctID: distinctId,
			isIdentifiedID: identified,
		},
		before_send: (event) => {
			if (!event) return event;
			// The kill switch also covers SDK-generated events ($autocapture,
			// $rageclick, $snapshot), not just the ones AO captures by hand.
			if (typeof event.event === "string" && isDeniedEvent(event.event)) return null;
			if (event.event === "$snapshot") return analyticsOptedOut ? null : sanitizeReplaySnapshot(event);
			if (event.event === "$autocapture" || event.event === "$rageclick") {
				// The SDK keeps a link's href even with attribute masking on, and a
				// PR or artifact link names private repos and paths. Drop it.
				delete event.properties.$external_click_url;
				// The structured form (the SDK default) carries it as attr__href.
				const elements: unknown = event.properties.$elements;
				if (Array.isArray(elements)) for (const element of elements) if (element && typeof element === "object") delete (element as Record<string, unknown>).attr__href;
				const chain = event.properties.$elements_chain;
				if (typeof chain === "string") event.properties.$elements_chain = chain.replace(/(?:attr__)?href="(?:[^"\\]|\\.)*"/g, "");
				// Attribute masking hides data-telemetry-id too. Autocapture runs
				// inside the DOM event, so the event being dispatched is the click.
				// ponytail: window.event is undefined inside shadow DOM, which AO
				// does not use; switch to a capture listener if that changes.
				const target = globalThis.event?.target;
				const id = target instanceof Element ? target.closest("[data-telemetry-id]")?.getAttribute("data-telemetry-id") : undefined;
				if (isUiControl(id)) event.properties.control_id = id;
				// The nearest marked UI area, so an unnamed click still says where.
				const surface = target instanceof Element ? target.closest("[data-telemetry-surface]")?.getAttribute("data-telemetry-surface") : undefined;
				if (isUiSurface(surface)) event.properties.surface = surface;
			}
			const safe = sanitizePostHogCaptureResult(event);
			return handOffExitFeedbackEvent(safe as unknown as Record<string, unknown>) ? null : safe;
		},
		session_recording: {
			sampleRate: 0.1,
			maskAllInputs: true,
			maskTextSelector: "*",
			// Replay has its own attribute policy, separate from autocapture.
			maskAllElementAttributes: true,
			recordHeaders: false,
			recordBody: false,
			recordCrossOriginIframes: false,
			// Canvas frames are pixels, so text masking cannot reach them, and the
			// terminal, PDF previews, device mirror and pairing QR codes all draw
			// into canvases. The SDK lets a PostHog project setting turn canvas
			// recording on unless the client pins it, so pin it off here.
			captureCanvas: { recordCanvas: false },
			maskCapturedNetworkRequestFn: (request) => {
				if (request.name) {
					request.name = sanitizeReplayRequestName(request.name);
				}
				return request;
			},
		},
	};
}

// Set by before_send when it hands an exit feedback event to main.
let exitFeedbackHandedOff = false;

/**
 * The exit feedback events are captured right before the app quits, where the
 * SDK's batch would die with the window. The SDK still builds each event
 * (identity, context, cleanup); main posts it and holds the quit until it is
 * delivered or 2 s pass. Serialized here, so the timestamp leaves as ISO text.
 */
export function handOffExitFeedbackEvent(event: Record<string, unknown>): boolean {
	if (typeof event.event !== "string" || !EXIT_FEEDBACK_EVENT_SET.has(event.event)) return false;
	try {
		aoBridge.telemetry.sendExitFeedbackEvent(JSON.parse(JSON.stringify(event)) as Record<string, unknown>);
		exitFeedbackHandedOff = true;
		return true;
	} catch {
		// Let the SDK try instead.
		return false;
	}
}

/**
 * Whether the exit feedback prompt may show: usage analytics on and none of its
 * events silenced by the kill switch. Waits at most 1 s for telemetry to start.
 */
export async function exitFeedbackAllowed(): Promise<boolean> {
	if (analyticsOptedOut) return false;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	const ready = await Promise.race([
		initTelemetry().catch(() => false),
		new Promise<boolean>((resolve) => {
			timeout = setTimeout(() => resolve(false), 1_000);
		}),
	]);
	clearTimeout(timeout);
	return ready && !analyticsOptedOut && !EXIT_FEEDBACK_EVENTS.some((event) => isDeniedEvent(event));
}

export async function initTelemetry(): Promise<boolean> {
	if (initPromise) return initPromise;
	const attempt = (async () => {
		if (!POSTHOG_KEY) return false;
		const bootstrap = await aoBridge.telemetry.getBootstrap();
		// Null means the supervisor withheld it: no key, no data dir, or an
		// unpackaged build that has not opted in. The client is never created.
		if (!bootstrap) return false;
		installId = bootstrap.installId;
		disabledEventMatchers = bootstrap.disabledEvents ?? [];
		const channel = releaseChannelFrom(await readUpdateSettingsForTelemetry());
		// The user may have opted out while the awaits above were pending; applyAnalyticsOptOut
		// could only set the flag then, so honor it before any client exists.
		if (analyticsOptedOut) return false;
		telemetryContext = buildTelemetryContext(bootstrap.appVersion, bootstrap.platform, channel, bootstrap.install, bootstrap.experimentCohort);
		installTimestampMs = bootstrap.installTimestampMs;
		if (bootstrap.daysSinceInstall !== undefined) telemetryContext.days_since_install = bootstrap.daysSinceInstall;
		if (bootstrap.lifetimeSessions !== undefined) telemetryContext.lifetime_sessions = bootstrap.lifetimeSessions;
		// The release this install started on; unlike app_version it does not
		// move on update. Same property and value the daemon stamps.
		if (bootstrap.firstAppVersion) telemetryContext.first_app_version = bootstrap.firstAppVersion;
		posthog = await loadPostHog();
		// Loading the SDK is asynchronous; an opt-out in that gap must prevent
		// both SDK initialization and the unconditional opt-in below.
		if (analyticsOptedOut) return false;
		// Boot as the signed-in Cloud user main verified against the daemon's
		// binding, unless this launch already learned of a sign-out or a
		// different account (the runtime can resolve while init is pending).
		const bootCloudId = bootstrap.cloudUserId && !(signInKnown && cloudUser?.id !== bootstrap.cloudUserId) ? bootstrap.cloudUserId : null;
		if (bootCloudId) {
			cloudUser ??= { id: bootCloudId, email: "" };
			signInKnown = true;
			identifiedId = bootCloudId;
		}
		posthog.init(POSTHOG_KEY, buildPostHogConfig(bootCloudId ?? bootstrap.distinctId, bootCloudId !== null));
		// A previous launch's opt-out is remembered by the SDK; the AO marker is the
		// source of truth and the bootstrap is only handed out when it is absent.
		posthog.opt_in_capturing({ captureEventName: false });
		posthogReady = true;
		bindSessionReplay(posthog, import.meta.env.VITE_AO_OFFICIAL_BUILD === "true", () => !analyticsOptedOut && !isDeniedEvent("$snapshot"));
		registerBaseProperties();
		void syncGithubLogin();
		if (bootstrap.lifetimeSessions === undefined) void syncLifetimeSessions();
		// Before the launch events (loaded, active), so they carry it too.
		void syncDaemonVersion(await initialDaemonVersion());
		// Typed renderer fault intake has its own main-owned policy gate. PostHog
		// product analytics are intentionally independent of that preference.
		void initSentry({
			release: bootstrap.appVersion,
			channel,
			platform: bootstrap.platform,
			distinctId: bootstrap.distinctId,
		});
		bindRendererErrorHandlers();
		const storage = telemetryStorage();
		if (bootstrap.daysSinceInstall === 0) void sendFirstOpen();
		startDailyActiveHeartbeat({
			storage,
			window,
			document,
			// Ride the batched request queue like every other renderer event
			// (loaded, route_viewed). An earlier `send_instantly: true` here
			// fired an immediate, un-retried send during init that never
			// reached PostHog in packaged builds, so renderer app-active
			// dropped to zero while batched events kept landing.
			capture: async (signal) => {
				if (isDeniedEvent("ao.app.active")) return true;
				const properties = await sanitizeRendererProperties("ao.app.active", {
					...(await heartbeatSessionStates()),
					channel: "renderer",
					project_click_opens_orchestrator: readProjectClickOpensOrchestrator(storage),
					archive_on_merge: archiveOnMergeSnapshot(),
				});
				if (signal.aborted || analyticsOptedOut || isDeniedEvent("ao.app.active")) return false;
				return Boolean(posthog.capture(postHogEventName("ao.app.active"), withTelemetryContext(properties)));
			},
		});
		if (!isDeniedEvent("ao.app.loaded")) {
			posthog.capture(
				postHogEventName("ao.app.loaded"),
				withTelemetryContext(
					await sanitizeRendererProperties("ao.app.loaded", {
						project_click_opens_orchestrator: readProjectClickOpensOrchestrator(storage),
					}),
				),
			);
		}
		// Launch timings are their own event, sent once the window is usable, so a
		// crash during that wait never costs ao.app.loaded. A reload has no start,
		// and an opt-out during the wait discards the measurement.
		const launchGeneration = optOutGeneration;
		const sendLaunchOnClose = (launch: Record<string, unknown>) => {
			if (launchGeneration === optOutGeneration) captureRendererEventOnUnload("ao.launches.timed", launch);
		};
		void takeLaunchStart()
			.then((start) => (start ? launchProperties(start, bootstrap.appVersion, sendLaunchOnClose) : undefined))
			.then((launch) => (launch && launchGeneration === optOutGeneration ? captureRendererEvent("ao.launches.timed", launch) : undefined))
			.catch(() => undefined);
		return true;
	})().catch(() => {
		// A thrown error is transient (the bridge not ready yet, or a hiccup in
		// posthog.init): drop the memoized promise so the next captured event
		// retries init rather than the whole session going dark after one bad
		// moment. A deliberate `return false` above (no key, not opted in) is
		// not an error and stays cached, so an intentionally-withheld client is
		// not retried forever.
		if (initPromise === attempt) initPromise = null;
		return false;
	});
	initPromise = attempt;
	return attempt;
}

/**
 * Acknowledges the renderer part of failure-reporting cleanup. Renderer fault
 * intake forwards directly through preload and owns no durable or retry queue;
 * PostHog product-analytics queues are deliberately outside this policy.
 */
export function clearRendererTelemetryQueues(): void {}

// Failure-reporting enablement is enforced in preload/main. It never opts the
// independent PostHog client in or out.
export function applyRendererTelemetryPolicy(_enabled: boolean): void {}

/**
 * Sends an onboarding or performance event from a `pagehide` listener. PostHog flushes its
 * queue from its own pagehide handler, registered at init and so before any
 * of ours; an event queued after it dies with the page. This path sanitizes
 * synchronously and sends at once with sendBeacon, which outlives the page.
 */
export function captureRendererEventOnUnload(event: string, properties?: Record<string, unknown>): boolean {
	const isPerformanceEvent = PERFORMANCE_EVENTS.has(event);
	if (analyticsOptedOut || !posthogReady || !(ONBOARDING_EVENTS.has(event) || isPerformanceEvent) || isDeniedEvent(event)) return false;
	const sanitizedProperties = isPerformanceEvent ? sanitizePerformanceProperties(event, properties) : sanitizeOnboardingProperties(event, properties);
	if (!reserveCapture(onboardingRateLimitKey(event, sanitizedProperties) ?? event)) return false;
	try {
		return Boolean(posthog.capture(postHogEventName(event), withTelemetryContext(sanitizedProperties), { send_instantly: true, transport: "sendBeacon" }));
	} catch {
		return false;
	}
}

export async function captureRendererEvent(event: string, properties?: Record<string, unknown>): Promise<boolean> {
	// An opted-out renderer must not touch rate-limit slots or the persisted
	// updater counts, which would otherwise be exported after an opt-in.
	if (analyticsOptedOut) return false;
	// Checked before the reservations so a silenced stream does not consume a
	// rate-limit slot on its way to being discarded, matching the daemon, where
	// the denylist sits outermost.
	if (isDeniedEvent(event)) return false;
	const sanitizedProperties = await sanitizeRendererProperties(event, properties);
	if (LOG_ONLY_EVENTS.has(event)) {
		console.info(`[telemetry] ${event}`, sanitizedProperties);
		return true;
	}
	if (event === "ao.routes.viewed") {
		const surface = typeof sanitizedProperties.surface === "string" ? sanitizedProperties.surface : "other";
		if (!reserveRouteViewCapture(telemetryStorage(), surface)) return false;
	} else if (DAILY_SLOT_EVENTS.has(event)) {
		if (!reserveWindow(dayWindows, event, Date.now(), DAY_MS, EVENTS_PER_NAME_PER_DAY)) return false;
	} else if (event === NOTIFICATION_SEND_EVENT) {
		if (!reserveWindow(dayWindows, event, Date.now(), DAY_MS, NOTIFICATION_SENDS_PER_DAY)) return false;
	} else if (event !== "ao.updates.failed" && !reserveCapture(onboardingRateLimitKey(event, sanitizedProperties) ?? event)) {
		return false;
	}
	if (!(await initTelemetry()) || analyticsOptedOut) return false;
	const storage = telemetryStorage();
	let releaseUpdateFailureClaim: (() => void) | undefined;
	if (event === "ao.updates.failed") {
		if (!reserveCapture(event)) return false;
		if (storage) {
			const decision = claimUpdateFailure(storage, sanitizedProperties, Date.now());
			if (!decision.emit) return false;
			// A rollback after an opt-out would restore the counts the opt-out discarded.
			releaseUpdateFailureClaim = () => {
				if (!analyticsOptedOut) decision.rollback();
			};
			const dailyName = "ao.usage.update_failures_daily";
			for (const daily of decision.dailies ?? []) {
				if (isDeniedEvent(dailyName)) continue;
				if (!reserveCapture(dailyName)) {
					releaseUpdateFailureClaim();
					return false;
				}
				let sent = false;
				try {
					sent = Boolean(posthog.capture(dailyName, withTelemetryContext(await sanitizeRendererProperties(dailyName, daily))));
				} catch {
					sent = false;
				}
				if (!sent) {
					releaseUpdateFailureClaim();
					return false;
				}
				if (typeof daily.day === "string") decision.ackDaily(daily.day);
			}
			if (!decision.streak) return true;
		}
	}
	if (storage && event === "ao.updates.downloaded") clearUpdateFailures(storage, sanitizedProperties.to_version);
	const safeProperties = withTelemetryContext(sanitizedProperties);
	let captured = false;
	try {
		exitFeedbackHandedOff = false;
		captured = Boolean(posthog.capture(postHogEventName(event), safeProperties)) || exitFeedbackHandedOff;
		if (captured && LIFETIME_SESSION_REFRESH_EVENTS.has(event)) void refreshLifetimeSessions();
		return captured;
	} finally {
		if (!captured && releaseUpdateFailureClaim) releaseUpdateFailureClaim();
	}
}

export async function captureRendererException(error: unknown, properties?: Record<string, unknown>, event?: ErrorEvent): Promise<void> {
	if (!reserveException(error)) return;
	try {
		await initTelemetry();
	} catch {
		// The main-owned Sentry gate can still accept a crash when analytics cannot initialize.
	}
	if (isDeniedEvent("$exception")) return;
	// The main-owned policy gate decides whether this reaches Sentry, and
	// Electron main samples and budgets it per install on the final scrubbed
	// fingerprint. Renderer exceptions no longer enter the PostHog path.
	const source = typeof properties?.source === "string" ? properties.source : undefined;
	captureExceptionToSentry(error, {
		category: source === "react-error-boundary" || source === "route-error" ? "render_crash"
			: source === "window-error" || source === "script-load" ? "renderer_exception"
			: source === "unhandledrejection" ? "renderer_rejection" : undefined,
		code: source === "window-error" ? "WINDOW_ERROR"
			: source === "script-load" ? "RENDERER_SCRIPT_LOAD_FAILED"
			: source === "unhandledrejection" ? "UNHANDLED_REJECTION" : undefined,
		operation: typeof properties?.operation === "string" ? properties.operation : undefined,
		queryKeyHash: typeof properties?.query_key_hash === "string" ? properties.query_key_hash : undefined,
		unhandled: properties?.unhandled === true,
	}, event);
}

export async function addRendererExceptionStep(message: string, properties?: Record<string, unknown>): Promise<void> {
	if (!(await initTelemetry())) return;
	const safeProperties = withTelemetryContext(await sanitizeRendererContextProperties(properties));
	posthog.addExceptionStep(message, safeProperties);
}

export { routeSurface };

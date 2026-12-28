import type { HostId } from "./hosts";
import { ASIDE_REPLY, MENTIONED } from "./cloud-notifications";
import type { NotificationFilters } from "../../shared/ui-locale";

/**
 * The kinds Manage notifications offers, in the order it lists them. Each
 * groups the wire types that mean the same thing to the person, across the
 * three places the bell reads from:
 *
 * - The daemon, local or remote (`backend/internal/domain/notification.go`).
 * - AO Cloud agent events (needs input, completed, failed), its pull
 *   request and merge request rows, and its automation runs, whose `type`
 *   is a free string.
 *
 * A type no kind names falls under "other", so a kind added later still
 * notifies until the person turns "other" off. Only types something sends
 * get a kind: a switch that gates nothing would read as broken.
 */
export const NOTIFICATION_KINDS = [
	{ id: "needs_input", types: ["needs_input"] },
	{ id: "agent_completed", types: ["agent_completed"] },
	{ id: "turn_finished", types: ["turn_finished"] },
	{ id: "agent_failed", types: ["agent_failed"] },
	{ id: "pr_opened", types: ["pr_opened"] },
	{ id: "review_completed", types: ["review_completed"] },
	{ id: "review_changes", types: ["review_changes_requested", "review_feedback"] },
	{ id: "ready_to_merge", types: ["ready_to_merge"] },
	{ id: "merge_requests", types: ["merge_requested", "merge_request_merged", "merge_request_rejected"] },
	{ id: "pr_merged", types: ["pr_merged"] },
	{ id: "pr_closed", types: ["pr_closed_unmerged"] },
	{ id: "automations", types: ["automation_run_completed", "automation_run_failed", "automation_run_skipped"] },
	{ id: "sharing", types: ["share_left", "share_reinvited", "write_access_requested", "write_access_approved", "write_access_declined"] },
	{ id: "other", types: [] },
] as const satisfies readonly { id: string; types: readonly string[] }[];

export type NotificationKindId = (typeof NOTIFICATION_KINDS)[number]["id"];

/**
 * Kinds only the Notifications revamp sends. Without it they count as muted,
 * so their rows stay out of the bell, its badge, popups and the OS.
 */
export const REVAMP_NOTIFICATION_KINDS: readonly NotificationKindId[] = ["turn_finished"];

/** The preferences in effect: the saved ones, with the revamp's kinds muted while it is off. */
export function withRevampKinds(preferences: NotificationPreferences, revamp: boolean): NotificationPreferences {
	const missing = revamp ? [] : REVAMP_NOTIFICATION_KINDS.filter((kind) => !preferences.filters.mutedKinds.includes(kind));
	if (missing.length === 0) return preferences;
	return { ...preferences, filters: { ...preferences.filters, mutedKinds: [...preferences.filters.mutedKinds, ...missing] } };
}

const KIND_BY_TYPE = new Map<string, NotificationKindId>(
	NOTIFICATION_KINDS.flatMap((kind) => kind.types.map((type) => [type, kind.id] as const)),
);

export function notificationKind(type: string): NotificationKindId {
	return KIND_BY_TYPE.get(type) ?? "other";
}

/**
 * Mentions and comment (aside) replies have their own switches, which AO Cloud
 * keeps for every device and the phone (Settings > Notifications). No kind
 * here covers them, so muting "other" cannot hide one those switches let
 * through: only the Notifications switch and the Cloud machine apply.
 * Orchestrator messages likewise have switches the daemon keeps.
 */
const OWN_SWITCH_TYPES: ReadonlySet<string> = new Set([MENTIONED, ASIDE_REPLY, "orchestrator_message"]);

const SHOWN_IN_SESSION_TYPES: ReadonlySet<string> = new Set(["needs_input", "turn_finished", "orchestrator_message"]);

/** Whether the session itself shows what this type announces, so one on screen needs no alert. */
export function isShownInSession(type: string): boolean {
	return SHOWN_IN_SESSION_TYPES.has(type);
}

/** Where a notification came from: this machine, AO Cloud, or a remote machine. */
export type NotificationSource = "local" | "cloud" | `remote:${string}`;

export function remoteNotificationSource(hostId: HostId): NotificationSource {
	return `remote:${hostId}`;
}

export type NotificationPreferences = {
	enabled: boolean;
	filters: NotificationFilters;
};

/** Whether a notification reaches the bell, its badge, and the OS. */
export function isNotificationAllowed(
	preferences: NotificationPreferences,
	type: string,
	source: NotificationSource,
): boolean {
	if (!isSourceAllowed(preferences, source)) return false;
	if (OWN_SWITCH_TYPES.has(type)) return true;
	return !preferences.filters.mutedKinds.includes(notificationKind(type));
}

/**
 * Whether anything from this source may notify at all. For announcements that
 * are not bell rows and have no kind, such as a share arriving from Cloud.
 */
export function isSourceAllowed(preferences: NotificationPreferences, source: NotificationSource): boolean {
	return preferences.enabled && !preferences.filters.mutedSources.includes(source);
}

/** Whether every notification is allowed, so counts can come straight from the servers. */
export function allowsEveryNotification(preferences: NotificationPreferences): boolean {
	return (
		preferences.enabled &&
		preferences.filters.mutedKinds.length === 0 &&
		preferences.filters.mutedSources.length === 0
	);
}

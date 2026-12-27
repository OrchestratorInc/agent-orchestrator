/**
 * Notification kinds: the groups of notification types a person mutes, shared
 * by the desktop's Settings › Notifications and the phone's push settings, so
 * a kind means the same thing everywhere.
 *
 * Types come from the daemon (`backend/internal/domain/notification.go`, whose
 * `NotificationType.Kind()` uses these ids) and from AO Cloud. A type no kind
 * names is "other", so a type added later still notifies until "other" is
 * muted.
 */
export const NOTIFICATION_KINDS = [
	{ id: "needs_input", label: "Agent needs you", types: ["needs_input"], fromMachines: true },
	{ id: "agent_completed", label: "Agent finished", types: ["agent_completed"], fromMachines: false },
	{ id: "turn_finished", label: "Replies", types: ["turn_finished"], fromMachines: true },
	{ id: "agent_failed", label: "Agent stopped with an error", types: ["agent_failed"], fromMachines: false },
	{ id: "pr_opened", label: "Pull request opened", types: ["pr_opened"], fromMachines: false },
	{ id: "review_completed", label: "Review complete", types: ["review_completed"], fromMachines: true },
	{ id: "review_changes", label: "Changes requested", types: ["review_changes_requested", "review_feedback"], fromMachines: true },
	{ id: "ready_to_merge", label: "Ready to merge", types: ["ready_to_merge"], fromMachines: true },
	{ id: "merge_requests", label: "Merge requests", types: ["merge_requested", "merge_request_merged", "merge_request_rejected"], fromMachines: false },
	{ id: "pr_merged", label: "Pull request merged", types: ["pr_merged"], fromMachines: true },
	{ id: "pr_closed", label: "Pull request closed", types: ["pr_closed_unmerged"], fromMachines: true },
	{ id: "automations", label: "Automations", types: ["automation_run_completed", "automation_run_failed", "automation_run_skipped"], fromMachines: false },
	{ id: "other", label: "Everything else", types: [], fromMachines: true },
] as const satisfies readonly { id: string; label: string; types: readonly string[]; fromMachines: boolean }[];

export type NotificationKindId = (typeof NOTIFICATION_KINDS)[number]["id"];

type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
type MachineNotificationKind = Extract<NotificationKind, { fromMachines: true }>;
export type MachineNotificationKindId = MachineNotificationKind["id"];

/** The kinds a paired machine's daemon sends; the rest come only from AO Cloud. */
export const MACHINE_NOTIFICATION_KINDS = NOTIFICATION_KINDS.filter(
	(kind): kind is MachineNotificationKind => kind.fromMachines,
);

const KIND_BY_TYPE = new Map<string, NotificationKindId>(
	NOTIFICATION_KINDS.flatMap((kind) => kind.types.map((type) => [type, kind.id] as const)),
);

/** The kind a notification type is muted under. */
export function notificationKind(type: string): NotificationKindId {
	return KIND_BY_TYPE.get(type) ?? "other";
}

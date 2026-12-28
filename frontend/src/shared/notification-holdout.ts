// Notification holdout, mirroring backend/internal/notifytelemetry: installs
// whose experiment_cohort (0-99) is in the held-out range do not get the OS
// notification for a type whose holdout is on. In-app rows are never held out.
// Change both sides together.

export const NOTIFICATION_HOLDOUT_COHORT_MIN = 0;
export const NOTIFICATION_HOLDOUT_COHORT_MAX = 9;

/** Types whose holdout is on. Every type is off. */
export const NOTIFICATION_HOLDOUT_TYPES: ReadonlySet<string> = new Set<string>();

export function notificationHeldOut(type: string | undefined, cohort: number | undefined, types: ReadonlySet<string> = NOTIFICATION_HOLDOUT_TYPES): boolean {
	return type !== undefined && cohort !== undefined && types.has(type) && cohort >= NOTIFICATION_HOLDOUT_COHORT_MIN && cohort <= NOTIFICATION_HOLDOUT_COHORT_MAX;
}

/** What the main process did with a notification, for ao.notifications.sent. */
export type NotificationShowResult = { toasted: boolean; heldOut: boolean };

// The join keys mobile.app.notification_opened shares with the daemon's
// ao.notifications.sent (channel mobile_push): the notification type, the
// SHA-256 of the notification ID (never the ID) and the time since it arrived.
// Kept free of React Native imports so it is unit-testable; the hash function
// is passed in (expo-crypto in the app).

/** backend/internal/domain/notification.go. */
export const NOTIFICATION_TYPES = [
	"needs_input",
	"ready_to_merge",
	"pr_merged",
	"pr_closed_unmerged",
	"review_completed",
	"review_changes_requested",
	"browser_approval",
] as const;

export async function notificationOpenedProperties(
	input: { type?: string; notificationId?: string; deliveredAt?: number; nowMs: number },
	sha256Hex: (value: string) => Promise<string>,
): Promise<Record<string, unknown>> {
	const out: Record<string, unknown> = { channel: "mobile_push" };
	if (input.type) out.type = input.type;
	if (input.notificationId) {
		try {
			out.notification_id_hash = (await sha256Hex(input.notificationId)).toLowerCase();
		} catch {
			// No hash rather than the raw ID.
		}
	}
	if (typeof input.deliveredAt === "number" && Number.isFinite(input.deliveredAt) && input.deliveredAt > 0) {
		// Expo reports milliseconds; a value in seconds is scaled up.
		const deliveredMs = input.deliveredAt < 1e12 ? input.deliveredAt * 1000 : input.deliveredAt;
		out.ms_since_sent = Math.max(0, Math.round(input.nowMs - deliveredMs));
	}
	return out;
}

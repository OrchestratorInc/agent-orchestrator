// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	NOTIFICATION_KINDS,
	allowsEveryNotification,
	isNotificationAllowed,
	isSourceAllowed,
	notificationKind,
	remoteNotificationSource,
	withRevampKinds,
	type NotificationPreferences,
} from "./notification-preferences";

const everything: NotificationPreferences = { enabled: true, filters: { mutedKinds: [], mutedSources: [] } };

describe("notification preferences", () => {
	it("files every type the daemon and AO Cloud send under one kind", () => {
		expect(
			Object.fromEntries(
				[
					"needs_input",
					"ready_to_merge",
					"pr_merged",
					"pr_closed_unmerged",
					"review_completed",
					"review_changes_requested",
					"review_feedback",
					"agent_completed",
					"turn_finished",
					"agent_failed",
					"pr_opened",
					"merge_requested",
					"merge_request_merged",
					"merge_request_rejected",
					"automation_run_completed",
					"automation_run_failed",
					"automation_run_skipped",
					"share_left",
					"share_reinvited",
				].map((type) => [type, notificationKind(type)]),
			),
		).toEqual({
			needs_input: "needs_input",
			ready_to_merge: "ready_to_merge",
			pr_merged: "pr_merged",
			pr_closed_unmerged: "pr_closed",
			review_completed: "review_completed",
			review_changes_requested: "review_changes",
			review_feedback: "review_changes",
			agent_completed: "agent_completed",
			turn_finished: "turn_finished",
			agent_failed: "agent_failed",
			pr_opened: "pr_opened",
			merge_requested: "merge_requests",
			merge_request_merged: "merge_requests",
			merge_request_rejected: "merge_requests",
			automation_run_completed: "automations",
			automation_run_failed: "automations",
			automation_run_skipped: "automations",
			share_left: "sharing",
			share_reinvited: "sharing",
		});
	});

	it("files a type nobody named yet under other", () => {
		expect(notificationKind("brand_new_type")).toBe("other");
		expect(NOTIFICATION_KINDS.at(-1)?.id).toBe("other");
	});

	it("offers no kind that nothing sends", () => {
		// No daemon or AO Cloud notification has the type ci_failed (a session
		// status, not a notification), so a "CI failed" switch would gate nothing.
		expect(NOTIFICATION_KINDS.map((kind) => kind.id)).not.toContain("ci_failed");
		for (const kind of NOTIFICATION_KINDS) {
			if (kind.id !== "other") expect(kind.types.length, kind.id).toBeGreaterThan(0);
		}
	});

	it("leaves mentions and comment replies to their own switches, under the Notifications switch and the Cloud machine", () => {
		const everythingElseOff: NotificationPreferences = { enabled: true, filters: { mutedKinds: ["other"], mutedSources: [] } };
		expect(isNotificationAllowed(everythingElseOff, "mentioned", "cloud")).toBe(true);
		expect(isNotificationAllowed(everythingElseOff, "aside_reply", "cloud")).toBe(true);
		expect(isNotificationAllowed(everythingElseOff, "brand_new_type", "cloud")).toBe(false);
		expect(isNotificationAllowed({ enabled: true, filters: { mutedKinds: [], mutedSources: ["cloud"] } }, "mentioned", "cloud")).toBe(false);
		expect(isNotificationAllowed({ ...everything, enabled: false }, "aside_reply", "cloud")).toBe(false);
	});

	it("gates kindless announcements by source alone", () => {
		expect(isSourceAllowed(everything, "cloud")).toBe(true);
		expect(isSourceAllowed({ enabled: true, filters: { mutedKinds: ["other"], mutedSources: [] } }, "cloud")).toBe(true);
		expect(isSourceAllowed({ enabled: true, filters: { mutedKinds: [], mutedSources: ["cloud"] } }, "cloud")).toBe(false);
		expect(isSourceAllowed({ ...everything, enabled: false }, "cloud")).toBe(false);
	});

	it("allows everything until something is turned off", () => {
		expect(allowsEveryNotification(everything)).toBe(true);
		expect(isNotificationAllowed(everything, "needs_input", "local")).toBe(true);
		expect(isNotificationAllowed(everything, "brand_new_type", remoteNotificationSource("host-a"))).toBe(true);
	});

	it("ignores muted kinds and machines, and everything while notifications are off", () => {
		const preferences: NotificationPreferences = {
			enabled: true,
			filters: { mutedKinds: ["pr_merged", "other"], mutedSources: ["remote:host-a"] },
		};
		expect(allowsEveryNotification(preferences)).toBe(false);
		expect(isNotificationAllowed(preferences, "pr_merged", "cloud")).toBe(false);
		expect(isNotificationAllowed(preferences, "brand_new_type", "cloud")).toBe(false);
		// The daemon keeps its own switches for orchestrator messages.
		expect(isNotificationAllowed(preferences, "orchestrator_message", "local")).toBe(true);
		expect(isNotificationAllowed(preferences, "orchestrator_message", "remote:host-a")).toBe(false);
		expect(isNotificationAllowed(preferences, "needs_input", "remote:host-a")).toBe(false);
		expect(isNotificationAllowed(preferences, "needs_input", "remote:host-b")).toBe(true);
		expect(isNotificationAllowed({ ...everything, enabled: false }, "needs_input", "local")).toBe(false);
		expect(allowsEveryNotification({ ...everything, enabled: false })).toBe(false);
	});

	it("keeps a session's replies out while the Notifications revamp is off", () => {
		const off = withRevampKinds(everything, false);
		expect(isNotificationAllowed(off, "turn_finished", "local")).toBe(false);
		expect(isNotificationAllowed(off, "needs_input", "local")).toBe(true);
		// Counts then subtract the hidden rows instead of trusting the servers' totals.
		expect(allowsEveryNotification(off)).toBe(false);
		expect(withRevampKinds(everything, true)).toBe(everything);
		const muted: NotificationPreferences = { enabled: true, filters: { mutedKinds: ["turn_finished"], mutedSources: [] } };
		expect(withRevampKinds(muted, false)).toBe(muted);
		expect(isNotificationAllowed(withRevampKinds(muted, true), "turn_finished", "local")).toBe(false);
	});
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { MACHINE_NOTIFICATION_KINDS, notificationKind } from "../../shared/notifications/kinds";

const storage = vi.hoisted(() => ({
	items: new Map<string, string>(),
	gate: undefined as Promise<void> | undefined,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => {
		await storage.gate;
		return storage.items.get(key) ?? null;
	},
	setItem: async (key: string, value: string) => { storage.items.set(key, value); },
} }));

// The module keeps the choice for the life of the app, so each case loads a fresh copy.
async function freshStore() {
	vi.resetModules();
	return import("./notificationPreferences");
}

beforeEach(() => {
	storage.items.clear();
	storage.gate = undefined;
});

describe("notification preferences", () => {
	it("mutes nothing until the person chooses", async () => {
		const store = await freshStore();
		await store.loadNotificationPreferences();
		expect(store.pushNotificationsFor(store.notificationPreferences(), "h_a")).toEqual({ enabled: true, mutedKinds: [] });
	});

	it("tells each machine its part: a muted machine gets nothing, the others every kind not muted", async () => {
		const store = await freshStore();
		await store.loadNotificationPreferences();
		store.setKindMuted("pr_merged", true);
		store.setHostMuted("h_a", true);
		const prefs = store.notificationPreferences();
		expect(store.pushNotificationsFor(prefs, "h_a")).toEqual({ enabled: false, mutedKinds: [] });
		expect(store.pushNotificationsFor(prefs, "h_b")).toEqual({ enabled: true, mutedKinds: ["pr_merged"] });
		store.setHostMuted("h_a", false);
		expect(store.pushNotificationsFor(store.notificationPreferences(), "h_a")).toEqual({ enabled: true, mutedKinds: ["pr_merged"] });
	});

	it("keeps the choice across launches", async () => {
		const first = await freshStore();
		await first.loadNotificationPreferences();
		first.setKindMuted("other", true);
		first.setHostMuted("orchestrator-cloud", true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const next = await freshStore();
		await next.loadNotificationPreferences();
		expect(next.notificationPreferences()).toEqual({ mutedKinds: ["other"], mutedHosts: ["orchestrator-cloud"] });
	});

	it("adds a change made while loading to the saved choice", async () => {
		storage.items.set("ao.notificationPreferences", JSON.stringify({ mutedKinds: ["pr_closed"], mutedHosts: [] }));
		let open!: () => void;
		storage.gate = new Promise((resolve) => { open = resolve; });
		const store = await freshStore();
		const loading = store.loadNotificationPreferences();
		store.setKindMuted("needs_input", true);
		open();
		await loading;
		expect(store.notificationPreferences().mutedKinds).toEqual(["pr_closed", "needs_input"]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(JSON.parse(storage.items.get("ao.notificationPreferences")!)).toEqual({ mutedKinds: ["pr_closed", "needs_input"], mutedHosts: [] });
	});

	it("lets a change made while loading undo part of the saved choice", async () => {
		storage.items.set("ao.notificationPreferences", JSON.stringify({ mutedKinds: ["pr_closed"], mutedHosts: ["h_a"] }));
		let open!: () => void;
		storage.gate = new Promise((resolve) => { open = resolve; });
		const store = await freshStore();
		const loading = store.loadNotificationPreferences();
		store.setHostMuted("h_a", true);
		store.setHostMuted("h_a", false);
		open();
		await loading;
		expect(store.notificationPreferences()).toEqual({ mutedKinds: ["pr_closed"], mutedHosts: [] });
	});

	it("reads anything unreadable as nothing muted", async () => {
		const store = await freshStore();
		expect(store.parseNotificationPreferences("not json")).toEqual({ mutedKinds: [], mutedHosts: [] });
		expect(store.parseNotificationPreferences(JSON.stringify({ mutedKinds: [1], mutedHosts: [] }))).toEqual({ mutedKinds: [], mutedHosts: [] });
	});

	it("tells listeners about a change", async () => {
		const store = await freshStore();
		const listener = vi.fn();
		store.subscribeNotificationPreferences(listener);
		store.setKindMuted("pr_merged", true);
		store.setKindMuted("pr_merged", true);
		expect(listener).toHaveBeenCalledTimes(1);
	});
});

describe("notification kinds", () => {
	it("groups the daemon's and Cloud's types the way the desktop does", () => {
		expect(notificationKind("review_changes_requested")).toBe("review_changes");
		expect(notificationKind("review_feedback")).toBe("review_changes");
		expect(notificationKind("pr_closed_unmerged")).toBe("pr_closed");
		expect(notificationKind("browser_approval")).toBe("needs_input");
		expect(notificationKind("added_later")).toBe("other");
	});

	it("offers on the phone only the kinds a machine sends", () => {
		expect(MACHINE_NOTIFICATION_KINDS.map((kind) => kind.id)).toEqual([
			"needs_input", "review_completed", "review_changes", "ready_to_merge", "pr_merged", "pr_closed", "other",
		]);
	});
});

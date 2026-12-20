import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { useUiStore } from "../../stores/ui-store";
import { cloudMeQueryKey } from "../cloud-offering";
import { freeCloudRefused, resetFreeCloudForTest } from "../cloud-free";
import { takeUpgradeSource } from "../cloud-telemetry";
import { queryClient } from "../query-client";
import { createCloudCpClient } from "./client";
import { cloudCpFetch, handlePlanRefusal, openUpgradeAfterPlanRefusal } from "./renderer-client";

function seedBillingMode(billingMode: "self_serve" | "contract" | "off") {
	queryClient.setQueryData([...cloudMeQueryKey, "https://cp.test", "user-1"], {
		user: { id: "user-1" },
		organizations: [],
		offering: { providers: ["freestyle"], defaultProvider: "freestyle", billingMode, kind: "b2c", features: [] },
	});
}

describe("openUpgradeAfterPlanRefusal", () => {
	let now = 1_000_000_000;
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		queryClient.clear();
		useUiStore.setState({ settingsModal: null, globalToasts: [] });
		// Each case starts past the previous one's cooldown.
		now += 10 * 60_000;
	});

	it("opens Upgrade for a self-serve org", () => {
		seedBillingMode("self_serve");
		expect(openUpgradeAfterPlanRefusal(now)).toBe(true);
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "billing" });
	});

	it("shows a neutral contact-your-admin notice to a contract org", () => {
		seedBillingMode("contract");
		expect(openUpgradeAfterPlanRefusal(now)).toBe(true);
		expect(useUiStore.getState().settingsModal).toBeNull();
		expect(useUiStore.getState().globalToasts.at(-1)).toMatchObject({
			title: "Plan limit reached",
			body: "Contact your organization's admin to raise it.",
		});
	});

	it("never opens Upgrade before the billing mode is known", () => {
		expect(openUpgradeAfterPlanRefusal(now)).toBe(true);
		expect(useUiStore.getState().settingsModal).toBeNull();
	});
});

describe("handlePlanRefusal", () => {
	let now = 5_000_000_000;
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		queryClient.clear();
		resetFreeCloudForTest();
		takeUpgradeSource();
		useUiStore.setState({ settingsModal: null, globalToasts: [] });
		now += 10 * 60_000;
	});

	it("keeps Settings closed when the free hour is used, and marks the session the call named", () => {
		seedBillingMode("self_serve");
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		handlePlanRefusal("FREE_CLOUD_USED", { method: "POST", path: "/orgs/org-1/sessions/session-1/resume" }, now);
		expect(useUiStore.getState().settingsModal).toBeNull();
		expect(useUiStore.getState().globalToasts).toEqual([]);
		expect(freeCloudRefused("org-1", "session-1", now)).toBe(true);
		// Every surface reads the allowance and the session's pause again.
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-billing"] });
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-sessions"] });
		invalidate.mockRestore();
	});

	it("does not spend the Upgrade cooldown on the free hour", () => {
		seedBillingMode("self_serve");
		handlePlanRefusal("FREE_CLOUD_USED", { method: "POST", path: "/orgs/org-1/sessions" }, now);
		handlePlanRefusal("PLAN_REQUIRED", { method: "POST", path: "/orgs/org-1/sessions" }, now + 1);
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "billing" });
	});

	it("opens Upgrade for a plan refusal and records where it came from", () => {
		seedBillingMode("self_serve");
		handlePlanRefusal("PLAN_REQUIRED", { method: "POST", path: "/orgs/org-1/sessions" }, now);
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "billing" });
		expect(takeUpgradeSource(now)).toBe("plan_refusal");
	});

	it("records a limit refusal apart from a plan refusal", () => {
		seedBillingMode("self_serve");
		handlePlanRefusal("WORKER_SLOTS_FULL", { method: "POST", path: "/orgs/org-1/sessions/session-1/resume" }, now);
		expect(takeUpgradeSource(now)).toBe("limit_refusal");
		expect(freeCloudRefused("org-1", "session-1", now)).toBe(false);
	});
});

describe("cloudCpFetch", () => {
	// The main process cannot be told to stop, but the caller stops waiting
	// when its signal fires, as with fetch.
	it("gives up when the caller's signal fires", async () => {
		const w = window as unknown as { ao?: { cloudCp?: { request: () => Promise<never> } } };
		const before = w.ao;
		w.ao = { ...before, cloudCp: { request: () => new Promise<never>(() => undefined) } };
		try {
			const controller = new AbortController();
			const pending = cloudCpFetch("https://cp.test/api/cloud/v1/me/hosts", { signal: controller.signal });
			controller.abort(new Error("timed out"));
			await expect(pending).rejects.toThrow("timed out");
		} finally {
			w.ao = before;
		}
	});

	it("sends nothing for a caller already aborted", async () => {
		const w = window as unknown as { ao?: { cloudCp?: { request: () => Promise<never> } } };
		const before = w.ao;
		const request = vi.fn(() => new Promise<never>(() => undefined));
		w.ao = { ...before, cloudCp: { request } };
		try {
			const pending = cloudCpFetch("https://cp.test/api/cloud/v1/me/hosts", { method: "DELETE", signal: AbortSignal.abort(new Error("gone")) });
			await expect(pending).rejects.toThrow("gone");
			expect(request).not.toHaveBeenCalled();
		} finally {
			w.ao = before;
		}
	});

	it("carries a 304's time-only change to the client through the main process", async () => {
		const w = window as unknown as { ao?: { cloudCp?: { request: (init: { headers?: Record<string, string> }) => Promise<unknown> } } };
		const before = w.ao;
		const request = vi.fn(async () => ({ status: 304, headers: { etag: 'W/"v7"', "x-ao-list-changes-in": "30" }, body: "" }));
		w.ao = { ...before, cloudCp: { request } };
		try {
			const client = createCloudCpClient({ baseUrl: "https://cp.test", getToken: async () => "token", fetchImpl: cloudCpFetch });
			await expect(client.listSessionsIfChanged("o", { limit: 100 }, { etag: 'W/"v7"' })).resolves.toEqual({ notModified: true, etag: 'W/"v7"', listChangesInSeconds: 30 });
		} finally {
			w.ao = before;
		}
	});

	it("carries a 304's ETag and poll hint to the client, which reports the list unchanged", async () => {
		const w = window as unknown as { ao?: { cloudCp?: { request: (init: { headers?: Record<string, string> }) => Promise<unknown> } } };
		const before = w.ao;
		const request = vi.fn(async () => ({ status: 304, headers: { etag: 'W/"v7"', "x-ao-poll-interval": "90" }, body: "" }));
		w.ao = { ...before, cloudCp: { request } };
		try {
			const client = createCloudCpClient({ baseUrl: "https://cp.test", getToken: async () => "token", fetchImpl: cloudCpFetch });
			await expect(client.listSessionsIfChanged("o", { limit: 100 }, { etag: 'W/"v7"' })).resolves.toEqual({ notModified: true, etag: 'W/"v7"', pollIntervalSeconds: 90 });
			expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: "/api/cloud/v1/orgs/o/sessions?limit=100", headers: expect.objectContaining({ "if-none-match": 'W/"v7"' }) }));
		} finally {
			w.ao = before;
		}
	});
});

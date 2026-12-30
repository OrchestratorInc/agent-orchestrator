import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { useUiStore } from "../../stores/ui-store";
import { cloudBillingSummaryKey, cloudMeQueryKey } from "../cloud-offering";
import { freeCloudRefused, resetFreeCloudForTest } from "../cloud-free";
import { takeUpgradeSource } from "../cloud-telemetry";
import { queryClient } from "../query-client";
import { cloudCpFetch, createRendererCloudCpClient, handlePlanRefusal, openUpgradeAfterPlanRefusal } from "./renderer-client";

vi.mock("../cloud-session", () => ({ signedInCloudUserId: () => "user-1" }));

function seedActiveOrg() {
	queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cp.test" });
	queryClient.setQueryData(["cloud-org", "https://cp.test", "user-1"], { id: "org-1" });
}

function seedBillingMode(billingMode: "self_serve" | "contract" | "off") {
	seedActiveOrg();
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

	it("opens Upgrade for the current self-serve org after switching users on an older server", () => {
		seedActiveOrg();
		queryClient.setQueryData(cloudBillingSummaryKey("https://cp.test", "old-user", "org-1"), { billingMode: "contract" });
		queryClient.setQueryData(cloudBillingSummaryKey("https://cp.test", "user-1", "org-1"), { billingMode: "self_serve" });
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

	it.each(["/orgs/org-1/sessions", "/sessions"])("uses the signed-in user's offering for %s while the org is loading", (path) => {
		queryClient.setQueryData([...cloudMeQueryKey, "https://cp.test", "old-user"], { offering: { billingMode: "contract" } });
		seedBillingMode("self_serve");
		queryClient.removeQueries({ queryKey: ["cloud-org"] });
		handlePlanRefusal("PLAN_REQUIRED", { method: "POST", path }, now);
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "billing" });
		expect(takeUpgradeSource(now)).toBe("plan_refusal");
	});

	it("uses the requested org's offering while the active org is loading", () => {
		queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cp.test" });
		queryClient.setQueryData([...cloudMeQueryKey, "https://cp.test", "user-1"], {
			organizations: [
				{ id: "other", offering: { billingMode: "contract" } },
				{ id: "org-1", offering: { billingMode: "self_serve" } },
			],
		});
		handlePlanRefusal("PLAN_REQUIRED", { method: "POST", path: "/orgs/org-1/sessions" }, now);
		expect(useUiStore.getState().settingsModal).toMatchObject({ section: "billing" });
	});

	it("uses only the requested org's legacy summary while the active org is loading", () => {
		queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cp.test" });
		queryClient.setQueryData(cloudBillingSummaryKey("https://cp.test", "user-1", "other"), { billingMode: "contract" });
		queryClient.setQueryData(cloudBillingSummaryKey("https://cp.test", "user-1", "org-1"), { billingMode: "self_serve" });
		handlePlanRefusal("PLAN_REQUIRED", { method: "POST", path: "/orgs/org-1/sessions" }, now);
		expect(useUiStore.getState().settingsModal).toMatchObject({ section: "billing" });
	});

	it("keeps the active org when a refusal arrives for a different org", () => {
		seedActiveOrg();
		queryClient.setQueryData(cloudBillingSummaryKey("https://cp.test", "user-1", "org-1"), { billingMode: "contract" });
		queryClient.setQueryData(cloudBillingSummaryKey("https://cp.test", "user-1", "other"), { billingMode: "self_serve" });
		handlePlanRefusal("PLAN_REQUIRED", { method: "POST", path: "/orgs/other/sessions" }, now);
		expect(useUiStore.getState().settingsModal).toBeNull();
		expect(useUiStore.getState().globalToasts.at(-1)).toMatchObject({ title: "Plan limit reached" });
	});

	it("records a limit refusal apart from a plan refusal", () => {
		seedBillingMode("self_serve");
		handlePlanRefusal("WORKER_SLOTS_FULL", { method: "POST", path: "/orgs/org-1/sessions/session-1/resume" }, now);
		expect(takeUpgradeSource(now)).toBe("limit_refusal");
		expect(freeCloudRefused("org-1", "session-1", now)).toBe(false);
	});
});

describe("cloudCpFetch", () => {
	it("pins account reads to the user who started them when the bridge changes users", async () => {
		const w = window as unknown as { ao?: { cloudCp?: { request: unknown } } };
		const before = w.ao;
		const request = vi.fn(async ({ account }: { account?: string }) => account === "first"
			? { status: 409, headers: {}, body: JSON.stringify({ code: "account_changed" }) }
			: { status: 200, headers: {}, body: JSON.stringify({ agentAccounts: [{ id: "second" }] }) });
		w.ao = { ...before, cloudCp: { request } };
		try {
			const first = createRendererCloudCpClient("https://cp.test", "first");
			const second = createRendererCloudCpClient("https://cp.test", "second");
			await expect(second.listAgentAccounts()).resolves.toEqual({ agentAccounts: [{ id: "second" }] });
			for (const read of [first.listAgentAccounts(), first.listUserProviderConnections(), first.getSessionAgentAccount("o", "s")]) {
				await expect(read).rejects.toMatchObject({ status: 409 });
			}
			expect(request.mock.calls.map(([input]) => input.account)).toEqual(["second", "first", "first", "first"]);
		} finally {
			w.ao = before;
		}
	});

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
});

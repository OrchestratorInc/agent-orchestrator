import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import type { CloudCpBillingSummary } from "./cloud-cp/types";

const mocks = vi.hoisted(() => ({
	client: { getBilling: vi.fn(), me: vi.fn() },
	status: "authenticated" as "authenticated" | "unauthenticated" | "loading",
	orgId: "org-1",
}));

vi.mock("../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("./cloud-session", () => ({ useCloudSession: () => ({ status: mocks.status }) }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }),
}));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: mocks.orgId, role: "owner" } }) }));

import {
	clearFreeCloudRefusals,
	cloudOfferBadge,
	cloudOfferBadgeLabel,
	freeCloudFromSummary,
	freeCloudOffered,
	freeCloudRefused,
	freeCloudRunning,
	freeCloudTrialOffer,
	noteBillingEntitlement,
	noteFreeCloudRefusal,
	rememberedFreeCloudOffer,
	rememberFreeCloudOffer,
	refusalTarget,
	resetFreeCloudForTest,
	useFreeCloud,
	type FreeCloudState,
} from "./cloud-free";

const freeCloud = (overrides: Partial<FreeCloudState> = {}): FreeCloudState => ({
	enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 19, minutesLeft: 41, exhausted: false, idlePauseMinutes: 5, ...overrides,
});

function summary(overrides: Partial<CloudCpBillingSummary> = {}): CloudCpBillingSummary {
	return { enabled: true, exempt: false, billingMode: "self_serve", plan: "free", entitled: false, plans: [], ...overrides };
}

function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(async () => {
	await appI18n.changeLanguage("en");
	vi.clearAllMocks();
	resetFreeCloudForTest();
	window.localStorage.clear();
	mocks.status = "authenticated";
	mocks.orgId = "org-1";
	mocks.client.me.mockResolvedValue({
		user: { id: "user-1" },
		organizations: [{ id: "org-1", role: "owner", offering: { providers: ["freestyle"], defaultProvider: "freestyle", billingMode: "self_serve", kind: "b2c", features: [] } }],
	});
});

describe("freeCloudFromSummary", () => {
	it("is null when the server has no allowance configured", () => {
		expect(freeCloudFromSummary(summary())).toBeNull();
		expect(freeCloudFromSummary(undefined)).toBeNull();
	});

	it("reads an eligible and an exhausted allowance", () => {
		expect(freeCloudFromSummary(summary({ freeCloud: freeCloud() }))).toEqual(freeCloud());
		expect(freeCloudFromSummary(summary({ freeCloud: freeCloud({ eligible: false, exhausted: true, minutesUsed: 60, minutesLeft: 0 }) })))
			.toMatchObject({ exhausted: true, minutesLeft: 0 });
	});

	it("refuses a malformed answer rather than show a wrong count", () => {
		expect(freeCloudFromSummary(summary({ freeCloud: { ...freeCloud(), minutesLeft: "41" } as unknown as FreeCloudState }))).toBeNull();
		expect(freeCloudFromSummary(summary({ freeCloud: { ...freeCloud(), eligible: undefined } as unknown as FreeCloudState }))).toBeNull();
		// Negative or fractional minutes are clamped and rounded.
		expect(freeCloudFromSummary(summary({ freeCloud: freeCloud({ minutesLeft: -3, minutesUsed: 12.6 }) }))).toMatchObject({ minutesLeft: 0, minutesUsed: 13 });
	});

	it("tells running on the allowance from offered and used up", () => {
		expect(freeCloudRunning(freeCloud())).toBe(true);
		expect(freeCloudRunning(freeCloud({ exhausted: true, minutesLeft: 0 }))).toBe(false);
		expect(freeCloudRunning(freeCloud({ eligible: false }))).toBe(false);
		expect(freeCloudRunning(freeCloud({ enabled: false }))).toBe(false);
		expect(freeCloudRunning(null)).toBe(false);
		expect(freeCloudOffered(freeCloud({ minutesUsed: 0, minutesLeft: 60 }))).toBe(true);
		expect(freeCloudOffered(freeCloud({ exhausted: true }))).toBe(false);
	});
});

describe("useFreeCloud", () => {
	it("is null while the billing summary is unknown", async () => {
		mocks.client.getBilling.mockReturnValue(new Promise(() => undefined));
		const { result } = renderHook(() => useFreeCloud("org-1"), { wrapper });
		await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
		expect(result.current).toBeNull();
	});

	it("is null when the summary has no freeCloud", async () => {
		mocks.client.getBilling.mockResolvedValue(summary());
		const { result } = renderHook(() => useFreeCloud("org-1"), { wrapper });
		await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(result.current).toBeNull();
		// The signed-out first contact remembers that this deployment offers none.
		await waitFor(() => expect(rememberedFreeCloudOffer()).toEqual({ offered: false }));
	});

	it("reads an eligible allowance and remembers the offer", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: freeCloud() }));
		const { result } = renderHook(() => useFreeCloud("org-1"), { wrapper });
		await waitFor(() => expect(result.current).toEqual(freeCloud()));
		await waitFor(() => expect(rememberedFreeCloudOffer()).toEqual({ offered: true, minutesTotal: 60 }));
	});

	it("reads an exhausted allowance", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: freeCloud({ eligible: false, exhausted: true, minutesUsed: 60, minutesLeft: 0 }) }));
		const { result } = renderHook(() => useFreeCloud(), { wrapper });
		await waitFor(() => expect(result.current).toMatchObject({ exhausted: true, eligible: false, minutesLeft: 0 }));
	});

	it("is null for an org other than the one billing is read for", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: freeCloud() }));
		const { result } = renderHook(() => useFreeCloud("org-2"), { wrapper });
		await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalledWith("org-1", expect.anything()));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(result.current).toBeNull();
	});
});

describe("cloudOfferBadge", () => {
	it("names the free hour while the person can use it, else Starter, never Pro", () => {
		expect(cloudOfferBadge({ signedIn: true, loaded: true, selfServe: true, entitled: false, freeCloud: freeCloud() })).toEqual({ kind: "free", minutes: 60 });
		expect(cloudOfferBadge({ signedIn: true, loaded: true, selfServe: true, entitled: false, freeCloud: freeCloud({ exhausted: true, minutesLeft: 0 }) }))
			.toEqual({ kind: "starter" });
		expect(cloudOfferBadge({ signedIn: true, loaded: true, selfServe: true, entitled: false, freeCloud: null })).toEqual({ kind: "starter" });
	});

	it("says nothing for an org that pays, has no plans, or has not loaded", () => {
		expect(cloudOfferBadge({ signedIn: true, loaded: true, selfServe: true, entitled: true, freeCloud: null })).toBeNull();
		expect(cloudOfferBadge({ signedIn: true, loaded: true, selfServe: false, freeCloud: null })).toBeNull();
		expect(cloudOfferBadge({ signedIn: true, loaded: false, selfServe: true, freeCloud: null })).toBeNull();
	});

	it("signed out, uses the offer this install last saw, else Starter unless the default says free", () => {
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, remembered: { offered: true, minutesTotal: 90 } })).toEqual({ kind: "free", minutes: 90 });
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, remembered: { offered: false } })).toEqual({ kind: "starter" });
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null })).toEqual({ kind: "starter" });
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, signedOutDefault: true })).toEqual({ kind: "free", minutes: 60 });
		// A deployment seen offering none wins over the default.
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, remembered: { offered: false }, signedOutDefault: true })).toEqual({ kind: "starter" });
	});

	it("words the badge in hours when whole, else minutes", () => {
		const t = appI18n.t.bind(appI18n);
		expect(cloudOfferBadgeLabel({ kind: "free", minutes: 60 }, t)).toBe("1 hour free");
		expect(cloudOfferBadgeLabel({ kind: "free", minutes: 120 }, t)).toBe("2 hours free");
		expect(cloudOfferBadgeLabel({ kind: "free", minutes: 90 }, t)).toBe("90 min free");
		expect(cloudOfferBadgeLabel({ kind: "starter" }, t)).toBe("Starter");
	});

	it("forgets a remembered offer after 30 days", () => {
		rememberFreeCloudOffer({ offered: true, minutesTotal: 60 }, 1_000);
		expect(rememberedFreeCloudOffer(1_000 + 29 * 24 * 60 * 60_000)).toEqual({ offered: true, minutesTotal: 60 });
		expect(rememberedFreeCloudOffer(1_000 + 31 * 24 * 60 * 60_000)).toBeUndefined();
	});
});

describe("FREE_CLOUD_USED refusals", () => {
	it("reads the org and session a refused call named, and nothing else", () => {
		expect(refusalTarget("/orgs/org-1/sessions/s-1/resume")).toEqual({ orgId: "org-1", sessionId: "s-1" });
		expect(refusalTarget("/orgs/org-1/sessions/s-1/terminal/ticket")).toEqual({ orgId: "org-1", sessionId: "s-1" });
		// The bulk wake names no one session.
		expect(refusalTarget("/orgs/org-1/sessions/wake")).toEqual({ orgId: "org-1" });
		expect(refusalTarget("/orgs/org-1/sessions")).toEqual({ orgId: "org-1" });
		expect(refusalTarget("/me")).toEqual({});
	});

	it("marks the refused session until the org is entitled", () => {
		noteFreeCloudRefusal({ orgId: "org-1" }, 0);
		expect(freeCloudRefused("org-1", undefined, 0)).toBe(false);
		noteFreeCloudRefusal({ orgId: "org-1", sessionId: "s-1" }, 0);
		expect(freeCloudRefused("org-1", "s-1", 1_000)).toBe(true);
		expect(freeCloudRefused("org-1", "s-2", 1_000)).toBe(false);
		// Hours later the refusal no longer stands on its own.
		expect(freeCloudRefused("org-1", "s-1", 7 * 60 * 60_000)).toBe(false);
		clearFreeCloudRefusals("org-1");
		expect(freeCloudRefused("org-1", "s-1", 1_000)).toBe(false);
	});
});

describe("noteBillingEntitlement", () => {
	it("refreshes the sessions once, when an org that was not entitled becomes entitled", () => {
		const refresh = vi.fn();
		noteFreeCloudRefusal({ orgId: "org-1", sessionId: "s-1" });
		// The first summary only records the state.
		expect(noteBillingEntitlement("org-1", { entitled: false }, refresh)).toBe(false);
		expect(noteBillingEntitlement("org-1", { entitled: false }, refresh)).toBe(false);
		expect(noteBillingEntitlement("org-1", { entitled: true }, refresh)).toBe(true);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(freeCloudRefused("org-1", "s-1")).toBe(false);
		expect(noteBillingEntitlement("org-1", { entitled: true }, refresh)).toBe(false);
		// An org first seen entitled has nothing to resume.
		expect(noteBillingEntitlement("org-2", { entitled: true }, refresh)).toBe(false);
		expect(refresh).toHaveBeenCalledTimes(1);
	});
});

describe("freeCloudTrialOffer", () => {
	it("is the Starter plan the free hour's trial starts", () => {
		const starter = { name: "starter", id: "price_1", unitAmount: 2000, currency: "usd", interval: "month", trialDays: 7 };
		expect(freeCloudTrialOffer({ plans: [{ name: "pro", id: "price_2" }, starter] })).toBe(starter);
		expect(freeCloudTrialOffer({ plans: [] })).toBeUndefined();
		expect(freeCloudTrialOffer(undefined)).toBeUndefined();
	});
});

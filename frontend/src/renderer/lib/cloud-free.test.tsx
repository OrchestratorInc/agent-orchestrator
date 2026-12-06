import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import type { CloudCpBillingSummary } from "./cloud-cp/types";

const mocks = vi.hoisted(() => ({
	client: { getBilling: vi.fn(), me: vi.fn(), getPublicFreeCloud: vi.fn() },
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
	cachedPublicFreeCloud,
	cachePublicFreeCloud,
	fetchPublicFreeCloud,
	publicFreeCloudFromBody,
	useCloudOffer,
	usePublicFreeCloud,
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
	mocks.client.getPublicFreeCloud.mockReset().mockResolvedValue({ enabled: true, minutesTotal: 60 });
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
	});

	it("reads an eligible allowance", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: freeCloud() }));
		const { result } = renderHook(() => useFreeCloud("org-1"), { wrapper });
		await waitFor(() => expect(result.current).toEqual(freeCloud()));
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
	const billed = { signedIn: true, billingKnown: true, selfServe: true, entitled: false } as const;

	it("signed in, names the free hour while the person can use it, else Starter, never Pro", () => {
		expect(cloudOfferBadge({ ...billed, freeCloud: freeCloud() })).toEqual({ kind: "free", minutes: 60 });
		expect(cloudOfferBadge({ ...billed, freeCloud: freeCloud({ exhausted: true, minutesLeft: 0 }) })).toEqual({ kind: "starter" });
		expect(cloudOfferBadge({ ...billed, freeCloud: null })).toEqual({ kind: "starter" });
	});

	it("lets the org's billing override the public offer once it is read", () => {
		const publicOffer = { enabled: true, minutesTotal: 60 };
		// Used up elsewhere, or no allowance for this org: Starter, whatever the deployment offers.
		expect(cloudOfferBadge({ ...billed, freeCloud: freeCloud({ eligible: false, exhausted: true, minutesLeft: 0 }), publicOffer })).toEqual({ kind: "starter" });
		expect(cloudOfferBadge({ ...billed, freeCloud: null, publicOffer })).toEqual({ kind: "starter" });
		expect(cloudOfferBadge({ ...billed, freeCloud: freeCloud({ minutesTotal: 90, minutesLeft: 90 }), publicOffer: { enabled: false, minutesTotal: 0 } }))
			.toEqual({ kind: "free", minutes: 90 });
		// Before billing is read, the public offer stands in.
		expect(cloudOfferBadge({ signedIn: true, billingKnown: false, freeCloud: null, publicOffer })).toEqual({ kind: "free", minutes: 60 });
	});

	it("says nothing for an org that pays or has no self-serve plans", () => {
		expect(cloudOfferBadge({ ...billed, entitled: true, freeCloud: null, publicOffer: { enabled: true, minutesTotal: 60 } })).toBeNull();
		expect(cloudOfferBadge({ signedIn: true, selfServe: false, freeCloud: null, publicOffer: { enabled: true, minutesTotal: 60 } })).toBeNull();
	});

	it("signed out, follows the public offer, and names Starter when it is off or unknown", () => {
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, publicOffer: { enabled: true, minutesTotal: 60 } })).toEqual({ kind: "free", minutes: 60 });
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, publicOffer: { enabled: true, minutesTotal: 90 } })).toEqual({ kind: "free", minutes: 90 });
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, publicOffer: { enabled: false, minutesTotal: 0 } })).toEqual({ kind: "starter" });
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, publicOffer: { enabled: true, minutesTotal: 0 } })).toEqual({ kind: "starter" });
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null })).toEqual({ kind: "starter" });
		// The last-resort default applies only when nothing answered.
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, signedOutDefault: true })).toEqual({ kind: "free", minutes: 60 });
		expect(cloudOfferBadge({ signedIn: false, freeCloud: null, publicOffer: { enabled: false, minutesTotal: 0 }, signedOutDefault: true })).toEqual({ kind: "starter" });
	});

	it("words an hour as 1 hour free and any other length in minutes", () => {
		const t = appI18n.t.bind(appI18n);
		expect(cloudOfferBadgeLabel({ kind: "free", minutes: 60 }, t)).toBe("1 hour free");
		expect(cloudOfferBadgeLabel({ kind: "free", minutes: 90 }, t)).toBe("90 min free");
		expect(cloudOfferBadgeLabel({ kind: "free", minutes: 120 }, t)).toBe("120 min free");
		expect(cloudOfferBadgeLabel({ kind: "starter" }, t)).toBe("Starter");
	});
});

describe("the public free hour read", () => {
	const client = () => ({ getPublicFreeCloud: mocks.client.getPublicFreeCloud });

	it("reads an offered free hour and caches it per control plane", async () => {
		await expect(fetchPublicFreeCloud(client(), "https://cp.test", { now: () => 1_000 })).resolves.toEqual({ enabled: true, minutesTotal: 60 });
		expect(cachedPublicFreeCloud("https://cp.test", 2_000)).toEqual({ enabled: true, minutesTotal: 60 });
		expect(cachedPublicFreeCloud("https://other.test", 2_000)).toBeUndefined();
		// A day later the cache no longer stands on its own.
		expect(cachedPublicFreeCloud("https://cp.test", 1_000 + 25 * 60 * 60_000)).toBeUndefined();
	});

	it("reads a deployment that offers none", async () => {
		mocks.client.getPublicFreeCloud.mockResolvedValue({ enabled: false, minutesTotal: 0 });
		await expect(fetchPublicFreeCloud(client(), "https://cp.test")).resolves.toEqual({ enabled: false, minutesTotal: 0 });
		expect(cachedPublicFreeCloud("https://cp.test")).toEqual({ enabled: false, minutesTotal: 0 });
	});

	it("fails on a network error, a malformed answer or a slow one, and caches nothing", async () => {
		mocks.client.getPublicFreeCloud.mockRejectedValueOnce(new TypeError("fetch failed"));
		await expect(fetchPublicFreeCloud(client(), "https://cp.test")).rejects.toThrow("fetch failed");
		mocks.client.getPublicFreeCloud.mockResolvedValueOnce({ enabled: "yes" });
		await expect(fetchPublicFreeCloud(client(), "https://cp.test")).rejects.toThrow();
		mocks.client.getPublicFreeCloud.mockImplementationOnce((options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
			options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
		}));
		await expect(fetchPublicFreeCloud(client(), "https://cp.test", { timeoutMs: 10 })).rejects.toThrow("timed out");
		expect(cachedPublicFreeCloud("https://cp.test")).toBeUndefined();
	});

	it("checks the body", () => {
		expect(publicFreeCloudFromBody({ enabled: true, minutesTotal: 60 })).toEqual({ enabled: true, minutesTotal: 60 });
		// Whether a signed-out app may show Try Cloud (in-app nudges); left out unless true.
		expect(publicFreeCloudFromBody({ enabled: true, minutesTotal: 60, tryCloud: true })).toEqual({ enabled: true, minutesTotal: 60, tryCloud: true });
		expect(publicFreeCloudFromBody({ enabled: false, minutesTotal: 0, tryCloud: "yes" })).toEqual({ enabled: false, minutesTotal: 0 });
		expect(publicFreeCloudFromBody({ enabled: true })).toBeNull();
		expect(publicFreeCloudFromBody(null)).toBeNull();
	});
});

describe("usePublicFreeCloud and useCloudOffer", () => {
	it("signed out, shows 1 hour free when the deployment offers it", async () => {
		mocks.status = "unauthenticated";
		const { result } = renderHook(() => useCloudOffer(), { wrapper });
		await waitFor(() => expect(result.current).toEqual({ badge: { kind: "free", minutes: 60 }, ready: true, signedIn: false }));
	});

	it("signed out, shows Starter when the deployment offers none", async () => {
		mocks.status = "unauthenticated";
		mocks.client.getPublicFreeCloud.mockResolvedValue({ enabled: false, minutesTotal: 0 });
		const { result } = renderHook(() => useCloudOffer(), { wrapper });
		await waitFor(() => expect(result.current.ready).toBe(true));
		expect(result.current.badge).toEqual({ kind: "starter" });
	});

	it("fails closed to Starter when the read fails, without waiting on it", async () => {
		mocks.status = "unauthenticated";
		let fail: (error: Error) => void = () => undefined;
		mocks.client.getPublicFreeCloud.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
		const { result } = renderHook(() => useCloudOffer(), { wrapper });
		// Rendered at once, before any answer.
		expect(result.current.badge).toEqual({ kind: "starter" });
		expect(result.current.ready).toBe(false);
		act(() => fail(new TypeError("fetch failed")));
		await waitFor(() => expect(result.current.ready).toBe(true));
		expect(result.current.badge).toEqual({ kind: "starter" });
	});

	it("shows this install's cached answer at once, and keeps it through a failed read", async () => {
		mocks.status = "unauthenticated";
		cachePublicFreeCloud("https://cp.test", { enabled: true, minutesTotal: 90 });
		mocks.client.getPublicFreeCloud.mockRejectedValue(new TypeError("fetch failed"));
		const { result } = renderHook(() => usePublicFreeCloud(), { wrapper });
		expect(result.current).toEqual({ offer: { enabled: true, minutesTotal: 90 }, settled: true });
		await waitFor(() => expect(mocks.client.getPublicFreeCloud).toHaveBeenCalled());
		await act(async () => undefined);
		expect(result.current.offer).toEqual({ enabled: true, minutesTotal: 90 });
	});

	it("signed in, lets the org's billing override the public offer", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: freeCloud({ eligible: false, exhausted: true, minutesUsed: 60, minutesLeft: 0 }) }));
		const { result } = renderHook(() => useCloudOffer(), { wrapper });
		await waitFor(() => expect(result.current.ready).toBe(true));
		expect(mocks.client.getPublicFreeCloud).toHaveBeenCalled();
		expect(result.current).toEqual({ badge: { kind: "starter" }, ready: true, signedIn: true });
	});

	it("signed in, names the free hour from billing while the person can use it", async () => {
		mocks.client.getPublicFreeCloud.mockResolvedValue({ enabled: false, minutesTotal: 0 });
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: freeCloud() }));
		const { result } = renderHook(() => useCloudOffer(), { wrapper });
		await waitFor(() => expect(result.current.badge).toEqual({ kind: "free", minutes: 60 }));
		expect(result.current.ready).toBe(true);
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

	it("forgets a refusal seen before the first summary when that summary is already entitled", () => {
		// A wake refused before billing was first read, by an org whose trial
		// started meanwhile (on another computer): the session resumes, so it
		// must not keep the free-hour-used card until the refusal expires.
		const refresh = vi.fn();
		noteFreeCloudRefusal({ orgId: "org-3", sessionId: "s-9" });
		expect(noteBillingEntitlement("org-3", { entitled: true }, refresh)).toBe(false);
		expect(freeCloudRefused("org-3", "s-9")).toBe(false);
		expect(refresh).not.toHaveBeenCalled();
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

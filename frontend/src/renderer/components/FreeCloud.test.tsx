import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import type { CloudCpBillingSummary } from "../lib/cloud-cp/types";
import type { WorkspaceSession } from "../types/workspace";

const mocks = vi.hoisted(() => ({
	client: { getBilling: vi.fn(), createBillingCheckout: vi.fn(), me: vi.fn() },
	openExternal: vi.fn(),
	role: "owner",
	moveHere: true,
	openMoveSession: vi.fn(),
	cardShown: vi.fn(),
	mac: false,
}));
vi.mock("../lib/platform", async (importOriginal) => ({ ...(await importOriginal<object>()), isMacPlatform: () => mocks.mac }));

vi.mock("../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }),
}));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1", role: mocks.role } }) }));
vi.mock("../lib/bridge", () => ({ aoBridge: { app: { openExternal: mocks.openExternal } } }));
vi.mock("../hooks/useCanMoveSessionHere", () => ({ useCanMoveSessionHere: () => mocks.moveHere }));
vi.mock("../lib/cloud-telemetry", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/cloud-telemetry")>();
	return { ...actual, reportFreeCloudCardShown: mocks.cardShown };
});

import { TooltipProvider } from "./ui/tooltip";
import { FreeCloudChip, FreeCloudUsedCard, FreeCloudUsedDock, useFreeCloudUsedSession } from "./FreeCloud";
import { noteFreeCloudRefusal, resetFreeCloudForTest } from "../lib/cloud-free";
import { takeUpgradeSource } from "../lib/cloud-telemetry";
import { useUiStore } from "../stores/ui-store";

const starter = { name: "starter", id: "price_1", unitAmount: 2000, currency: "usd", interval: "month", trialDays: 7 };
const free = { enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 19, minutesLeft: 41, exhausted: false, idlePauseMinutes: 5 };
const used = { ...free, eligible: false, exhausted: true, minutesUsed: 60, minutesLeft: 0 };

function summary(overrides: Partial<CloudCpBillingSummary> = {}): CloudCpBillingSummary {
	return { enabled: true, exempt: false, billingMode: "self_serve", plan: "free", entitled: false, plans: [starter], ...overrides };
}

function session(overrides: Partial<WorkspaceSession> = {}, cloud: Partial<NonNullable<WorkspaceSession["cloud"]>> = {}): WorkspaceSession {
	return {
		id: "session-1",
		workspaceId: "project-1",
		workspaceName: "api-service",
		title: "billing: invoices",
		provider: "claude-code",
		kind: "worker",
		mode: "chat",
		status: "idle",
		isTerminated: false,
		runtimeConnected: false,
		createdAt: "2026-12-04T00:00:00Z",
		updatedAt: "2026-12-04T00:00:00Z",
		prs: [],
		cloud: { orgId: "org-1", desiredState: "paused", observedState: "paused", ...cloud },
		...overrides,
	} as WorkspaceSession;
}

function wrap(children: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return (
		<QueryClientProvider client={client}>
			<TooltipProvider>{children}</TooltipProvider>
		</QueryClientProvider>
	);
}

beforeEach(async () => {
	await appI18n.changeLanguage("en");
	vi.clearAllMocks();
	resetFreeCloudForTest();
	takeUpgradeSource();
	mocks.role = "owner";
	mocks.moveHere = true;
	mocks.mac = false;
	useUiStore.setState({ openMoveSession: mocks.openMoveSession, settingsModal: null });
	mocks.client.me.mockResolvedValue({
		user: { id: "user-1" },
		organizations: [{ id: "org-1", role: "owner", offering: { providers: ["freestyle"], defaultProvider: "freestyle", billingMode: "self_serve", kind: "b2c", features: [] } }],
	});
});

describe("FreeCloudChip", () => {
	it("shows the minutes left while the org runs on the free hour", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: free }));
		render(wrap(<FreeCloudChip session={session()} />));
		const chip = await screen.findByTestId("free-cloud-chip");
		expect(chip).toHaveTextContent("Free hour · 41 min left");
		expect(chip).toHaveAttribute("data-free-cloud-minutes-left", "41");
		expect(chip).toHaveAccessibleName("Free hour · 41 min left");
	});

	it("shows nothing once the free hour is used, without an allowance, or for a shared session", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: used }));
		const usedUp = render(wrap(<FreeCloudChip session={session()} />));
		await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
		await act(async () => undefined);
		expect(screen.queryByTestId("free-cloud-chip")).not.toBeInTheDocument();
		usedUp.unmount();

		mocks.client.getBilling.mockResolvedValue(summary());
		const none = render(wrap(<FreeCloudChip session={session()} />));
		await act(async () => undefined);
		expect(screen.queryByTestId("free-cloud-chip")).not.toBeInTheDocument();
		none.unmount();

		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: free }));
		render(wrap(<FreeCloudChip session={session({}, { shared: true })} />));
		await act(async () => undefined);
		expect(screen.queryByTestId("free-cloud-chip")).not.toBeInTheDocument();
	});

	it("hides the minutes as soon as the session says the free hour is used, before billing is read again", async () => {
		// Billing still says minutes are left; the session list already carries the pause.
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: { ...free, minutesLeft: 2, minutesUsed: 58 } }));
		render(wrap(<FreeCloudChip session={session({}, { pausedReason: "free_cloud_used" })} />));
		await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
		await act(async () => undefined);
		expect(screen.queryByTestId("free-cloud-chip")).not.toBeInTheDocument();
	});

	it("hides the minutes once waking the session was refused for the free hour", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: { ...free, minutesLeft: 2, minutesUsed: 58 } }));
		act(() => noteFreeCloudRefusal({ orgId: "org-1", sessionId: "session-1" }));
		render(wrap(<FreeCloudChip session={session()} />));
		await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
		await act(async () => undefined);
		expect(screen.queryByTestId("free-cloud-chip")).not.toBeInTheDocument();
	});
});

describe("FreeCloudUsedCard", () => {
	it("offers an owner the 7-day trial with its price, and Move back to this computer", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: used }));
		mocks.client.createBillingCheckout.mockResolvedValue({ url: "https://checkout.stripe.test/cs_free" });
		render(wrap(<FreeCloudUsedCard session={session({}, { pausedReason: "free_cloud_used" })} reason="paused" />));
		const card = await screen.findByTestId("free-cloud-used");
		await within(card).findByRole("button", { name: "Start 7-day trial" });
		expect(card).toHaveAttribute("data-state", "used");
		expect(card).toHaveAttribute("data-manager", "true");
		expect(screen.getByRole("region", { name: "Your free hour is used" })).toBe(card);
		expect(card).toHaveTextContent("This session is paused and its work is kept. Start a trial and it resumes on its own.");
		expect(card).toHaveTextContent("Starter, $20 a month after the trial. Card needed. Cancel anytime.");
		expect(mocks.cardShown).toHaveBeenCalledTimes(1);
		expect(mocks.cardShown).toHaveBeenCalledWith({ reason: "paused", manager: true, moveHere: true });

		fireEvent.click(within(card).getByRole("button", { name: "Move back to this computer" }));
		expect(mocks.openMoveSession).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1" }));

		fireEvent.click(within(card).getByRole("button", { name: "Start 7-day trial" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://checkout.stripe.test/cs_free"));
		expect(mocks.client.createBillingCheckout).toHaveBeenCalledWith("org-1", "starter");
		await waitFor(() => expect(card).toHaveAttribute("data-state", "checkout"));
		expect(card).toHaveTextContent("Finish checkout in your browser. This session resumes on its own once the trial starts.");
	});

	it("tells a member to ask an owner or admin, without a trial button", async () => {
		mocks.role = "member";
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: used }));
		render(wrap(<FreeCloudUsedCard session={session({}, { pausedReason: "free_cloud_used" })} reason="paused" />));
		const card = await screen.findByTestId("free-cloud-used");
		await waitFor(() => expect(mocks.cardShown).toHaveBeenCalledWith({ reason: "paused", manager: false, moveHere: true }));
		expect(card).toHaveAttribute("data-manager", "false");
		expect(card).toHaveTextContent("Ask an owner or admin of your organization to start a trial; it resumes on its own once they do.");
		expect(within(card).queryByRole("button", { name: "Start 7-day trial" })).not.toBeInTheDocument();
		expect(card).not.toHaveTextContent("Card needed");
		expect(within(card).getByRole("button", { name: "Move back to this computer" })).toBeInTheDocument();
	});

	it("names this Mac on macOS", async () => {
		mocks.mac = true;
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: used }));
		render(wrap(<FreeCloudUsedCard session={session({}, { pausedReason: "free_cloud_used" })} reason="paused" />));
		const card = await screen.findByTestId("free-cloud-used");
		expect(await within(card).findByRole("button", { name: "Move back to this Mac" })).toBeInTheDocument();
		expect(card).not.toHaveTextContent("this computer");
	});

	it("hides Move back when the session cannot move here", async () => {
		mocks.moveHere = false;
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: used }));
		render(wrap(<FreeCloudUsedCard session={session()} reason="refused" />));
		const card = await screen.findByTestId("free-cloud-used");
		await within(card).findByRole("button", { name: "Start 7-day trial" });
		expect(within(card).queryByRole("button", { name: "Move back to this computer" })).not.toBeInTheDocument();
		expect(card).toHaveAttribute("data-reason", "refused");
	});

	it("shows a member who cannot move it here no actions at all", async () => {
		mocks.role = "member";
		mocks.moveHere = false;
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: used }));
		render(wrap(<FreeCloudUsedCard session={session()} reason="paused" />));
		const card = await screen.findByTestId("free-cloud-used");
		await waitFor(() => expect(mocks.cardShown).toHaveBeenCalled());
		expect(within(card).queryAllByRole("button")).toEqual([]);
	});

	it("offers Choose a plan when the org can no longer start a trial", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: used, plans: [{ ...starter, trialDays: undefined }] }));
		render(wrap(<FreeCloudUsedCard session={session()} reason="paused" />));
		const card = await screen.findByTestId("free-cloud-used");
		const choose = await within(card).findByRole("button", { name: "Choose a plan" });
		expect(card).toHaveTextContent("Choose a plan and it resumes on its own.");
		fireEvent.click(choose);
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "billing" });
		expect(takeUpgradeSource()).toBe("free_cloud_used");
	});

	it("says the session is resuming once the trial started", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ entitled: true, plan: "starter", subscriptionStatus: "trialing" }));
		render(wrap(<FreeCloudUsedCard session={session({}, { pausedReason: "free_cloud_used" })} reason="paused" />));
		await waitFor(() => expect(screen.getByTestId("free-cloud-used")).toHaveAttribute("data-state", "resuming"));
		const card = screen.getByTestId("free-cloud-used");
		expect(card).toHaveAttribute("role", "status");
		expect(card).toHaveTextContent("Trial started. Resuming this session…");
		expect(within(card).queryAllByRole("button")).toEqual([]);
	});

	it("waits for billing before offering an action", async () => {
		mocks.client.getBilling.mockReturnValue(new Promise(() => undefined));
		render(wrap(<FreeCloudUsedCard session={session({}, { pausedReason: "free_cloud_used" })} reason="paused" />));
		const card = await screen.findByTestId("free-cloud-used");
		await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
		expect(card).toHaveTextContent("Your free hour is used");
		expect(within(card).queryAllByRole("button")).toEqual([]);
		expect(mocks.cardShown).not.toHaveBeenCalled();
	});

	it("shows a failed Checkout next to the card", async () => {
		mocks.client.getBilling.mockResolvedValue(summary({ freeCloud: used }));
		mocks.client.createBillingCheckout.mockRejectedValue(new Error("Stripe is unavailable."));
		render(wrap(<FreeCloudUsedDock session={session()} reason="paused" />));
		const dock = await screen.findByTestId("free-cloud-used-dock");
		fireEvent.click(await within(dock).findByRole("button", { name: "Start 7-day trial" }));
		expect(await within(dock).findByRole("alert")).toHaveTextContent("Couldn't open checkout: Stripe is unavailable.");
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});
});

describe("useFreeCloudUsedSession", () => {
	it("shows the card for a session paused for the free hour, or whose wake was refused", () => {
		expect(renderHook(() => useFreeCloudUsedSession(session({}, { pausedReason: "free_cloud_used" }))).result.current).toBe("paused");
		expect(renderHook(() => useFreeCloudUsedSession(session())).result.current).toBeUndefined();
		const refused = renderHook(() => useFreeCloudUsedSession(session()));
		act(() => noteFreeCloudRefusal({ orgId: "org-1", sessionId: "session-1" }));
		expect(refused.result.current).toBe("refused");
	});

	it("never for a shared, remote, archived or local session", () => {
		expect(renderHook(() => useFreeCloudUsedSession(session({}, { pausedReason: "free_cloud_used", shared: true }))).result.current).toBeUndefined();
		expect(renderHook(() => useFreeCloudUsedSession(session({}, { pausedReason: "free_cloud_used" }), "host-1")).result.current).toBeUndefined();
		// Another of the person's orgs (a session opened from a link): this org's billing says nothing about it.
		expect(renderHook(() => useFreeCloudUsedSession(session({}, { pausedReason: "free_cloud_used", orgId: "org-2" }))).result.current).toBeUndefined();
		expect(renderHook(() => useFreeCloudUsedSession(session({ isTerminated: true }, { pausedReason: "free_cloud_used" }))).result.current).toBeUndefined();
		expect(renderHook(() => useFreeCloudUsedSession(session({ cloud: undefined }))).result.current).toBeUndefined();
	});
});

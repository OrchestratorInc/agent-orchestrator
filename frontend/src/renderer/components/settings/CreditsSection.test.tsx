import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import type { CloudCpBillingSummary } from "../../lib/cloud-cp/types";
import { BillingSection } from "./BillingSection";

const mocks = vi.hoisted(() => ({
	client: {
		getBilling: vi.fn(),
		createBillingCheckout: vi.fn(),
		createBillingPortal: vi.fn(),
		resetBillingUsage: vi.fn(),
		createCreditCheckout: vi.fn(),
		setCreditOverflow: vi.fn(),
		me: vi.fn(),
	},
	openExternal: vi.fn(),
	orgRole: "owner",
	orgId: "org-1",
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }),
}));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: mocks.orgId, role: mocks.orgRole } }) }));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { openExternal: mocks.openExternal } } }));

const starter = {
	plan: "starter", maxActiveSandboxes: 8, maxRunningSandboxes: 2, orchestratorSlots: 1, windowHours: 6,
	windowSessionHours: 8, weeklySessionHours: 20, manualResetsPerMonth: 1,
};
const pro = { ...starter, plan: "pro", maxActiveSandboxes: 16, maxRunningSandboxes: 4, windowSessionHours: 16, weeklySessionHours: 40 };
const plans = [
	{ name: "starter", id: "price_1", unitAmount: 2000, currency: "usd", interval: "month", limits: starter },
	{ name: "pro", id: "price_2", unitAmount: 4000, currency: "usd", interval: "month", limits: pro },
];

function subscribed(overrides: Partial<CloudCpBillingSummary> = {}): CloudCpBillingSummary {
	return {
		enabled: true, exempt: false, plan: "starter", subscriptionStatus: "active", entitled: true,
		currentPeriodEnd: "2026-11-10T09:00:00Z", limits: starter, plans,
		usage: {
			windowUsedMinutes: 252, windowLimitMinutes: 480, windowHours: 6,
			weeklyUsedMinutes: 780, weeklyLimitMinutes: 1200, weeklyResetsAt: "2026-10-12T09:00:00Z",
			manualResetsAllowed: 1, manualResetsUsed: 0, manualResetsRenewAt: "2026-11-10T09:00:00Z",
			activeOrchestrators: 1, activeWorkers: 2, runningOrchestrators: 1, runningWorkers: 1,
		},
		...overrides,
	};
}

function renderSection() {
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<BillingSection />
		</QueryClientProvider>,
	);
}


function withCredits(credits: CloudCpBillingSummary["credits"], overrides: Partial<CloudCpBillingSummary> = {}): CloudCpBillingSummary {
	return subscribed({ credits, ...overrides });
}

const offer = { minCredits: 5, maxCredits: 1000, unitAmount: 100, currency: "usd" };

describe("CreditsSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.orgRole = "owner";
		mocks.orgId = "org-1";
		mocks.client.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [{ id: "org-1", role: "owner" }] });
	});

	it("shows nothing from a control plane without credits", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed());
		renderSection();
		await screen.findByText("Usage");
		expect(screen.queryByText("Usage credits")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Top up" })).not.toBeInTheDocument();
	});

	it("shows the balance and tops up a whole number of credits at the current price", async () => {
		mocks.client.getBilling.mockResolvedValue(withCredits({ enabled: true, balance: 12.5, balanceMinutes: 750, pendingMinutes: 0, overflowEnabled: false, low: false, topUp: offer }));
		mocks.client.createCreditCheckout.mockResolvedValue({ url: "https://checkout.stripe.test/cs_credits" });
		renderSection();
		expect(await screen.findByText("12.5 credits")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Top up" }));
		const input = await screen.findByLabelText("Credits");
		fireEvent.change(input, { target: { value: "25" } });
		expect(screen.getByText("25 credits = $25")).toBeInTheDocument();
		fireEvent.change(input, { target: { value: "3" } });
		expect(screen.getByText("Enter a whole number from 5 to 1000.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Continue to payment" })).toBeDisabled();
		fireEvent.change(input, { target: { value: "12.5" } });
		expect(screen.getByRole("button", { name: "Continue to payment" })).toBeDisabled();
		fireEvent.change(input, { target: { value: "25" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://checkout.stripe.test/cs_credits"));
		expect(mocks.client.createCreditCheckout).toHaveBeenCalledWith("org-1", 25);
	});

	it("totals at whatever a credit costs now", async () => {
		mocks.client.getBilling.mockResolvedValue(withCredits({ enabled: true, balance: 0, balanceMinutes: 0, pendingMinutes: 0, overflowEnabled: false, low: true, topUp: { ...offer, unitAmount: 150 } }));
		renderSection();
		fireEvent.click(await screen.findByRole("button", { name: "Top up" }));
		fireEvent.change(await screen.findByLabelText("Credits"), { target: { value: "20" } });
		expect(screen.getByText("20 credits = $30")).toBeInTheDocument();
	});

	it("offers Top up to anyone signed in, with no admin wording", async () => {
		mocks.orgRole = "member";
		mocks.client.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [{ id: "org-1", role: "member" }] });
		mocks.client.getBilling.mockResolvedValue(withCredits({ enabled: true, balance: 1, balanceMinutes: 60, pendingMinutes: 0, overflowEnabled: false, low: true, topUp: offer }));
		renderSection();
		const topUp = await screen.findByRole("button", { name: "Top up" });
		const section = topUp.closest("section") ?? topUp.parentElement!.parentElement!.parentElement!;
		expect(within(section as HTMLElement).queryByText(/admin/i)).not.toBeInTheDocument();
	});

	it("says when credits can't be bought, without a Top up button", async () => {
		mocks.client.getBilling.mockResolvedValue(withCredits({ enabled: true, balance: 2, balanceMinutes: 120, pendingMinutes: 0, overflowEnabled: false, low: false }));
		renderSection();
		expect(await screen.findByText("Credits can't be bought right now.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Top up" })).not.toBeInTheDocument();
	});

	it("offers Continue on credits at the plan's limit, and the switch turns it on", async () => {
		const atLimit = subscribed().usage!;
		mocks.client.getBilling.mockResolvedValue(withCredits(
			{ enabled: true, balance: 40, balanceMinutes: 2400, pendingMinutes: 0, overflowEnabled: false, low: false, topUp: offer },
			{ usage: { ...atLimit, windowUsedMinutes: 480 } },
		));
		mocks.client.setCreditOverflow.mockResolvedValue({ enabled: true });
		renderSection();
		fireEvent.click(await screen.findByRole("button", { name: "Continue on credits" }));
		await waitFor(() => expect(mocks.client.setCreditOverflow).toHaveBeenCalledWith("org-1", true));
	});
});

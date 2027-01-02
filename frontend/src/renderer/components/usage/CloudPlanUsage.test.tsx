import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import type { CloudCpBillingSummary, CloudCpBillingUsage } from "../../lib/cloud-cp/types";
import { CloudPlanUsage } from "./CloudPlanUsage";

const mocks = vi.hoisted(() => ({
	summary: undefined as CloudCpBillingSummary | undefined,
	selfServe: true,
	billingFailed: false,
	refetchBilling: vi.fn(),
	canManage: true,
	days: [] as Array<{ date: string; sessionHours: number }>,
	dailyEnabled: [] as boolean[],
	client: { resetBillingUsage: vi.fn(), createBillingPortal: vi.fn() },
	openSettings: vi.fn(),
	navigate: vi.fn(),
	openExternal: vi.fn(),
}));

vi.mock("../../hooks/useCloudBilling", () => ({
	cloudBillingQueryKey: ["cloud-billing"],
	useCloudBilling: () => ({
		data: mocks.summary,
		isError: mocks.billingFailed,
		isLoading: false,
		refetch: mocks.refetchBilling,
		orgId: "org-1",
		offering: { selfServeBilling: mocks.selfServe, canManageBilling: mocks.canManage },
	}),
}));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true }) }));
vi.mock("../../hooks/useCloudDailyUsage", () => ({
	useCloudDailyUsage: (_orgId: string, _days: number, enabled: boolean) => {
		mocks.dailyEnabled.push(enabled);
		return { data: enabled ? { timeZone: "UTC", days: mocks.days } : undefined, isError: false };
	},
}));
vi.mock("../../stores/ui-store", () => ({ useUiStore: { getState: () => ({ openGlobalSettings: mocks.openSettings }) } }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { openExternal: mocks.openExternal } } }));

const limits = {
	plan: "pro", maxActiveSandboxes: 50, maxRunningSandboxes: 50, orchestratorSlots: 20, windowHours: 6,
	windowSessionHours: 50, weeklySessionHours: 170, manualResetsPerMonth: 1,
};

function usage(overrides: Partial<CloudCpBillingUsage> = {}): CloudCpBillingUsage {
	return {
		windowUsedMinutes: 31 * 60, windowLimitMinutes: 50 * 60, windowHours: 6, windowResetsAt: "2099-01-01T00:00:00Z",
		weeklyUsedMinutes: 100 * 60, weeklyLimitMinutes: 170 * 60, weeklyResetsAt: "2099-01-05T21:57:00Z",
		manualResetsAllowed: 1, manualResetsUsed: 0,
		activeOrchestrators: 3, activeWorkers: 16, runningOrchestrators: 3, runningWorkers: 9,
		...overrides,
	};
}

function summary(overrides: Partial<CloudCpBillingSummary> = {}): CloudCpBillingSummary {
	return {
		enabled: true, exempt: false, billingMode: "self_serve", plan: "pro", subscriptionStatus: "active", entitled: true,
		billingInterval: "year", currentPeriodEnd: "2027-01-12T09:00:00Z", limits, usage: usage(),
		...overrides,
	};
}

function renderUsage() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={client}><CloudPlanUsage now={new Date()} /></QueryClientProvider>);
}

describe("CloudPlanUsage", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		window.localStorage.clear();
		mocks.summary = summary();
		mocks.selfServe = true;
		mocks.billingFailed = false;
		mocks.canManage = true;
		mocks.days = [16, 24, 20, 30, 25, 20, 8].map((sessionHours, index) => ({
			date: new Date(Date.UTC(2026, 10, 28 + index)).toISOString().slice(0, 10),
			sessionHours,
		}));
		mocks.dailyEnabled = [];
	});

	it("shows the plan, both limits, the days and the slots, with Upgrade in the header when all is well", async () => {
		mocks.summary = summary({ credits: {
			enabled: true, balance: 10, balanceMinutes: 600, pendingMinutes: 0, overflowEnabled: false, low: false,
			topUp: { minCredits: 5, maxCredits: 1000, unitAmount: 100, currency: "usd" },
		} });
		const user = userEvent.setup();
		renderUsage();
		expect(screen.getByText(/^Pro · Yearly · renews /)).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(screen.getByRole("heading", { name: "Usage credits", level: 2 })).toBeInTheDocument();
		expect(screen.getByText("10 credits")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Top up" })).toBeInTheDocument();
		const window = screen.getByRole("meter", { name: "Last 6 hours" });
		expect(window).toHaveAttribute("aria-valuenow", String(31 * 60));
		expect(screen.getByRole("meter", { name: "This week" })).toHaveAttribute("aria-valuenow", String(100 * 60));
		expect(screen.getByText("62%")).toBeInTheDocument();
		expect(screen.getByText("31 / 50 h")).toBeInTheDocument();
		expect(screen.getByText(/^Resets in .+ · 19 h left$/)).toBeInTheDocument();
		expect(screen.getByText(/^Resets .+ · manual resets left: 1$/)).toBeInTheDocument();
		// 170 weekly hours is a budget of about 24.3 a day: only the 30-hour and 25-hour days go over.
		expect(screen.getByText("24.3 h/day budget")).toBeInTheDocument();
		expect(screen.getAllByTestId("plan-day").filter((day) => day.dataset.over === "true")).toHaveLength(2);
		expect(screen.getByText("Today")).toBeInTheDocument();
		expect(screen.getByRole("meter", { name: "Sessions at once" })).toHaveAttribute("aria-valuenow", "12");
		expect(screen.getByText("12 / 50")).toBeInTheDocument();
		expect(screen.getByText("38 free · paused sessions don't count")).toBeInTheDocument();
		expect(screen.queryByText(/Total sessions|Orchestrator|Workers/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Upgrade" }));
		expect(mocks.openSettings).toHaveBeenCalledWith("billing");
	});

	it("shows only the week and the sessions at once on a plan whose window is no limit of its own", () => {
		mocks.summary = summary({
			plan: "scale",
			limits: { ...limits, plan: "scale", maxActiveSandboxes: 10000, maxRunningSandboxes: 100, orchestratorSlots: 0, windowHours: 5, windowSessionHours: 400, weeklySessionHours: 400 },
			usage: usage({ windowUsedMinutes: 400 * 60, windowLimitMinutes: 400 * 60, windowHours: 5, weeklyUsedMinutes: 100 * 60, weeklyLimitMinutes: 400 * 60 }),
		});
		renderUsage();
		expect(screen.queryByRole("meter", { name: "Last 5 hours" })).not.toBeInTheDocument();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.getByText("100 / 400 h")).toBeInTheDocument();
		expect(screen.getByText("12 / 100")).toBeInTheDocument();
		expect(screen.getByRole("meter", { name: "Sessions at once" })).toHaveAttribute("aria-valuemax", "100");
	});

	it("shows no banner near the weekly limit: the near-limit nudge above the page says it", () => {
		mocks.summary = summary({ usage: usage({ weeklyUsedMinutes: 143 * 60 }) });
		renderUsage();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(screen.queryByText(/of this week's hours/)).not.toBeInTheDocument();
		// The header's Upgrade stays.
		expect(screen.getAllByRole("button", { name: "Upgrade" })).toHaveLength(1);
	});

	it("offers admins a reset in the header whenever resets are left, behind a confirmation", async () => {
		mocks.summary = summary({ usage: usage() });
		mocks.client.resetBillingUsage.mockResolvedValue(summary({ usage: usage({ weeklyUsedMinutes: 0, windowUsedMinutes: 0, manualResetsUsed: 1 }) }));
		const user = userEvent.setup();
		renderUsage();
		await user.click(screen.getByRole("button", { name: "Reset now · 1 left" }));
		expect(mocks.client.resetBillingUsage).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Reset" }));
		await waitFor(() => expect(mocks.client.resetBillingUsage).toHaveBeenCalledWith("org-1"));
	});

	it("has no header reset for members, with no resets left, or with nothing to clear", () => {
		mocks.canManage = false;
		mocks.summary = summary({ usage: usage() });
		const view = renderUsage();
		expect(screen.queryByRole("button", { name: /^Reset now/ })).not.toBeInTheDocument();
		view.unmount();
		mocks.canManage = true;
		mocks.summary = summary({ usage: usage({ manualResetsUsed: 1 }) });
		const spent = renderUsage();
		expect(screen.queryByRole("button", { name: /^Reset now/ })).not.toBeInTheDocument();
		spent.unmount();
		mocks.summary = summary({ usage: usage({ weeklyUsedMinutes: 0, windowUsedMinutes: 0 }) });
		renderUsage();
		expect(screen.queryByRole("button", { name: /^Reset now/ })).not.toBeInTheDocument();
	});

	it("says sessions are paused at the weekly limit, and offers a reset to admins", async () => {
		mocks.summary = summary({ usage: usage({ weeklyUsedMinutes: 170 * 60, runningOrchestrators: 0, runningWorkers: 0 }) });
		mocks.client.resetBillingUsage.mockResolvedValue(summary({ usage: usage({ weeklyUsedMinutes: 0, manualResetsUsed: 1 }) }));
		const user = userEvent.setup();
		renderUsage();
		const banner = screen.getByRole("alert");
		expect(within(banner).getByText(/^Weekly limit reached\. Your sessions are paused until .+\.$/)).toBeInTheDocument();
		// One reset at a time: the banner's, not the header's too.
		expect(screen.getAllByRole("button", { name: /^Reset now/ })).toHaveLength(1);
		expect(within(banner).queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
		await user.click(within(banner).getByRole("button", { name: "Reset now · 1 left" }));
		expect(mocks.client.resetBillingUsage).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Reset" }));
		await waitFor(() => expect(mocks.client.resetBillingUsage).toHaveBeenCalledWith("org-1"));
	});

	it("keeps sessions running past a used-up week or window on credits: no pause, full meters", () => {
		const credits = {
			enabled: true, balance: 10, balanceMinutes: 600, pendingMinutes: 0, overflowEnabled: true, low: false,
			topUp: { minCredits: 5, maxCredits: 1000, unitAmount: 100, currency: "usd" },
		};
		mocks.summary = summary({ credits, usage: usage({ weeklyUsedMinutes: 170 * 60 }) });
		const view = renderUsage();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByText(/paused until/)).not.toBeInTheDocument();
		expect(screen.getByRole("meter", { name: "This week" })).toHaveAttribute("aria-valuenow", String(170 * 60));
		view.unmount();

		mocks.summary = summary({ credits, usage: usage({ windowUsedMinutes: 50 * 60 }) });
		renderUsage();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByText(/Sessions resume/)).not.toBeInTheDocument();
		expect(screen.getByRole("meter", { name: "Last 6 hours" })).toHaveAttribute("aria-valuenow", String(50 * 60));
	});

	it("leaves the reset to admins", () => {
		mocks.canManage = false;
		mocks.summary = summary({ usage: usage({ weeklyUsedMinutes: 170 * 60 }) });
		renderUsage();
		expect(within(screen.getByRole("alert")).queryByRole("button", { name: /^Reset now/ })).not.toBeInTheDocument();
		expect(within(screen.getByRole("alert")).getByRole("button", { name: "Upgrade" })).toBeInTheDocument();
	});

	it("asks for a new payment method first when a payment failed", async () => {
		mocks.summary = summary({ subscriptionStatus: "past_due", usage: usage({ weeklyUsedMinutes: 170 * 60 }) });
		mocks.client.createBillingPortal.mockResolvedValue({ url: "https://billing.stripe.test/p" });
		const user = userEvent.setup();
		renderUsage();
		const banner = screen.getByRole("alert");
		expect(within(banner).queryByRole("button", { name: "Upgrade" })).not.toBeInTheDocument();
		await user.click(within(banner).getByRole("button", { name: "Update payment" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://billing.stripe.test/p"));
	});

	it("points to archiving when the plan runs no more sessions at once", async () => {
		mocks.summary = summary({ usage: usage({ runningWorkers: 47, activeWorkers: 80 }) });
		const user = userEvent.setup();
		renderUsage();
		const banner = screen.getByRole("status");
		expect(banner).toHaveTextContent("All 50 sessions your plan runs at once are in use. Pause or archive one to start another.");
		await user.click(within(banner).getByRole("button", { name: "Archive" }));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/sessions" });
	});

	it("shows only the plan and Upgrade on Free, and nothing where plans don't apply", () => {
		mocks.summary = summary({ plan: "free", entitled: false, subscriptionStatus: undefined, limits: undefined, usage: undefined });
		const view = renderUsage();
		expect(screen.getByText("Free")).toBeInTheDocument();
		expect(screen.getByText("Cloud sessions need a paid plan.")).toBeInTheDocument();
		expect(screen.queryByRole("meter")).not.toBeInTheDocument();
		expect(mocks.dailyEnabled.every((enabled) => !enabled)).toBe(true);
		view.unmount();

		mocks.selfServe = false;
		const { container } = renderUsage();
		expect(container).toBeEmptyDOMElement();
	});

	it("says the plan and credits failed to load, and retries", async () => {
		mocks.summary = undefined;
		mocks.billingFailed = true;
		const user = userEvent.setup();
		renderUsage();
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load billing.");
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(mocks.refetchBilling).toHaveBeenCalled();
	});
});

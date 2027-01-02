import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { cloudBillingSummaryKey } from "../../lib/cloud-offering";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpBillingSummary } from "../../lib/cloud-cp/types";
import { CloudPlanUsage } from "../usage/CloudPlanUsage";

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
vi.mock("../../hooks/useCloudDailyUsage", () => ({ useCloudDailyUsage: () => ({ data: undefined, isError: false }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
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

function renderSection(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	render(
		<QueryClientProvider client={client}>
			<CloudPlanUsage now={new Date()} />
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
		await screen.findByRole("meter", { name: "This week" });
		expect(screen.queryByRole("heading", { name: "Usage credits", level: 2 })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Top up" })).not.toBeInTheDocument();
	});

	it("shows the balance and tops up a whole number of credits at the current price", async () => {
		mocks.client.getBilling.mockResolvedValue(withCredits({ enabled: true, balance: 12.5, balanceMinutes: 750, pendingMinutes: 0, overflowEnabled: false, low: false, topUp: offer }));
		mocks.client.createCreditCheckout.mockResolvedValue({ url: "https://checkout.stripe.test/cs_credits" });
		renderSection();
		const creditsHeading = await screen.findByRole("heading", { name: "Usage credits", level: 2 });
		const creditsSection = creditsHeading.closest("section")!;
		expect(creditsSection).toHaveAttribute("data-section", "credits");
		expect(within(creditsSection).getByText("12.5 credits")).toBeInTheDocument();
		fireEvent.click(within(creditsSection).getByRole("button", { name: "Top up" }));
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

	// Review 2026-12-05: the control plane lets only owners and admins change it
	// (403 for a member), so a member is offered Top up but no switch.
	it("offers a member Top up but not the switch the control plane would refuse", async () => {
		mocks.orgRole = "member";
		mocks.client.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [{ id: "org-1", role: "member" }] });
		const atLimit = subscribed().usage!;
		mocks.client.getBilling.mockResolvedValue(withCredits(
			{ enabled: true, balance: 3, balanceMinutes: 180, pendingMinutes: 0, overflowEnabled: false, low: false, topUp: offer },
			{ usage: { ...atLimit, windowUsedMinutes: 480 } },
		));
		renderSection();
		expect(await screen.findByRole("button", { name: "Top up" })).toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: "Use credits past my plan's limits" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Continue on credits" })).not.toBeInTheDocument();
	});

	// Running on credits extends a plan: without one (Free) the control plane pauses at the limit either way.
	it("offers no switch to an account without a plan", async () => {
		mocks.client.getBilling.mockResolvedValue(withCredits(
			{ enabled: true, balance: 3, balanceMinutes: 180, pendingMinutes: 0, overflowEnabled: false, low: false, topUp: offer },
			{ plan: "free", entitled: false, subscriptionStatus: undefined, limits: undefined },
		));
		renderSection();
		expect(await screen.findByRole("button", { name: "Top up" })).toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: "Use credits past my plan's limits" })).not.toBeInTheDocument();
	});

	// Review 2026-12-05: off past the limit pauses the sessions running on credits.
	it("asks before turning it off past the plan's limit", async () => {
		const atLimit = subscribed().usage!;
		mocks.client.getBilling.mockResolvedValue(withCredits(
			{ enabled: true, balance: 40, balanceMinutes: 2400, pendingMinutes: 0, overflowEnabled: true, low: false, topUp: offer },
			{ usage: { ...atLimit, windowUsedMinutes: 480 } },
		));
		mocks.client.setCreditOverflow.mockResolvedValue({ enabled: false });
		renderSection();
		fireEvent.click(await screen.findByRole("switch", { name: "Use credits past my plan's limits" }));
		let dialog = await screen.findByRole("dialog", { name: "Stop running on credits?" });
		expect(within(dialog).getByText("Sessions past your plan's limit pause.")).toBeInTheDocument();
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(mocks.client.setCreditOverflow).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("switch", { name: "Use credits past my plan's limits" }));
		dialog = await screen.findByRole("dialog", { name: "Stop running on credits?" });
		fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
		await waitFor(() => expect(mocks.client.setCreditOverflow).toHaveBeenCalledWith("org-1", false));
	});

	it("turns overflow off immediately and marks only the same org's other cached summaries stale", async () => {
		const credits = { enabled: true, balance: 40, balanceMinutes: 2400, pendingMinutes: 0, overflowEnabled: true, low: false, topUp: offer };
		const refresh = Promise.withResolvers<CloudCpBillingSummary>();
		mocks.client.getBilling.mockResolvedValueOnce(withCredits(credits)).mockReturnValueOnce(refresh.promise);
		mocks.client.setCreditOverflow.mockResolvedValue({ enabled: false });
		const client = new QueryClient();
		const current = cloudBillingSummaryKey("https://cp.test", "user-1", "org-1");
		const peer = cloudBillingSummaryKey("https://cp.test", "user-2", "org-1");
		const otherServer = cloudBillingSummaryKey("https://other.test", "user-2", "org-1");
		const otherOrg = cloudBillingSummaryKey("https://cp.test", "user-2", "org-2");
		const cached = withCredits(credits, { plan: "pro", limits: pro });
		for (const key of [peer, otherServer, otherOrg]) client.setQueryData(key, cached);
		renderSection(client);
		const toggle = await screen.findByRole("switch", { name: "Use credits past my plan's limits" });
		expect(toggle).toBeChecked();
		fireEvent.click(toggle);
		await waitFor(() => expect(mocks.client.setCreditOverflow).toHaveBeenCalledWith("org-1", false));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		await waitFor(() => expect(client.getQueryState(peer)?.isInvalidated).toBe(true));
		expect(client.getQueryState(current)?.fetchStatus).toBe("fetching");
		expect(client.getQueryData(current)).toMatchObject({ credits: { overflowEnabled: false } });
		await waitFor(() => expect(toggle).not.toBeChecked());
		expect(client.getQueryData(peer)).toBe(cached);
		expect(client.getQueryState(otherServer)?.isInvalidated).toBe(false);
		expect(client.getQueryState(otherOrg)?.isInvalidated).toBe(false);
		refresh.resolve(withCredits({ ...credits, overflowEnabled: false }));
		await waitFor(() => expect(client.getQueryState(current)?.fetchStatus).toBe("idle"));
		expect(toggle).not.toBeChecked();
	});

	it("refreshes the org's cached summaries when the server has disabled credits", async () => {
		const cached = withCredits({ enabled: true, balance: 40, balanceMinutes: 2400, pendingMinutes: 0, overflowEnabled: false, low: false });
		mocks.client.getBilling.mockResolvedValueOnce(cached).mockResolvedValue(subscribed());
		mocks.client.setCreditOverflow.mockRejectedValue(new CloudCpError("Credits disabled", { status: 404, code: "CREDITS_DISABLED" }));
		const client = new QueryClient();
		const peer = cloudBillingSummaryKey("https://cp.test", "user-2", "org-1");
		client.setQueryData(peer, cached);
		renderSection(client);
		fireEvent.click(await screen.findByRole("switch", { name: "Use credits past my plan's limits" }));
		await waitFor(() => expect(screen.queryByRole("switch", { name: "Use credits past my plan's limits" })).not.toBeInTheDocument());
		expect(client.getQueryState(peer)?.isInvalidated).toBe(true);
		expect(client.getQueryData(peer)).toBe(cached);
	});

	// Review 2026-12-05: with nothing to spend, running on credits starts nothing.
	it("opens Top up when Continue on credits finds no credits", async () => {
		const atLimit = subscribed().usage!;
		mocks.client.getBilling.mockResolvedValue(withCredits(
			{ enabled: true, balance: 0, balanceMinutes: 0, pendingMinutes: 0, overflowEnabled: false, low: true, topUp: offer },
			{ usage: { ...atLimit, weeklyUsedMinutes: 1200 } },
		));
		mocks.client.setCreditOverflow.mockResolvedValue({ enabled: true });
		renderSection();
		fireEvent.click(await screen.findByRole("button", { name: "Continue on credits" }));
		await waitFor(() => expect(mocks.client.setCreditOverflow).toHaveBeenCalledWith("org-1", true));
		expect(await screen.findByRole("dialog", { name: "Top up credits" })).toBeInTheDocument();
	});

	// A role the renderer does not know shows the switch; the control plane's refusal is worded.
	it("says why the control plane refused the switch for the person's role", async () => {
		mocks.client.getBilling.mockResolvedValue(withCredits({ enabled: true, balance: 40, balanceMinutes: 2400, pendingMinutes: 0, overflowEnabled: false, low: false, topUp: offer }));
		mocks.client.setCreditOverflow.mockRejectedValue(new CloudCpError("Only organization owners and admins can turn Continue on credits on or off.", { status: 403, code: "ORG_ADMIN_REQUIRED" }));
		renderSection();
		fireEvent.click(await screen.findByRole("switch", { name: "Use credits past my plan's limits" }));
		expect(await screen.findByText("Only organization owners and admins can turn Continue on credits on or off.")).toBeInTheDocument();
	});

	// Review 2026-12-05: a balance of one read "1 credits".
	it("says one credit in the singular", async () => {
		mocks.client.getBilling.mockResolvedValue(withCredits({ enabled: true, balance: 1, balanceMinutes: 60, pendingMinutes: 0, overflowEnabled: false, low: true, topUp: { ...offer, minCredits: 1 } }));
		renderSection();
		expect(await screen.findByText("1 credit")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Top up" }));
		fireEvent.change(await screen.findByLabelText("Credits"), { target: { value: "1" } });
		expect(screen.getByText("1 credit = $1")).toBeInTheDocument();
	});

	// Review 2026-12-05: an account that does not use credits was told to try again.
	it("says why a top-up is refused for an account that does not use credits", async () => {
		mocks.client.getBilling.mockResolvedValue(withCredits({ enabled: true, balance: 0, balanceMinutes: 0, pendingMinutes: 0, overflowEnabled: false, low: true, topUp: offer }));
		mocks.client.createCreditCheckout.mockRejectedValue(new CloudCpError("This organization does not use credits.", { status: 409, code: "CREDITS_NOT_APPLICABLE" }));
		renderSection();
		fireEvent.click(await screen.findByRole("button", { name: "Top up" }));
		fireEvent.click(await screen.findByRole("button", { name: "Continue to payment" }));
		expect(await screen.findByText("This organization does not use credits.")).toBeInTheDocument();
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});
});

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import type { CloudCpBillingSummary } from "../../lib/cloud-cp/types";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { takeUpgradeSignIn, useReturnToUpgradeAfterSignIn } from "../../lib/cloud-upgrade";
import { useUiStore } from "../../stores/ui-store";
import { BillingSection } from "./BillingSection";

const mocks = vi.hoisted(() => ({
	client: {
		getBilling: vi.fn(),
		createBillingCheckout: vi.fn(),
		createBillingPortal: vi.fn(),
		resetBillingUsage: vi.fn(),
		me: vi.fn(),
		getPublicPlans: vi.fn(),
		getPublicFreeCloud: vi.fn(),
	},
	status: "authenticated",
	signIn: vi.fn(),
	openExternal: vi.fn(),
	orgRole: "owner",
	orgId: "org-1",
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: mocks.status, signIn: mocks.signIn }) }));
vi.mock("../../hooks/useCloudLocalAuth", () => ({ useCloudLocalAuth: () => ({ available: false }) }));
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

function card(plan: string): HTMLElement {
	const found = screen.getAllByTestId("plan-card").find((element) => element.dataset.plan === plan);
	if (!found) throw new Error(`no ${plan} card`);
	return found;
}

/** The card once the plans have loaded, in whatever language the page is in. */
async function findCard(plan: string): Promise<HTMLElement> {
	await screen.findAllByTestId("plan-card");
	return card(plan);
}

describe("BillingSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.orgRole = "owner";
		mocks.orgId = "org-1";
		mocks.status = "authenticated";
		mocks.client.getPublicFreeCloud.mockResolvedValue({ enabled: false, minutesTotal: 0 });
		// An older control plane without `offering`: the billing mode comes from
		// the /billing summary (the fallback path).
		mocks.client.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [{ id: "org-1", role: "owner" }] });
	});

	it("shows Free, Starter, Pro and Enterprise with Starter recommended and Free current, and opens Checkout", async () => {
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans });
		mocks.client.createBillingCheckout.mockResolvedValue({ url: "https://checkout.stripe.test/cs_1" });
		renderSection();
		await screen.findByText("Starter");
		expect(screen.getAllByTestId("plan-card")).toHaveLength(4);
		expect(within(card("free")).getByText("Current")).toBeInTheDocument();
		expect(within(card("starter")).getByText("Recommended")).toBeInTheDocument();
		expect(within(card("starter")).queryByText("Current")).not.toBeInTheDocument();
		expect(within(card("starter")).getByText("$20")).toBeInTheDocument();
		expect(within(card("starter")).getByText("/ month")).toBeInTheDocument();
		expect(within(card("starter")).getByText("2 simultaneous cloud agents")).toBeInTheDocument();
		expect(within(card("pro")).getByText("4 simultaneous cloud agents")).toBeInTheDocument();
		expect(within(card("pro")).queryByText("16 sessions in total")).not.toBeInTheDocument();
		// Session-hour windows and resets stay on the Usage section, not the plan cards.
		expect(within(card("pro")).queryByText("16 session hours every 6 h")).not.toBeInTheDocument();
		expect(within(card("starter")).queryByText("1 usage reset a month")).not.toBeInTheDocument();
		expect(screen.queryByText("Usage")).not.toBeInTheDocument();
		fireEvent.click(within(card("starter")).getByRole("button", { name: "Upgrade" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://checkout.stripe.test/cs_1"));
		expect(mocks.client.createBillingCheckout).toHaveBeenCalledWith("org-1", "starter");
	});

	it("lists the free minutes on Free while the free hour lasts, and No cloud agents once it is used", async () => {
		const freeCloud = { enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 19, minutesLeft: 41, exhausted: false, idlePauseMinutes: 5 };
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans, freeCloud });
		const view = render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<BillingSection />
			</QueryClientProvider>,
		);
		const free = await findCard("free");
		expect(within(free).getByText("41 free minutes in Orchestrator Cloud, no card")).toBeInTheDocument();
		expect(within(free).queryByText("No cloud agents")).not.toBeInTheDocument();
		view.unmount();

		mocks.client.getBilling.mockResolvedValue({
			enabled: true, exempt: false, plan: "free", entitled: false, plans,
			freeCloud: { ...freeCloud, eligible: false, exhausted: true, minutesUsed: 60, minutesLeft: 0 },
		});
		renderSection();
		const used = await findCard("free");
		expect(within(used).getByText("No cloud agents")).toBeInTheDocument();
		expect(within(used).queryByText(/free minutes in Orchestrator Cloud/)).not.toBeInTheDocument();
	});

	it("offers the free trial on the plan the control plane marks, and Checkout starts it", async () => {
		const trialPlans = [{ ...plans[0], trialDays: 7 }, plans[1]];
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans: trialPlans });
		mocks.client.createBillingCheckout.mockResolvedValue({ url: "https://checkout.stripe.test/cs_trial" });
		renderSection();
		await screen.findByText("Starter");
		expect(within(card("starter")).queryByRole("button", { name: "Upgrade" })).not.toBeInTheDocument();
		// Pro has no trial, so it keeps the ordinary label.
		expect(within(card("pro")).getByRole("button", { name: "Upgrade" })).toBeInTheDocument();
		fireEvent.click(within(card("starter")).getByRole("button", { name: "Start 7-day trial" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://checkout.stripe.test/cs_trial"));
		expect(mocks.client.createBillingCheckout).toHaveBeenCalledWith("org-1", "starter");
	});

	// The contract allows any trialDays from 1, so every language must read right for 1 as well as 7.
	it.each([
		["en", 1, "Start 1-day trial"],
		["en", 7, "Start 7-day trial"],
		["de", 1, "1 Tag kostenlos testen"],
		["de", 7, "7 Tage kostenlos testen"],
		["es", 1, "Prueba gratis de 1 día"],
		["es", 7, "Prueba gratis de 7 días"],
		["fr", 1, "Essai gratuit de 1 jour"],
		["fr", 7, "Essai gratuit de 7 jours"],
		["pt-BR", 1, "Iniciar teste de 1 dia"],
		["pt-BR", 7, "Iniciar teste de 7 dias"],
		["ru", 1, "1 день бесплатно"],
		["ru", 3, "3 дня бесплатно"],
		["ru", 7, "7 дней бесплатно"],
		["ja", 7, "7日間無料で試す"],
		["ko", 7, "7일 무료 체험 시작"],
		["zh-CN", 7, "开始 7 天试用"],
	] as const)("labels a %s trial of %i days with the right plural", async (locale, days, label) => {
		await appI18n.changeLanguage(locale);
		mocks.client.getBilling.mockResolvedValue({
			enabled: true, exempt: false, plan: "free", entitled: false, plans: [{ ...plans[0], trialDays: days }, plans[1]],
		});
		renderSection();
		expect(await within(await findCard("starter")).findByRole("button", { name: label })).toBeInTheDocument();
	});

	it("keeps the trial status short enough for the narrowest plan card in Russian", async () => {
		await appI18n.changeLanguage("ru");
		mocks.client.getBilling.mockResolvedValue(subscribed({ subscriptionStatus: "trialing", currentPeriodEnd: "2026-11-23T09:00:00Z" }));
		renderSection();
		// "Пробный период" wraps beside the plan name at a 1024 px window; the status reads like "Текущий".
		expect(await within(await findCard("starter")).findByText("Пробный")).toBeInTheDocument();
	});

	it("never offers the trial to an org that already has a plan, even if the control plane marks one", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({ plans: [{ ...plans[0], trialDays: 7 }, { ...plans[1], trialDays: 7 }] }));
		renderSection();
		await findCard("starter");
		expect(within(card("starter")).getByRole("button", { name: "Manage" })).toBeInTheDocument();
		expect(within(card("pro")).getByRole("button", { name: "Switch" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /trial/i })).not.toBeInTheDocument();
	});

	it("shows members the trial plan without a button to start it", async () => {
		mocks.orgRole = "member";
		mocks.client.getBilling.mockResolvedValue({
			enabled: true, exempt: false, plan: "free", entitled: false, plans: [{ ...plans[0], trialDays: 7 }, plans[1]],
		});
		renderSection();
		await screen.findByText("Starter");
		expect(within(card("starter")).queryByRole("button")).not.toBeInTheDocument();
		expect(screen.getByText("Only organization admins can manage billing.")).toBeInTheDocument();
	});

	it("says the card is charged when a free trial ends, and links to Manage billing", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({ subscriptionStatus: "trialing", currentPeriodEnd: "2026-11-23T09:00:00Z" }));
		mocks.client.createBillingPortal.mockResolvedValue({ url: "https://billing.stripe.test/p_trial" });
		renderSection();
		expect(await screen.findByText(/^Your Starter free trial ends on .+\. Your card will be charged then unless you cancel in Manage billing\.$/)).toBeInTheDocument();
		// A trial is a live subscription: the plan is current, says it is a trial, and changes go through the portal.
		expect(within(card("starter")).getByText("Free trial")).toBeInTheDocument();
		expect(within(card("starter")).queryByText("Current")).not.toBeInTheDocument();
		expect(card("starter")).toHaveAttribute("aria-current", "true");
		expect(within(card("starter")).getByRole("button", { name: "Manage" })).toBeInTheDocument();
		expect(within(card("pro")).getByRole("button", { name: "Switch" })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Manage billing" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://billing.stripe.test/p_trial"));
		expect(mocks.client.createBillingPortal).toHaveBeenCalledWith("org-1");
		expect(mocks.client.createBillingCheckout).not.toHaveBeenCalled();
	});

	it("still says a trial is running when the control plane sends no end date", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({ subscriptionStatus: "trialing", currentPeriodEnd: undefined }));
		renderSection();
		expect(await screen.findByText("You're on a Starter free trial. Your card will be charged when it ends unless you cancel in Manage billing.")).toBeInTheDocument();
	});

	it("explains Free after a trial or plan ends, and offers plans without a second trial", async () => {
		// What the control plane serves once a canceled trial ends: Free, not entitled, the trial used.
		mocks.client.getBilling.mockResolvedValue({
			enabled: true, exempt: false, plan: "free", subscriptionStatus: "canceled", entitled: false,
			currentPeriodEnd: "2026-11-23T09:00:00Z", plans,
		});
		renderSection();
		expect(await screen.findByText("Your plan has ended, so you're on Free. Choose a plan to run cloud agents again. Paused sessions are kept.")).toBeInTheDocument();
		expect(within(card("free")).getByText("Current")).toBeInTheDocument();
		expect(within(card("starter")).getByRole("button", { name: "Upgrade" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /trial/i })).not.toBeInTheDocument();
		expect(screen.queryByText("Usage")).not.toBeInTheDocument();
	});

	it("says nothing about an ended plan to an org that never subscribed", async () => {
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans });
		renderSection();
		await screen.findByText("Starter");
		expect(screen.queryByText(/has ended/)).not.toBeInTheDocument();
	});

	it("re-reads the plan when Checkout says the org already has one, as when a trial just started elsewhere", async () => {
		mocks.client.getBilling
			.mockResolvedValueOnce({ enabled: true, exempt: false, plan: "free", entitled: false, plans: [{ ...plans[0], trialDays: 7 }, plans[1]] })
			.mockResolvedValue(subscribed({ subscriptionStatus: "trialing", currentPeriodEnd: "2026-11-23T09:00:00Z", plans }));
		mocks.client.createBillingCheckout.mockRejectedValue(new CloudCpError("conflict", { status: 409, code: "ALREADY_SUBSCRIBED" }));
		renderSection();
		await screen.findByText("Starter");
		fireEvent.click(within(card("starter")).getByRole("button", { name: "Start 7-day trial" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("This organization already has a plan. Use Manage billing to change it.");
		expect(await within(card("starter")).findByRole("button", { name: "Manage" })).toBeInTheDocument();
		expect(within(card("starter")).getByText("Free trial")).toBeInTheDocument();
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});

	it("says a just-finished Checkout will show, and re-reads the plan", async () => {
		mocks.client.getBilling
			.mockResolvedValueOnce({ enabled: true, exempt: false, plan: "free", entitled: false, plans })
			.mockResolvedValue(subscribed());
		mocks.client.createBillingCheckout.mockRejectedValue(new CloudCpError("conflict", { status: 409, code: "CHECKOUT_COMPLETED" }));
		renderSection();
		await screen.findByText("Starter");
		fireEvent.click(within(card("pro")).getByRole("button", { name: "Upgrade" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Your checkout just finished. Your plan will show here in a moment.");
		expect(await within(card("starter")).findByRole("button", { name: "Manage" })).toBeInTheDocument();
	});

	it("tells members when a trial ends without the Manage billing button", async () => {
		mocks.orgRole = "member";
		mocks.client.getBilling.mockResolvedValue(subscribed({ subscriptionStatus: "trialing", currentPeriodEnd: "2026-11-23T09:00:00Z" }));
		renderSection();
		expect(await screen.findByText(/^Your Starter free trial ends on /)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Manage billing" })).not.toBeInTheDocument();
	});

	it("shows only the cancellation notice for a trial set to cancel", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({
			subscriptionStatus: "trialing", currentPeriodEnd: "2026-11-23T09:00:00Z", cancelAt: "2026-11-23T09:00:00Z",
		}));
		renderSection();
		expect(await screen.findByText(/^Your Starter plan ends on .+\. You'll move to Free then\.$/)).toBeInTheDocument();
		expect(screen.queryByText(/free trial ends/)).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Manage billing" })).not.toBeInTheDocument();
		// It is still a trial until it ends.
		expect(within(card("starter")).getByText("Free trial")).toBeInTheDocument();
	});

	it("lists what each plan includes and books Enterprise with the founders", async () => {
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans });
		renderSection();
		await screen.findByText("Starter");
		expect(within(card("free")).getByText("Any supported coding agent, including Claude Code, Codex and Cursor")).toBeInTheDocument();
		expect(within(card("free")).getByText("Unlimited local agents on your machine")).toBeInTheDocument();
		expect(within(card("free")).getByText("No cloud agents")).toBeInTheDocument();
		expect(within(card("free")).getByText("2 devices logged in at once")).toBeInTheDocument();
		expect(within(card("free")).getByText("Connect on the same network, or from anywhere with Tailscale or the HTTPS tunnel")).toBeInTheDocument();
		expect(within(card("free")).queryByRole("list", { name: "Cloud agents" })).not.toBeInTheDocument();
		expect(within(card("starter")).getByText("Agents keep working when your computer sleeps")).toBeInTheDocument();
		expect(within(card("starter")).getByText("Cloud relay for seamless connectivity across devices")).toBeInTheDocument();
		expect(within(card("starter")).getByText("Unlimited devices, including mobile (bring your own)")).toBeInTheDocument();
		// Plan limits only cap cloud agents, so they sit under their own label.
		const starterCloud = within(card("starter")).getByRole("list", { name: "Cloud agents" });
		expect(within(starterCloud).getByText("1 cloud project")).toBeInTheDocument();
		expect(within(starterCloud).getByText("2 simultaneous cloud agents")).toBeInTheDocument();
		expect(within(starterCloud).queryByText("8 sessions in total")).not.toBeInTheDocument();
		expect(within(starterCloud).queryByText("Agents keep working when your computer sleeps")).not.toBeInTheDocument();
		expect(within(within(card("pro")).getByRole("list", { name: "Cloud agents" })).getByText("4 simultaneous cloud agents")).toBeInTheDocument();
		const enterpriseCloud = within(card("enterprise")).getByRole("list", { name: "Cloud agents" });
		expect(within(enterpriseCloud).getByText("Unlimited cloud projects")).toBeInTheDocument();
		expect(within(enterpriseCloud).getByText("Unlimited simultaneous cloud agents")).toBeInTheDocument();
		expect(within(card("enterprise")).getByText("Collaborate on cloud agents")).toBeInTheDocument();
		// Bring-your-own Coder is a Pro feature.
		expect(within(card("pro")).getByText("Bring your own Coder deployment")).toBeInTheDocument();
		expect(within(card("enterprise")).queryByText("Bring your own Coder deployment")).not.toBeInTheDocument();
		expect(within(card("starter")).queryByText(/Coder/)).not.toBeInTheDocument();
		expect(within(card("pro")).getByText("Everything in Starter")).toBeInTheDocument();
		expect(within(card("pro")).queryByText("Agents keep working when your computer sleeps")).not.toBeInTheDocument();
		const enterprise = card("enterprise");
		expect(within(enterprise).getByText("Custom pricing")).toBeInTheDocument();
		expect(within(enterprise).queryByText("Current")).not.toBeInTheDocument();
		fireEvent.click(within(enterprise).getByRole("button", { name: "Talk to founder" }));
		expect(mocks.openExternal).toHaveBeenCalledWith("https://cal.com/agentwrapper/ao-design-partner?overlayCalendar=true");
		expect(mocks.client.createBillingCheckout).not.toHaveBeenCalled();
	});

	it("marks the subscribed plan current and leaves usage to the Usage page", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed());
		renderSection();
		await findCard("starter");
		expect(within(card("starter")).getByText("Current")).toBeInTheDocument();
		expect(within(card("free")).queryByText("Current")).not.toBeInTheDocument();
		expect(screen.queryByText("Recommended")).not.toBeInTheDocument();
		expect(within(card("starter")).getByRole("button", { name: "Manage" })).toBeInTheDocument();
		expect(within(card("pro")).getByRole("button", { name: "Switch" })).toBeInTheDocument();
		expect(screen.queryByText("Last 6 hours")).not.toBeInTheDocument();
		expect(screen.queryByRole("meter")).not.toBeInTheDocument();
	});

	it("switching plans goes through the Customer Portal", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed());
		mocks.client.createBillingPortal.mockResolvedValue({ url: "https://billing.stripe.test/p_1" });
		renderSection();
		await findCard("starter");
		fireEvent.click(within(card("pro")).getByRole("button", { name: "Switch" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://billing.stripe.test/p_1"));
		expect(mocks.client.createBillingCheckout).not.toHaveBeenCalled();
	});

	it("downgrading to Free opens the portal on cancelling the plan", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed());
		mocks.client.createBillingPortal.mockResolvedValue({ url: "https://billing.stripe.test/cancel" });
		renderSection();
		await findCard("starter");
		fireEvent.click(within(card("free")).getByRole("button", { name: "Downgrade" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://billing.stripe.test/cancel"));
		expect(mocks.client.createBillingPortal).toHaveBeenCalledWith("org-1", "cancel");
	});

	it("says when a cancelled plan ends and offers to keep it", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({ cancelAt: "2026-11-10T09:00:00Z" }));
		mocks.client.createBillingPortal.mockResolvedValue({ url: "https://billing.stripe.test/p_1" });
		renderSection();
		expect(await screen.findByText(/^Your Starter plan ends on .+\. You'll move to Free then\.$/)).toBeInTheDocument();
		expect(within(card("starter")).getByText("Current")).toBeInTheDocument();
		// When Free starts is a status, so it is plain text in the Free row, not a
		// disabled button.
		expect(within(card("free")).getByText(/^Starts /)).toBeInTheDocument();
		expect(within(card("free")).queryByRole("button", { name: /^Starts / })).not.toBeInTheDocument();
		expect(within(card("free")).queryByRole("button", { name: "Downgrade" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Keep Starter" }));
		await waitFor(() => expect(mocks.client.createBillingPortal).toHaveBeenCalledWith("org-1"));
	});

	it("explains when only admins may manage billing", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed());
		mocks.client.createBillingPortal.mockRejectedValue(new CloudCpError("forbidden", { status: 403, code: "forbidden" }));
		renderSection();
		await findCard("starter");
		fireEvent.click(within(card("starter")).getByRole("button", { name: "Manage" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Only organization admins can manage billing.");
	});

	it("hides plan actions from members who are not admins", async () => {
		mocks.orgRole = "member";
		mocks.client.getBilling.mockResolvedValue(subscribed());
		renderSection();
		await findCard("starter");
		expect(screen.getAllByTestId("plan-card")).toHaveLength(4);
		expect(within(card("starter")).queryByRole("button")).not.toBeInTheDocument();
		expect(within(card("pro")).queryByRole("button")).not.toBeInTheDocument();
		expect(screen.getByText("Only organization admins can manage billing.")).toBeInTheDocument();
	});

	it("tells members when a cancelled plan ends without offering to keep it", async () => {
		mocks.orgRole = "member";
		mocks.client.getBilling.mockResolvedValue(subscribed({ cancelAt: "2026-11-10T09:00:00Z" }));
		renderSection();
		expect(await screen.findByText(/^Your Starter plan ends on .+\. You'll move to Free then\.$/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Keep Starter" })).not.toBeInTheDocument();
		expect(within(card("free")).queryByRole("button", { name: "Downgrade" })).not.toBeInTheDocument();
	});

	it("shows no plans to a contract org and never reads /billing", async () => {
		mocks.client.me.mockResolvedValue({
			user: { id: "user-1" }, organizations: [{ id: "org-1", role: "owner" }],
			offering: { providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b", features: [] },
		});
		renderSection();
		expect(await screen.findByText("Your organization's plan is managed by your administrator.")).toBeInTheDocument();
		expect(screen.queryByTestId("plan-card")).not.toBeInTheDocument();
		expect(mocks.client.getBilling).not.toHaveBeenCalled();
	});

	it("shows plans from the server offering for a self-serve org", async () => {
		mocks.client.me.mockResolvedValue({
			user: { id: "user-1" }, organizations: [{ id: "org-1", role: "owner" }],
			offering: { providers: ["freestyle"], defaultProvider: "freestyle", billingMode: "self_serve", kind: "b2c", features: [] },
		});
		mocks.client.getBilling.mockResolvedValue(subscribed({ billingMode: "self_serve" }));
		renderSection();
		await findCard("starter");
		expect(screen.getAllByTestId("plan-card")).toHaveLength(4);
	});

	it("reads an exempt org as contract on an older control plane", async () => {
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: true, plan: "internal", entitled: true, plans });
		renderSection();
		expect(await screen.findByText("Your organization's plan is managed by your administrator.")).toBeInTheDocument();
		expect(screen.queryByTestId("plan-card")).not.toBeInTheDocument();
	});

	it("says so plainly when billing is off", async () => {
		mocks.client.getBilling.mockResolvedValue({ enabled: false, exempt: false, plan: "", entitled: false, plans: [] });
		renderSection();
		expect(await screen.findByText("Billing isn't enabled on this server.")).toBeInTheDocument();
	});
});

describe("BillingSection yearly billing", () => {
	const yearlyPlans = [
		{ ...plans[0], yearly: { id: "price_1y", unitAmount: 20000, currency: "usd", interval: "year" } },
		{ ...plans[1], yearly: { id: "price_2y", unitAmount: 40000, currency: "usd", interval: "year" } },
	];

	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.orgRole = "owner";
		mocks.orgId = "org-1";
		mocks.client.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [{ id: "org-1", role: "owner" }] });
	});

	function chooseInterval(name: "Monthly" | RegExp) {
		// Radix tabs activate on mouse down, as a press does.
		fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });
	}

	it("shows no billing period choice when the control plane sells no yearly prices", async () => {
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans });
		renderSection();
		await findCard("starter");
		expect(screen.queryByRole("tablist", { name: "Billing period" })).not.toBeInTheDocument();
	});

	it("switches the cards to yearly prices and opens a yearly Checkout", async () => {
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans: yearlyPlans });
		mocks.client.createBillingCheckout.mockResolvedValue({ url: "https://checkout.stripe.test/cs_year" });
		renderSection();
		await findCard("starter");
		expect(screen.getByRole("tab", { name: "Monthly" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("tab", { name: /Yearly/ })).toHaveTextContent("Save 17%");
		expect(within(card("starter")).getByText("$20")).toBeInTheDocument();

		chooseInterval(/Yearly/);
		expect(screen.getByRole("tab", { name: /Yearly/ })).toHaveAttribute("aria-selected", "true");
		expect(within(card("starter")).getByText("$200")).toBeInTheDocument();
		expect(within(card("starter")).getByText("/ year")).toBeInTheDocument();
		expect(within(card("pro")).getByText("$400")).toBeInTheDocument();
		expect(within(card("free")).getByText("/ year")).toBeInTheDocument();
		fireEvent.click(within(card("pro")).getByRole("button", { name: "Upgrade" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://checkout.stripe.test/cs_year"));
		expect(mocks.client.createBillingCheckout).toHaveBeenCalledWith("org-1", "pro", { interval: "year" });

		// Back to monthly, Checkout sends the plan alone, as before.
		chooseInterval("Monthly");
		expect(within(card("starter")).getByText("$20")).toBeInTheDocument();
		fireEvent.click(within(card("starter")).getByRole("button", { name: "Upgrade" }));
		await waitFor(() => expect(mocks.client.createBillingCheckout).toHaveBeenLastCalledWith("org-1", "starter"));
	});

	it("keeps a plan not sold yearly at its monthly price in the yearly view", async () => {
		mocks.client.getBilling.mockResolvedValue({
			enabled: true, exempt: false, plan: "free", entitled: false, plans: [yearlyPlans[0], plans[1]],
		});
		mocks.client.createBillingCheckout.mockResolvedValue({ url: "https://checkout.stripe.test/cs_pro" });
		renderSection();
		await findCard("pro");
		chooseInterval(/Yearly/);
		expect(within(card("pro")).getByText("$40")).toBeInTheDocument();
		expect(within(card("pro")).getByText("/ month")).toBeInTheDocument();
		fireEvent.click(within(card("pro")).getByRole("button", { name: "Upgrade" }));
		await waitFor(() => expect(mocks.client.createBillingCheckout).toHaveBeenCalledWith("org-1", "pro"));
	});

	it("offers the trial of the price shown", async () => {
		mocks.client.getBilling.mockResolvedValue({
			enabled: true, exempt: false, plan: "free", entitled: false,
			plans: [{ ...yearlyPlans[0], trialDays: 7 }, yearlyPlans[1]],
		});
		renderSection();
		await findCard("starter");
		expect(within(card("starter")).getByRole("button", { name: "Start 7-day trial" })).toBeInTheDocument();
		chooseInterval(/Yearly/);
		expect(within(card("starter")).getByRole("button", { name: "Upgrade" })).toBeInTheDocument();
	});

	it("opens on a yearly subscriber's own plan, with its renewal, and switches period in the Portal", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({ plans: yearlyPlans, billingInterval: "year" }));
		mocks.client.createBillingPortal.mockResolvedValue({ url: "https://billing.stripe.test/p_1" });
		renderSection();
		await findCard("starter");
		expect(screen.getByRole("tab", { name: /Yearly/ })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByText(/Your Starter plan renews yearly on/)).toBeInTheDocument();
		expect(within(card("starter")).getByText("Current")).toBeInTheDocument();
		expect(within(card("starter")).getByRole("button", { name: "Manage" })).toBeInTheDocument();
		expect(within(card("pro")).getByRole("button", { name: "Switch" })).toBeInTheDocument();

		chooseInterval("Monthly");
		expect(within(card("starter")).queryByText("Current")).not.toBeInTheDocument();
		fireEvent.click(within(card("starter")).getByRole("button", { name: "Switch to monthly" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://billing.stripe.test/p_1"));
		expect(mocks.client.createBillingPortal).toHaveBeenCalledWith("org-1");
		expect(mocks.client.createBillingCheckout).not.toHaveBeenCalled();
	});

	it("offers a monthly subscriber the switch to yearly", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({ plans: yearlyPlans, billingInterval: "month" }));
		renderSection();
		await findCard("starter");
		expect(screen.getByText(/Your Starter plan renews monthly on/)).toBeInTheDocument();
		expect(within(card("starter")).getByText("Current")).toBeInTheDocument();
		chooseInterval(/Yearly/);
		expect(within(card("starter")).getByRole("button", { name: "Switch to yearly" })).toBeInTheDocument();
	});

	it("states no renewal when the control plane does not report the interval", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed());
		renderSection();
		await findCard("starter");
		expect(screen.queryByText(/renews/)).not.toBeInTheDocument();
	});

	const yearlyOf = (plan: (typeof plans)[number], yearly: Record<string, unknown>) => ({
		...plan, yearly: { id: `${plan.id}y`, unitAmount: plan.unitAmount * 10, currency: plan.currency, interval: "year", ...yearly },
	});

	// Starter saves 17% (200 against 240) throughout; the other plan varies.
	it.each<[string, unknown[], string | null]>([
		["every plan saves the same", yearlyPlans, "Save 17%"],
		["plans save different amounts", [yearlyPlans[0], yearlyOf(plans[1], { unitAmount: 38400 })], "Save up to 20%"],
		["one plan costs more yearly", [yearlyPlans[0], yearlyOf(plans[1], { unitAmount: 50000 })], "Save up to 17%"],
		["the yearly price is above twelve months", [yearlyOf(plans[0], { unitAmount: 25000 })], null],
		["the yearly price is in another currency", [yearlyOf(plans[0], { currency: "eur" })], null],
		["the yearly price bills monthly", [yearlyOf(plans[0], { unitAmount: 2000, interval: "month" })], null],
		["the plan's own price is not monthly", [{ ...yearlyPlans[0], interval: "week" }], null],
		["Stripe could not read the yearly price", [yearlyOf(plans[0], { unitAmount: 0, currency: "", interval: "" })], null],
	])("labels the yearly saving when %s", async (_case, offers, label) => {
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans: offers });
		renderSection();
		await findCard("starter");
		const tab = screen.getByRole("tab", { name: /Yearly/ });
		if (label) expect(tab).toHaveTextContent(new RegExp(`^Yearly${label}$`));
		else expect(tab).toHaveTextContent(/^Yearly$/);
	});

	it("keeps a yearly subscriber's plan current once that plan is no longer sold yearly", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({ plans: [plans[0], yearlyPlans[1]], billingInterval: "year" }));
		mocks.client.createBillingPortal.mockResolvedValue({ url: "https://billing.stripe.test/p_1" });
		renderSection();
		await findCard("starter");
		expect(screen.getByRole("tab", { name: /Yearly/ })).toHaveAttribute("aria-selected", "true");
		// Its only price is monthly, so the card shows that, current, in both views.
		expect(within(card("starter")).getByText("Current")).toBeInTheDocument();
		expect(within(card("starter")).queryByRole("button", { name: "Switch to monthly" })).not.toBeInTheDocument();
		chooseInterval("Monthly");
		expect(within(card("starter")).getByText("Current")).toBeInTheDocument();
		expect(within(card("pro")).getByRole("button", { name: "Switch" })).toBeInTheDocument();
		fireEvent.click(within(card("starter")).getByRole("button", { name: "Manage" }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://billing.stripe.test/p_1"));
		expect(mocks.client.createBillingCheckout).not.toHaveBeenCalled();
	});

	it("keeps a yearly subscriber's plan current on a control plane that sells nothing yearly", async () => {
		mocks.client.getBilling.mockResolvedValue(subscribed({ billingInterval: "year" }));
		renderSection();
		await findCard("starter");
		expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
		expect(within(card("starter")).getByText("Current")).toBeInTheDocument();
		expect(within(card("starter")).getByRole("button", { name: "Manage" })).toBeInTheDocument();
		expect(screen.getByText(/Your Starter plan renews yearly on/)).toBeInTheDocument();
	});

	it("follows each org's own billing period after an org switch", async () => {
		mocks.client.me.mockResolvedValue({
			user: { id: "user-1" }, organizations: [{ id: "org-1", role: "owner" }, { id: "org-2", role: "owner" }],
		});
		mocks.client.getBilling.mockImplementation(async (orgId: string) => orgId === "org-1"
			? { enabled: true, exempt: false, plan: "free", entitled: false, plans: yearlyPlans }
			: subscribed({ plans: yearlyPlans, billingInterval: "month" }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const tree = () => (
			<QueryClientProvider client={queryClient}>
				<BillingSection />
			</QueryClientProvider>
		);
		const view = render(tree());
		await findCard("starter");
		chooseInterval(/Yearly/);
		expect(within(card("starter")).getByText("$200")).toBeInTheDocument();

		// The yearly choice was org-1's: org-2 pays monthly, so its cards open on monthly.
		mocks.orgId = "org-2";
		view.rerender(tree());
		await waitFor(() => expect(within(card("starter")).getByText("Current")).toBeInTheDocument());
		expect(screen.getByRole("tab", { name: "Monthly" })).toHaveAttribute("aria-selected", "true");
		expect(within(card("starter")).getByText("$20")).toBeInTheDocument();
	});

	it("reads the plans again when Checkout says the yearly price is no longer sold", async () => {
		mocks.client.getBilling
			.mockResolvedValueOnce({ enabled: true, exempt: false, plan: "free", entitled: false, plans: yearlyPlans })
			.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans });
		mocks.client.createBillingCheckout.mockRejectedValue(new CloudCpError("unprocessable", { status: 422, code: "UNKNOWN_PLAN" }));
		renderSection();
		await findCard("starter");
		chooseInterval(/Yearly/);
		fireEvent.click(within(card("starter")).getByRole("button", { name: "Upgrade" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("That didn't work. Try again.");
		expect(mocks.client.createBillingCheckout).toHaveBeenCalledWith("org-1", "starter", { interval: "year" });
		// The page now shows what is sold: monthly only, so a retry is a monthly Checkout.
		await waitFor(() => expect(screen.queryByRole("tablist")).not.toBeInTheDocument());
		expect(within(card("starter")).getByText("$20")).toBeInTheDocument();
		expect(mocks.openExternal).not.toHaveBeenCalled();
	});

	// Stripe gives amounts in the currency's smallest unit: hundredths of a dollar, but whole yen.
	it("prices a zero-decimal currency in whole units, and keeps cents for others", async () => {
		const yen = { ...plans[0], unitAmount: 3000, currency: "jpy", yearly: { id: "price_1y", unitAmount: 30000, currency: "jpy", interval: "year" } };
		const cents = { ...plans[1], unitAmount: 1999, yearly: { id: "price_2y", unitAmount: 19990, currency: "usd", interval: "year" } };
		mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans: [yen, cents] });
		renderSection();
		await findCard("starter");
		expect(within(card("starter")).getByText("¥3,000")).toBeInTheDocument();
		expect(within(card("pro")).getByText("$19.99")).toBeInTheDocument();
		expect(screen.getByRole("tab", { name: /Yearly/ })).toHaveTextContent("Save 17%");
		chooseInterval(/Yearly/);
		expect(within(card("starter")).getByText("¥30,000")).toBeInTheDocument();
		expect(within(card("pro")).getByText("$199.90")).toBeInTheDocument();
	});

	describe("signed out", () => {
		beforeEach(() => {
			mocks.status = "unauthenticated";
		});

		it("shows every plan with its price, read-only, and reads nothing that needs a sign-in", async () => {
			mocks.client.getPublicPlans.mockResolvedValue({ enabled: true, plans });
			mocks.client.getPublicFreeCloud.mockResolvedValue({ enabled: true, minutesTotal: 60 });
			renderSection();
			await findCard("starter");
			expect(screen.getAllByTestId("plan-card").map((element) => element.dataset.plan)).toEqual(["free", "starter", "pro", "enterprise"]);
			expect(within(card("starter")).getByText("$20")).toBeInTheDocument();
			expect(within(card("pro")).getByText("$40")).toBeInTheDocument();
			expect(within(card("starter")).getByText("Recommended")).toBeInTheDocument();
			expect(within(card("pro")).getByText("4 simultaneous cloud agents")).toBeInTheDocument();
			expect(within(card("free")).getByText("60 free minutes in Orchestrator Cloud, no card")).toBeInTheDocument();
			expect(screen.queryByText("Current")).not.toBeInTheDocument();
			expect(within(card("free")).queryByRole("button")).not.toBeInTheDocument();
			expect(within(card("starter")).getByRole("button", { name: "Sign in to upgrade" })).toBeInTheDocument();
			expect(within(card("pro")).getByRole("button", { name: "Sign in to upgrade" })).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Upgrade" })).not.toBeInTheDocument();
			for (const call of [mocks.client.getBilling, mocks.client.me, mocks.client.createBillingCheckout, mocks.client.createBillingPortal, mocks.client.resetBillingUsage]) {
				expect(call).not.toHaveBeenCalled();
			}
		});

		it("signs in from a plan, then reopens Upgrade once the sign-in completes", async () => {
			mocks.client.getPublicPlans.mockResolvedValue({ enabled: true, plans });
			const openGlobalSettings = vi.spyOn(useUiStore.getState(), "openGlobalSettings");
			function Returner() {
				useReturnToUpgradeAfterSignIn();
				return null;
			}
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<QueryClientProvider client={client}><Returner /><BillingSection /></QueryClientProvider>);
			await findCard("starter");
			fireEvent.click(within(card("pro")).getByRole("button", { name: "Sign in to upgrade" }));
			expect(mocks.signIn).toHaveBeenCalledTimes(1);
			expect(openGlobalSettings).not.toHaveBeenCalled();
			mocks.status = "authenticated";
			mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans });
			view.rerender(<QueryClientProvider client={client}><Returner /><BillingSection /></QueryClientProvider>);
			await waitFor(() => expect(openGlobalSettings).toHaveBeenCalledWith("billing"));
			expect(await within(await findCard("starter")).findByRole("button", { name: "Upgrade" })).toBeInTheDocument();
			expect(takeUpgradeSignIn()).toBe(false);
			openGlobalSettings.mockRestore();
		});

		it("lists every plan with what it includes, unpriced, when the control plane predates the public plans", async () => {
			mocks.client.getPublicPlans.mockRejectedValue(new CloudCpError("not found", { status: 404, code: "not_found" }));
			renderSection();
			await screen.findByText("Sign in to Orchestrator Cloud to manage billing.");
			expect(screen.getAllByTestId("plan-card").map((element) => element.dataset.plan)).toEqual(["free", "starter", "pro", "enterprise"]);
			expect(within(card("starter")).getByText("Agents keep working when your computer sleeps")).toBeInTheDocument();
			expect(within(card("pro")).getByText("Bring your own Coder deployment")).toBeInTheDocument();
			expect(within(card("starter")).getByText("—")).toBeInTheDocument();
			expect(screen.queryByText("Loading billing")).not.toBeInTheDocument();
			fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
			expect(mocks.signIn).toHaveBeenCalledTimes(1);
			expect(mocks.client.getBilling).not.toHaveBeenCalled();
		});

		it("shows the same plan contents as the signed-in page, monthly usage credits included", async () => {
			const withCredits = [{ ...plans[0], includedCredits: 10 }, { ...plans[1], includedCredits: 40 }];
			// Free's free-hour line is the deployment's offer signed out and the org's minutes signed in.
			const contents = () => screen.getAllByTestId("plan-card").filter((element) => element.dataset.plan !== "free").map((element) =>
				[...element.querySelectorAll("li")].map((item) => item.textContent));
			mocks.status = "authenticated";
			mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans: withCredits });
			const signedIn = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><BillingSection /></QueryClientProvider>);
			await findCard("starter");
			const signedInContents = contents();
			signedIn.unmount();
			mocks.status = "unauthenticated";
			mocks.client.getPublicPlans.mockResolvedValue({ enabled: true, plans: withCredits });
			renderSection();
			await findCard("starter");
			expect(contents()).toEqual(signedInContents);
			expect(within(card("starter")).getByText("10 usage credits a month")).toBeInTheDocument();
			expect(within(card("pro")).getByText("40 usage credits a month")).toBeInTheDocument();
			expect(within(card("starter")).getByText("Agents keep working when your computer sleeps")).toBeInTheDocument();
		});

		it("sells a plan above Pro from its own limits, signed in and out", async () => {
			const scaleLimits = { ...starter, plan: "scale", maxActiveSandboxes: 10000, maxRunningSandboxes: 100, orchestratorSlots: 0, windowHours: 5, windowSessionHours: 400, weeklySessionHours: 400 };
			const withScale = [...plans, { name: "scale", id: "price_3", unitAmount: 10000, currency: "usd", interval: "month", limits: scaleLimits, includedCredits: 500 }];
			mocks.client.getPublicPlans.mockResolvedValue({ enabled: true, plans: withScale });
			mocks.client.getBilling.mockResolvedValue({ enabled: true, exempt: false, plan: "free", entitled: false, plans: withScale });
			for (const status of ["unauthenticated", "authenticated"]) {
				mocks.status = status;
				const page = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><BillingSection /></QueryClientProvider>);
				const scale = await findCard("scale");
				expect(screen.getAllByTestId("plan-card").map((element) => element.dataset.plan)).toEqual(["free", "starter", "pro", "scale", "enterprise"]);
				expect(within(scale).getByText("Everything in Pro")).toBeInTheDocument();
				expect([...scale.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
					"Unlimited cloud projects", "100 simultaneous cloud agents", "No 5-hour limit", "400 session hours a week", "500 usage credits a month",
				]);
				expect(within(card("pro")).queryByText(/-hour limit|session hours a week/)).not.toBeInTheDocument();
				page.unmount();
			}
		});
	});
});

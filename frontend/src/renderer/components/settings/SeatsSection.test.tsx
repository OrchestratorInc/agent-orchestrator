import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpBillingSummary, CloudCpSeatList, CloudCpSeatSummary } from "../../lib/cloud-cp/types";
import { BillingSection } from "./BillingSection";

const mocks = vi.hoisted(() => ({
	client: {
		getBilling: vi.fn(),
		createBillingCheckout: vi.fn(),
		createBillingPortal: vi.fn(),
		resetBillingUsage: vi.fn(),
		listBillingSeats: vi.fn(),
		assignBillingSeat: vi.fn(),
		releaseBillingSeat: vi.fn(),
		setBillingSeatQuantity: vi.fn(),
		me: vi.fn(),
	},
	openExternal: vi.fn(),
	orgRole: "owner",
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }),
}));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1", role: mocks.orgRole } }) }));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { openExternal: mocks.openExternal } } }));

const starter = {
	plan: "starter", maxActiveSandboxes: 8, maxRunningSandboxes: 2, orchestratorSlots: 1, windowHours: 6,
	windowSessionHours: 8, weeklySessionHours: 20, manualResetsPerMonth: 1,
};

function seatSummary(overrides: Partial<CloudCpSeatSummary> = {}): CloudCpSeatSummary {
	return { enabled: true, unitAmount: 1000, currency: "usd", interval: "month", purchased: 2, assigned: 1, canBuy: true, ...overrides };
}

function billing(seats?: CloudCpSeatSummary): CloudCpBillingSummary {
	return {
		enabled: true, exempt: false, billingMode: "self_serve", plan: "starter", subscriptionStatus: "active", entitled: true,
		currentPeriodEnd: "2026-12-30T09:00:00Z", limits: starter, plans: [],
		...(seats ? { seats } : {}),
	};
}

function seatList(seats: CloudCpSeatSummary, items: CloudCpSeatList["items"]): CloudCpSeatList {
	return { seats, items };
}

let queryClient: QueryClient;

function renderSection() {
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={queryClient}>
			<BillingSection />
		</QueryClientProvider>,
	);
}

const alice = { id: "seat-1", userId: "user-alice", email: "alice@example.test", name: "Alice", status: "active" as const, redundant: false, hasAccess: true, createdAt: "2026-12-01T00:00:00Z" };
const bob = { id: "seat-2", userId: "user-bob", email: "bob@example.test", name: "Bob", status: "requested" as const, redundant: false, hasAccess: true, createdAt: "2026-12-02T00:00:00Z" };

describe("SeatsSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.orgRole = "owner";
		mocks.client.me.mockResolvedValue({
			user: { id: "user-1" },
			organizations: [{ id: "org-1", role: mocks.orgRole, offering: { providers: ["freestyle"], billingMode: "self_serve", features: ["seats"] } }],
		});
	});

	it("shows nothing from a control plane without seats", async () => {
		mocks.client.me.mockResolvedValue({
			user: { id: "user-1" },
			organizations: [{ id: "org-1", role: "owner", offering: { providers: ["freestyle"], billingMode: "self_serve", features: [] } }],
		});
		mocks.client.getBilling.mockResolvedValue(billing());
		renderSection();
		await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
		await waitFor(() => expect(mocks.client.me).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByText("Collaborator seats")).not.toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "Collaborator seats", level: 2 })).not.toBeInTheDocument();
		expect(mocks.client.listBillingSeats).not.toHaveBeenCalled();
	});

	it("lists seats and requests, gives a requested seat and takes one back after confirming", async () => {
		const seats = seatSummary();
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, [bob, alice]));
		mocks.client.assignBillingSeat.mockResolvedValue({ seat: { ...bob, status: "active" } });
		mocks.client.releaseBillingSeat.mockResolvedValue(undefined);
		renderSection();

		expect(await screen.findByText("1 of 2 given")).toBeInTheDocument();
		expect(screen.getByText(/\$10 a month per seat/)).toBeInTheDocument();
		const bobRow = (await screen.findByText("Bob")).closest("[data-seat]") as HTMLElement;
		expect(within(bobRow).getByText("Asked for a seat")).toBeInTheDocument();
		fireEvent.click(within(bobRow).getByRole("button", { name: "Give seat" }));
		await waitFor(() => expect(mocks.client.assignBillingSeat).toHaveBeenCalledWith("org-1", { userId: "user-bob" }));
		expect(mocks.openExternal).not.toHaveBeenCalled();

		const aliceRow = screen.getByText("Alice").closest("[data-seat]") as HTMLElement;
		expect(within(aliceRow).getByText("Has a seat")).toBeInTheDocument();
		fireEvent.click(within(aliceRow).getByRole("button", { name: "Take back" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Take back Alice's seat?")).toBeInTheDocument();
		expect(mocks.client.releaseBillingSeat).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole("button", { name: "Take back" }));
		await waitFor(() => expect(mocks.client.releaseBillingSeat).toHaveBeenCalledWith("org-1", "seat-1"));
	});

	it("gives the first seat through Stripe's page", async () => {
		const seats = seatSummary({ purchased: 0, assigned: 0 });
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, []));
		mocks.client.assignBillingSeat.mockResolvedValue({
			seat: { ...alice, status: "pending_payment" }, checkoutUrl: "https://checkout.stripe.test/cs_seat",
		});
		renderSection();

		fireEvent.click(await screen.findByRole("button", { name: "Give a seat" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/Your first seat is \$10 a month/)).toBeInTheDocument();
		fireEvent.change(within(dialog).getByLabelText("Email"), { target: { value: "alice@example.test" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Buy and give seat" }));
		await waitFor(() => expect(mocks.client.assignBillingSeat).toHaveBeenCalledWith("org-1", { email: "alice@example.test", confirmPurchase: true }));
		await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://checkout.stripe.test/cs_seat"));
	});

	it("shows the control plane's words when a card is refused", async () => {
		const seats = seatSummary({ purchased: 1, assigned: 1 });
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, [alice]));
		mocks.client.assignBillingSeat.mockRejectedValue(new CloudCpError("The payment for the seat was declined.", { status: 402, code: "SEAT_PAYMENT_FAILED" }));
		renderSection();

		fireEvent.click(await screen.findByRole("button", { name: "Give a seat" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/One more is \$10 a month, charged now/)).toBeInTheDocument();
		fireEvent.change(within(dialog).getByLabelText("Email"), { target: { value: "carol@example.test" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Buy and give seat" }));
		expect(await within(dialog).findByText("The payment for the seat was declined.")).toBeInTheDocument();
	});

	it("asks before a requested seat buys one, at its price, and buys only once confirmed", async () => {
		const seats = seatSummary({ purchased: 1, assigned: 1 });
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, [bob, alice]));
		mocks.client.assignBillingSeat.mockResolvedValue({ seat: { ...bob, status: "active" } });
		renderSection();

		const bobRow = (await screen.findByText("Bob")).closest("[data-seat]") as HTMLElement;
		fireEvent.click(within(bobRow).getByRole("button", { name: "Give seat" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Buy a seat for Bob?")).toBeInTheDocument();
		expect(within(dialog).getByText(/One more is \$10 a month, charged to your card now/)).toBeInTheDocument();
		expect(mocks.client.assignBillingSeat).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(mocks.client.assignBillingSeat).not.toHaveBeenCalled();

		fireEvent.click(within(bobRow).getByRole("button", { name: "Give seat" }));
		fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Buy seat" }));
		await waitFor(() => expect(mocks.client.assignBillingSeat).toHaveBeenCalledWith("org-1", { userId: "user-bob", confirmPurchase: true }));
	});

	it("asks at the seat's price when a free seat it showed was given meanwhile, and buys only once confirmed", async () => {
		const seats = seatSummary({ purchased: 2, assigned: 1 });
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, [bob, alice]));
		mocks.client.assignBillingSeat
			.mockRejectedValueOnce(new CloudCpError("No paid seat is free.", { status: 409, code: "SEAT_PURCHASE_UNCONFIRMED" }))
			.mockResolvedValueOnce({ seat: { ...bob, status: "active" } });
		renderSection();

		const bobRow = (await screen.findByText("Bob")).closest("[data-seat]") as HTMLElement;
		fireEvent.click(within(bobRow).getByRole("button", { name: "Give seat" }));
		await waitFor(() => expect(mocks.client.assignBillingSeat).toHaveBeenCalledWith("org-1", { userId: "user-bob" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Buy a seat for Bob?")).toBeInTheDocument();
		expect(within(dialog).getByText(/\$10 a month/)).toBeInTheDocument();
		expect(mocks.client.assignBillingSeat).toHaveBeenCalledTimes(1);
		fireEvent.click(within(dialog).getByRole("button", { name: "Buy seat" }));
		await waitFor(() => expect(mocks.client.assignBillingSeat).toHaveBeenLastCalledWith("org-1", { userId: "user-bob", confirmPurchase: true }));
	});

	it("buys nothing when the seat price comes without its interval", async () => {
		const seats = seatSummary({ purchased: 1, assigned: 1, interval: undefined });
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, [bob, alice]));
		renderSection();

		const bobRow = (await screen.findByText("Bob")).closest("[data-seat]") as HTMLElement;
		fireEvent.click(within(bobRow).getByRole("button", { name: "Give seat" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByText(/a month/)).not.toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: "Buy seat" })).toBeDisabled();
		expect(mocks.client.assignBillingSeat).not.toHaveBeenCalled();
	});

	it("buys nothing while the seat price is unknown", async () => {
		const seats = seatSummary({ purchased: 1, assigned: 1, unitAmount: undefined, currency: undefined });
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, [bob, alice]));
		renderSection();

		const bobRow = (await screen.findByText("Bob")).closest("[data-seat]") as HTMLElement;
		fireEvent.click(within(bobRow).getByRole("button", { name: "Give seat" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/The seat price couldn't be read/)).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: "Buy seat" })).toBeDisabled();
	});

	it("shows a failed seat list and reads it again on Retry", async () => {
		const seats = seatSummary();
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(seatList(seats, [alice]));
		renderSection();

		expect(await screen.findByText("Couldn't load who holds seats.")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByText("Alice")).toBeInTheDocument();
	});

	it("starts the count from the seats paid now each time it opens", async () => {
		const before = seatSummary({ purchased: 2, assigned: 1 });
		const after = seatSummary({ purchased: 3, assigned: 2 });
		mocks.client.getBilling.mockResolvedValue(billing(before));
		mocks.client.listBillingSeats.mockResolvedValueOnce(seatList(before, [alice])).mockResolvedValue(seatList(after, [alice, { ...bob, status: "active" }]));
		renderSection();

		fireEvent.click(await screen.findByRole("button", { name: "Change count" }));
		expect(within(await screen.findByRole("dialog")).getByLabelText("Seats")).toHaveValue("2");
		fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

		await act(async () => { await queryClient.invalidateQueries(); });
		expect(await screen.findByText("2 of 3 given")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Change count" }));
		expect(within(await screen.findByRole("dialog")).getByLabelText("Seats")).toHaveValue("3");
	});

	it("does not go below the seats given out", async () => {
		const seats = seatSummary({ purchased: 3, assigned: 2 });
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, [alice, { ...bob, status: "active" }]));
		mocks.client.setBillingSeatQuantity.mockResolvedValue(seatSummary({ purchased: 2, assigned: 2 }));
		renderSection();

		fireEvent.click(await screen.findByRole("button", { name: "Change count" }));
		const dialog = await screen.findByRole("dialog");
		const input = within(dialog).getByLabelText("Seats");
		const save = within(dialog).getByRole("button", { name: "Save" });
		fireEvent.change(input, { target: { value: "1" } });
		expect(save).toBeDisabled();
		fireEvent.change(input, { target: { value: "2" } });
		expect(within(dialog).getByText(/Seats from the next renewal: 2\. Until then all 3 paid seats stay usable/)).toBeInTheDocument();
		fireEvent.click(save);
		await waitFor(() => expect(mocks.client.setBillingSeatQuantity).toHaveBeenCalledWith("org-1", 2));
	});

	it("charges nothing unshown when the paid count fell since the dialog opened", async () => {
		const stale = seatSummary({ purchased: 4, assigned: 2 });
		const renewed = seatSummary({ purchased: 2, assigned: 2 });
		mocks.client.getBilling.mockResolvedValue(billing(stale));
		mocks.client.listBillingSeats.mockResolvedValueOnce(seatList(stale, [alice, { ...bob, status: "active" }]))
			.mockResolvedValue(seatList(renewed, [alice, { ...bob, status: "active" }]));
		mocks.client.setBillingSeatQuantity.mockResolvedValue(seatSummary({ purchased: 3, assigned: 2 }));
		renderSection();

		fireEvent.click(await screen.findByRole("button", { name: "Change count" }));
		const dialog = await screen.findByRole("dialog");
		fireEvent.change(within(dialog).getByLabelText("Seats"), { target: { value: "3" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(await within(dialog).findByText(/The seats paid for changed/)).toBeInTheDocument();
		expect(mocks.client.setBillingSeatQuantity).not.toHaveBeenCalled();
		expect(within(dialog).getByText(/Seats added now: 1/)).toBeInTheDocument();
		fireEvent.click(within(dialog).getByRole("button", { name: "Buy and save" }));
		await waitFor(() => expect(mocks.client.setBillingSeatQuantity).toHaveBeenCalledWith("org-1", 3));
	});

	it("only lowers the count while seats cannot be bought", async () => {
		const seats = seatSummary({ purchased: 2, assigned: 1, canBuy: false });
		mocks.client.getBilling.mockResolvedValue(billing(seats));
		mocks.client.listBillingSeats.mockResolvedValue(seatList(seats, [alice]));
		mocks.client.setBillingSeatQuantity.mockResolvedValue(seatSummary({ purchased: 2, assigned: 1, renewing: 1, canBuy: false }));
		renderSection();

		fireEvent.click(await screen.findByRole("button", { name: "Change count" }));
		const dialog = await screen.findByRole("dialog");
		const input = within(dialog).getByLabelText("Seats");
		fireEvent.change(input, { target: { value: "3" } });
		expect(within(dialog).getByRole("button", { name: /Buy|Save/ })).toBeDisabled();
		fireEvent.change(input, { target: { value: "1" } });
		const save = within(dialog).getByRole("button", { name: "Save" });
		expect(save).toBeEnabled();
		fireEvent.click(save);
		await waitFor(() => expect(mocks.client.setBillingSeatQuantity).toHaveBeenCalledWith("org-1", 1));
	});

	it("shows a member the count without seat controls", async () => {
		mocks.orgRole = "member";
		mocks.client.me.mockResolvedValue({
			user: { id: "user-1" },
			organizations: [{ id: "org-1", role: "member", offering: { providers: ["freestyle"], billingMode: "self_serve", features: ["seats"] } }],
		});
		mocks.client.getBilling.mockResolvedValue(billing(seatSummary({ canBuy: false })));
		renderSection();

		expect(await screen.findByText("1 of 2 given")).toBeInTheDocument();
		expect(screen.getByText("Only workspace owners and admins can give seats.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Give a seat" })).not.toBeInTheDocument();
		expect(mocks.client.listBillingSeats).not.toHaveBeenCalled();
	});
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FooterDevicesMenu } from "./FooterDevicesMenu";
import { mobileDevicesQueryKey } from "./settings/MobileDevicesSection";
import { TooltipProvider } from "./ui/tooltip";

const mocks = vi.hoisted(() => ({
	devices: vi.fn(),
	status: vi.fn(),
	code: vi.fn(),
}));

vi.mock("./settings/MobileDevicesSection", async (importOriginal) => ({
	...(await importOriginal<typeof import("./settings/MobileDevicesSection")>()),
	fetchDevices: mocks.devices,
}));
vi.mock("./settings/ConnectMobileContent", async (importOriginal) => ({
	...(await importOriginal<typeof import("./settings/ConnectMobileContent")>()),
	fetchMobileStatus: mocks.status,
}));
vi.mock("../lib/mobile-pairing-code", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/mobile-pairing-code")>()),
	fetchPairingCode: mocks.code,
}));
// The code is drawn on a canvas jsdom lacks; the value is what matters here.
vi.mock("./settings/PairingQr", () => ({
	PairingQr: ({ value }: { value: string | null }) => <div data-qr-value={value ?? ""} data-testid="pairing-qr" />,
}));
vi.mock("./AwakeControl", () => ({
	useFooterStayAwake: () => ({}),
	awakeNeedsAttention: () => false,
	AwakeMenuItem: () => <span data-testid="awake-menu-item" />,
}));

const now = new Date().toISOString();
const iphone = { id: "d1", kind: "device", deviceName: "iPhone 17 Pro", platform: "ios", live: true, lastSeenAt: now };
const ipad = { id: "d2", kind: "device", deviceName: "iPad Air", platform: "ios", live: false, lastSeenAt: new Date(Date.now() - 2 * 3600_000).toISOString() };
const account = { id: "account", kind: "account", live: false, lastSeenAt: now };
const onStatus = {
	enabled: true,
	password: "pw",
	hostId: "host-1",
	host: "mac",
	endpoints: [{ kind: "lan", host: "192.168.1.2", port: 3001, secure: false }],
};

/** The offer a phone reads from the code: base64url JSON in the link's fragment. */
function decodeOffer(url: string) {
	const b64 = url.slice(url.indexOf("#") + 1).replace(/-/g, "+").replace(/_/g, "/");
	return JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
}

/** The one-time code the QR on screen carries. */
function shownToken(): string {
	return decodeOffer(screen.getByTestId("pairing-qr").getAttribute("data-qr-value") ?? "").token;
}

/** Each code request makes a new code, so a swapped QR can be told from the old one. */
function codesInTurn() {
	let made = 0;
	mocks.code.mockImplementation(async () => ({ code: `code-${++made}`, expiresAt: Date.now() + 600_000 }));
}

function renderMenu(onOpenDevicesPage = vi.fn(), rail = false) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<TooltipProvider delayDuration={0}>
				<FooterDevicesMenu onOpenDevicesPage={onOpenDevicesPage} rail={rail} />
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return { onOpenDevicesPage, client };
}

function useTimedUser() {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

describe("FooterDevicesMenu", () => {
	beforeEach(() => {
		mocks.status.mockResolvedValue(onStatus);
		mocks.code.mockResolvedValue({ code: "one-time", expiresAt: Date.now() + 600_000 });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("lists paired devices, leaves out the account entry, and dots the button while one is connected", async () => {
		mocks.devices.mockResolvedValue([iphone, ipad, account]);
		const user = userEvent.setup();
		renderMenu();
		const trigger = await screen.findByRole("button", { name: "Devices, Connected" });
		expect(trigger.querySelector("[data-devices-live]")).not.toBeNull();

		await user.click(trigger);
		expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
		expect(screen.getByText("Connected")).toBeInTheDocument();
		expect(screen.getByText("Last seen 2h ago")).toBeInTheDocument();
		expect(document.querySelector('[data-device-row="account"]')).toBeNull();
		// The rows speak for themselves: no "Devices" heading over them.
		expect(screen.queryByText("Devices")).toBeNull();
		expect(screen.getByTestId("devices-connect")).toHaveTextContent("Connect another device");
	});

	it("offers to connect a device when none is paired", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		// No list and no label: the phone render, a line of copy and one button.
		// The loading row has a Connect row too, so the heading says the read is done.
		expect(await screen.findByText("Your agents, on your phone")).toBeInTheDocument();
		expect(document.querySelector("img[data-devices-empty]")).not.toBeNull();
		expect(screen.getByTestId("devices-connect")).toHaveTextContent("Connect a device");
		expect(screen.queryByText("Devices")).toBeNull();
		expect(screen.getByTestId("devices-connect").nextElementSibling).toBe(screen.getByTestId("awake-menu-item"));
	});

	it("goes to the Connect mobile page when the connection turns out to be off after Connect", async () => {
		mocks.devices.mockResolvedValue([]);
		// The status is still loading when Connect is chosen, then says the connection is off.
		let resolveStatus: (value: unknown) => void = () => {};
		mocks.status.mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }));
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		expect(onOpenDevicesPage).not.toHaveBeenCalled();

		resolveStatus({ ...onStatus, enabled: false });
		await waitFor(() => expect(onOpenDevicesPage).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(screen.queryByTestId("devices-connect")).toBeNull());
	});

	it("shows the code in the menu and notices the phone that pairs with it", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));

		const qr = await screen.findByTestId("pairing-qr");
		const value = qr.getAttribute("data-qr-value") ?? "";
		expect(value).toMatch(/^aomobile:\/\/pair/);
		// What the phone's parser needs: v2, this host, a usable endpoint (secure is
		// a boolean) and the one-time code as the token, not the connection password.
		expect(decodeOffer(value)).toMatchObject({
			v: 2,
			hostId: "host-1",
			endpoints: [{ kind: "lan", host: "192.168.1.2", port: 3001, secure: false }],
			token: "one-time",
		});
		// The status is said to screen readers; on screen the code has how to scan it under it.
		expect(screen.getByText("Waiting for your phone…")).toHaveClass("sr-only");
		expect(screen.getByText("Scan with your phone")).toBeInTheDocument();
		expect(screen.getByText(/tap Connect \(or Scan pairing code\) and point the camera at this code/)).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Back to devices" })).toBeInTheDocument();

		const codes = mocks.code.mock.calls.length;
		mocks.devices.mockResolvedValue([iphone]);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(await screen.findByText("iPhone 17 Pro was added.")).toBeInTheDocument();
		// The spent code is retired without minting another that nothing shows.
		await act(() => vi.advanceTimersByTimeAsync(100));
		expect(mocks.code.mock.calls.length).toBe(codes);
	});

	it("names no phone when two new devices arrive in the same read", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		await screen.findByTestId("pairing-qr");
		mocks.devices.mockResolvedValue([iphone, ipad]);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(await screen.findByTestId("devices-connect")).toHaveTextContent("Connect another device");
		expect(screen.queryByTestId("pairing-qr")).toBeNull();
		expect(screen.queryByText(/was added\./)).toBeNull();
	});

	it("offers Try again when reads of a cached empty list keep stalling", async () => {
		mocks.devices.mockResolvedValue([]);
		renderMenu();
		await waitFor(() => expect(mocks.devices).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 0));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		mocks.devices.mockReturnValue(new Promise(() => {}));
		await user.click(screen.getByRole("button", { name: "Devices" }));
		expect(await screen.findByText("Loading devices…")).toBeInTheDocument();
		// The open read, then its one replacement, run out.
		await act(() => vi.advanceTimersByTimeAsync(10_000));
		await act(() => vi.advanceTimersByTimeAsync(10_000));
		const retry = await screen.findByTestId("devices-list-reload");
		mocks.devices.mockResolvedValue([iphone]);
		await user.click(retry);
		expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
	});

	it("offers Try again for a stalled read even with an earlier failure still kept", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		renderMenu();
		await waitFor(() => expect(mocks.devices).toHaveBeenCalledTimes(1));
		// A read fails with the empty list cached: the error row shows.
		mocks.devices.mockRejectedValue(new Error("down"));
		await user.click(screen.getByRole("button", { name: "Devices" }));
		// The message is in a status line and the menu row, so the row is found by role.
		await screen.findByRole("menuitem", { name: "Couldn't load your devices" });
		await user.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Couldn't load your devices" })).toBeNull());
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const timedUser = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		mocks.devices.mockReturnValue(new Promise(() => {}));
		await timedUser.click(screen.getByRole("button", { name: "Devices" }));
		await act(() => vi.advanceTimersByTimeAsync(10_000));
		await act(() => vi.advanceTimersByTimeAsync(10_000));
		expect(await screen.findByTestId("devices-list-reload")).toBeInTheDocument();
		expect(document.querySelector("[data-devices-error]")).toBeNull();
	});

	it("leaves the list read alone after it unmounts mid-read", async () => {
		mocks.devices.mockResolvedValue([]);
		const { client } = renderMenu();
		await waitFor(() => expect(mocks.devices).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 0));
		client.removeQueries({ queryKey: mobileDevicesQueryKey });
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		mocks.devices.mockReturnValue(new Promise(() => {}));
		await user.click(screen.getByRole("button", { name: "Devices" }));
		await waitFor(() => expect(mocks.devices.mock.calls.length).toBeGreaterThan(1));
		cleanup();
		const reads = mocks.devices.mock.calls.length;
		// Past the open read's deadline: an unmounted menu starts no read.
		await act(() => vi.advanceTimersByTimeAsync(10_000));
		expect(mocks.devices.mock.calls.length).toBe(reads);
	});

	it("waits for the address while a connector is installing instead of opening Settings", async () => {
		mocks.devices.mockResolvedValue([]);
		mocks.status.mockResolvedValue({ ...onStatus, endpoints: [], tunnel: { supported: false, installing: true } });
		const user = useTimedUser();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(mocks.status.mock.calls.length).toBeGreaterThan(1));
		await act(() => vi.advanceTimersByTimeAsync(50));
		expect(onOpenDevicesPage).not.toHaveBeenCalled();
		expect(screen.getByTestId("devices-open-settings")).toBeInTheDocument();
		// No address to put beside a code yet, so none is made: an unused code
		// could push out one someone is about to scan.
		expect(mocks.code).not.toHaveBeenCalled();

		// Once a read says there is an address, the code is asked for and shown.
		mocks.status.mockResolvedValue(onStatus);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		await waitFor(() => expect(mocks.code).toHaveBeenCalled());
		await waitFor(() => expect(screen.getByTestId("pairing-qr").getAttribute("data-qr-value")).toMatch(/^aomobile:\/\/pair/));
	});

	it("does not take a list read that started before the code went up for its scan", async () => {
		mocks.devices.mockResolvedValue([]);
		let releaseCode: (value: unknown) => void = () => {};
		mocks.code.mockReturnValue(new Promise((resolve) => { releaseCode = resolve; }));
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(mocks.code).toHaveBeenCalled());
		// A poll goes out while the code is still being made, and is held.
		let releaseList: (value: unknown) => void = () => {};
		const calls = mocks.devices.mock.calls.length;
		mocks.devices.mockImplementationOnce(() => new Promise((resolve) => { releaseList = resolve; }));
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		await waitFor(() => expect(mocks.devices.mock.calls.length).toBeGreaterThan(calls));
		// The code goes up, then the held poll answers with a new phone. It may
		// have paired before the code or scanned it: neither is claimed, and the
		// menu goes back to the list, since the code may be spent.
		await act(async () => releaseCode({ code: "one-time", expiresAt: Date.now() + 600_000 }));
		await waitFor(() => expect(screen.getByTestId("pairing-qr").getAttribute("data-qr-value")).toMatch(/^aomobile:\/\/pair/));
		mocks.devices.mockResolvedValue([iphone]);
		await act(async () => releaseList([iphone]));
		expect(await screen.findByTestId("devices-connect")).toHaveTextContent("Connect another device");
		expect(screen.queryByText("iPhone 17 Pro was added.")).toBeNull();
		expect(screen.queryByTestId("pairing-qr")).toBeNull();
	});

	it("decides Connect from its own status read, not a cache write while it runs", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		const { client, onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await waitFor(() => expect(mocks.status).toHaveBeenCalled());
		mocks.status.mockReturnValue(new Promise(() => {}));
		await user.click(await screen.findByTestId("devices-connect"));
		// A failed change in Settings restores an older "off" status meanwhile.
		await act(async () => client.setQueryData(["mobile-status"], { ...onStatus, enabled: false }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(onOpenDevicesPage).not.toHaveBeenCalled();
		expect(screen.getByTestId("devices-open-settings")).toBeInTheDocument();
	});

	it("opens to the list even when the first list read stalled", async () => {
		// The read made at start never answers; the one the opened menu makes does.
		mocks.devices.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue([]);
		const user = userEvent.setup();
		renderMenu();
		await waitFor(() => expect(mocks.devices).toHaveBeenCalledTimes(1));
		await user.click(screen.getByRole("button", { name: "Devices" }));
		expect(await screen.findByText("Your agents, on your phone")).toBeInTheDocument();
	});

	it("swaps the code when a revoke removes devices, without calling it a pairing", async () => {
		codesInTurn();
		mocks.devices.mockResolvedValue([ipad]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(screen.getByTestId("pairing-qr").getAttribute("data-qr-value")).toMatch(/^aomobile:\/\/pair/));
		const first = shownToken();

		mocks.devices.mockResolvedValue([]);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		// The QR itself now carries a new code, not just another request made.
		await waitFor(() => expect(shownToken()).not.toBe(first));
		expect(shownToken()).toMatch(/^code-\d+$/);
		expect(screen.queryByText(/was added\./)).toBeNull();
		expect(screen.getByRole("menuitem", { name: "Back to devices" })).toBeInTheDocument();
	});

	it("does not call a paired phone that is re-keyed a new pairing", async () => {
		mocks.devices.mockResolvedValue([ipad]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(screen.getByTestId("pairing-qr").getAttribute("data-qr-value")).toMatch(/^aomobile:\/\/pair/));

		// The same phone registers again under a new id, which another phone of
		// that name scanning as it was revoked would look like too: no pairing is
		// claimed, and the menu goes back to the list as it is now.
		mocks.devices.mockResolvedValue([{ ...ipad, id: "d2-rekeyed" }]);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(await screen.findByTestId("devices-connect")).toHaveTextContent("Connect another device");
		expect(screen.queryByTestId("pairing-qr")).toBeNull();
		expect(screen.queryByText("iPad Air was added.")).toBeNull();

		// Connect starts over, and a phone that really scans still shows up.
		await user.click(screen.getByTestId("devices-connect"));
		await waitFor(() => expect(screen.getByTestId("pairing-qr").getAttribute("data-qr-value")).toMatch(/^aomobile:\/\/pair/));
		mocks.devices.mockResolvedValue([{ ...ipad, id: "d2-rekeyed" }, iphone]);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(await screen.findByText("iPhone 17 Pro was added.")).toBeInTheDocument();
	});

	it("notices the phone that scans even when another device is revoked in the same read", async () => {
		mocks.devices.mockResolvedValue([ipad]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(screen.getByTestId("pairing-qr").getAttribute("data-qr-value")).toMatch(/^aomobile:\/\/pair/));

		// The iPad is revoked while the iPhone scans: one leaves, a different one arrives.
		mocks.devices.mockResolvedValue([iphone]);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(await screen.findByText("iPhone 17 Pro was added.")).toBeInTheDocument();
	});

	it("swaps the code when a revoke rotates the password and no device was paired", async () => {
		codesInTurn();
		mocks.devices.mockResolvedValue([]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(screen.getByTestId("pairing-qr").getAttribute("data-qr-value")).toMatch(/^aomobile:\/\/pair/));
		const first = shownToken();

		mocks.status.mockResolvedValue({ ...onStatus, password: "rotated" });
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		await waitFor(() => expect(shownToken()).not.toBe(first));
		expect(shownToken()).toMatch(/^code-\d+$/);
		expect(screen.queryByText(/was added\./)).toBeNull();
		expect(screen.getByRole("menuitem", { name: "Back to devices" })).toBeInTheDocument();
	});

	it("says a device with no last-seen time is not connected, not seen ages ago", async () => {
		mocks.devices.mockResolvedValue([{ ...ipad, lastSeenAt: "0001-01-01T00:00:00Z" }]);
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		expect(await screen.findByText("Not connected")).toBeInTheDocument();
		expect(screen.queryByText(/Last seen/)).toBeNull();
	});

	it("opens from the collapsed rail with the same list and badge", async () => {
		mocks.devices.mockResolvedValue([iphone]);
		const user = userEvent.setup();
		renderMenu(vi.fn(), true);
		const trigger = await screen.findByRole("button", { name: "Devices, Connected" });
		expect(trigger).toHaveAttribute("data-testid", "rail-devices-menu");
		expect(trigger.querySelector("[data-devices-live]")).not.toBeNull();
		await user.click(trigger);
		expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
		expect(document.querySelector("[data-footer-devices-menu]")).toHaveAttribute("data-side", "right");
	});

	it("keeps focus in the menu when a refresh removes the focused device", async () => {
		mocks.devices.mockResolvedValue([iphone, ipad]);
		const user = userEvent.setup();
		const { client } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices, Connected" }));
		(await screen.findByRole("menuitem", { name: /iPad Air/ })).focus();

		// The iPad is revoked elsewhere; the next read drops its row while it has focus.
		mocks.devices.mockResolvedValue([iphone]);
		await act(() => client.invalidateQueries({ queryKey: mobileDevicesQueryKey }));
		await waitFor(() => expect(screen.queryByRole("menuitem", { name: /iPad Air/ })).toBeNull());
		await waitFor(() => {
			const menu = document.querySelector("[data-footer-devices-menu]");
			expect(menu?.contains(document.activeElement)).toBe(true);
		});
	});

	it("keeps focus in the menu when the first list read replaces Connect", async () => {
		let resolveList: (value: unknown[]) => void = () => {};
		mocks.devices.mockReturnValue(new Promise((resolve) => (resolveList = resolve)));
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		(await screen.findByTestId("devices-connect")).focus();
		resolveList([]);
		expect(await screen.findByText("Your agents, on your phone")).toBeInTheDocument();
		await waitFor(() => {
			const menu = document.querySelector("[data-footer-devices-menu]");
			expect(menu?.contains(document.activeElement)).toBe(true);
		});
	});

	it("keeps focus in the menu when the open read confirms a cached empty list", async () => {
		let resolveList: (value: unknown[]) => void = () => {};
		mocks.devices.mockReturnValue(new Promise((resolve) => (resolveList = resolve)));
		const user = userEvent.setup();
		const { client } = renderMenu();
		client.setQueryData(mobileDevicesQueryKey, []);
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		// The loading row's Connect, while the cached empty list is read again.
		await screen.findByText("Loading devices…");
		screen.getByTestId("devices-connect").focus();
		await act(async () => resolveList([]));
		expect(await screen.findByText("Your agents, on your phone")).toBeInTheDocument();
		await waitFor(() => {
			const menu = document.querySelector("[data-footer-devices-menu]");
			expect(menu?.contains(document.activeElement)).toBe(true);
		});
	});

	it("takes the code down at its deadline, not at the next 30-second check", async () => {
		mocks.devices.mockResolvedValue([]);
		// The clock is controlled, so how long rendering takes cannot expire the code early.
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const deadline = Date.now() + 10_000;
		mocks.code.mockResolvedValueOnce({ code: "short", expiresAt: deadline }).mockRejectedValue(new Error("no code"));
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
		// Jump to the deadline, well before the 30-second check. Its refresh fails, so
		// the expired code is taken down and Generate offered.
		await act(() => vi.advanceTimersByTimeAsync(Math.max(0, deadline - Date.now())));
		expect(await screen.findByTestId("devices-code-retry")).toBeInTheDocument();
		expect(screen.queryByTestId("pairing-qr")).toBeNull();
	});

	it("says it cannot see the phone when the list stops loading after the code is up", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();

		mocks.devices.mockRejectedValue(new Error("boom"));
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		const retry = await screen.findByTestId("devices-list-retry");
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't load your devices");
		// The code stays up; a read that works again brings the waiting state back.
		expect(screen.getByTestId("pairing-qr")).toBeInTheDocument();
		mocks.devices.mockResolvedValue([]);
		await user.click(retry);
		await waitFor(() => expect(screen.queryByTestId("devices-list-retry")).toBeNull());
		expect(screen.getByRole("status")).toHaveTextContent("Waiting for your phone…");
	});

	it("says a failed list read after the code is up even when it lands at the last good read's time", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = useTimedUser();
		const { client } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
		// The clock reads the last good read's time again (it moved backwards), so
		// only the query's own state can tell the failure is the latest read.
		const lastGood = client.getQueryState(mobileDevicesQueryKey)?.dataUpdatedAt ?? 0;
		const clock = vi.spyOn(Date, "now").mockReturnValue(lastGood);
		try {
			mocks.devices.mockRejectedValue(new Error("boom"));
			await act(() => vi.advanceTimersByTimeAsync(2_000));
			expect(await screen.findByTestId("devices-list-retry")).toBeInTheDocument();
			expect(client.getQueryState(mobileDevicesQueryKey)?.errorUpdatedAt).toBe(lastGood);
			expect(screen.getByRole("status")).toHaveTextContent("Couldn't load your devices");
		} finally {
			clock.mockRestore();
		}
	});

	it("keeps focus in the menu when the code arrives under a focused Open in Settings", async () => {
		mocks.devices.mockResolvedValue([]);
		let resolveCode: (value: unknown) => void = () => {};
		mocks.code.mockReturnValue(new Promise((resolve) => (resolveCode = resolve)));
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		(await screen.findByTestId("devices-open-settings")).focus();
		resolveCode({ code: "one-time", expiresAt: Date.now() + 600_000 });
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole("menuitem", { name: "Back to devices" })).toHaveFocus());
	});

	it("offers the Connect mobile page while the code is still being made", async () => {
		mocks.devices.mockResolvedValue([]);
		mocks.code.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		await user.click(await screen.findByTestId("devices-open-settings"));
		expect(onOpenDevicesPage).toHaveBeenCalledTimes(1);
	});

	it("only shows the Connect mobile page while a cached empty list is being read again", async () => {
		// A phone may have paired since the empty list was read, and turning the
		// connection on would unpair it.
		mocks.devices.mockReturnValue(new Promise(() => {}));
		mocks.status.mockResolvedValue({ ...onStatus, enabled: false });
		const user = userEvent.setup();
		const { onOpenDevicesPage, client } = renderMenu();
		client.setQueryData(mobileDevicesQueryKey, []);
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await waitFor(() => expect(mocks.status).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 0));
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(onOpenDevicesPage).toHaveBeenCalledTimes(1));
	});

	it("only shows the Connect mobile page from Open in Settings while phones are paired, even with the connection read as on", async () => {
		// The connection may have been turned off since that read, and pairing from
		// Settings would then turn it on, which unpairs the iPhone.
		mocks.devices.mockResolvedValue([iphone]);
		mocks.code.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: /^Devices/ }));
		await screen.findByText("iPhone 17 Pro");
		await user.click(await screen.findByTestId("devices-connect"));
		await user.click(await screen.findByTestId("devices-open-settings"));
		expect(onOpenDevicesPage).toHaveBeenCalledTimes(1);
	});

	it("only shows the Connect mobile page from Open in Settings while phones are paired and the status is unread", async () => {
		// With the status unread the connection may be off, and pairing from Settings
		// would turn it on, which unpairs the iPhone.
		mocks.devices.mockResolvedValue([iphone]);
		mocks.status.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: /^Devices/ }));
		await screen.findByText("iPhone 17 Pro");
		await user.click(await screen.findByTestId("devices-connect"));
		await user.click(await screen.findByTestId("devices-open-settings"));
		expect(onOpenDevicesPage).toHaveBeenCalledTimes(1);
	});

	it("hands keyboard focus to the next view when Connect or Back swaps it", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		(await screen.findByTestId("devices-connect")).focus();
		await user.keyboard("{Enter}");

		const back = await screen.findByRole("menuitem", { name: "Back to devices" });
		await waitFor(() => expect(back).toHaveFocus());

		await user.keyboard("{Enter}");
		await screen.findByTestId("devices-connect");
		await waitFor(() => {
			const menu = document.querySelector("[data-footer-devices-menu]");
			expect(menu?.contains(document.activeElement)).toBe(true);
		});
	});

	it("hands off to the Connect mobile page while the connection is off", async () => {
		mocks.devices.mockResolvedValue([]);
		mocks.status.mockResolvedValue({ ...onStatus, enabled: false });
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await screen.findByText("Your agents, on your phone");
		await waitFor(() => expect(mocks.status).toHaveBeenCalled());
		// Let the status land: an unknown status still opens the in-menu code.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const reads = mocks.status.mock.calls.length;
		await user.click(await screen.findByTestId("devices-connect"));
		// The handoff waits for a status read made after Connect, not the cached one.
		await waitFor(() => expect(onOpenDevicesPage).toHaveBeenCalledTimes(1));
		expect(mocks.status.mock.calls.length).toBeGreaterThan(reads);
	});

	it("shows the code in the menu when the connection was turned on since the cached status said off", async () => {
		mocks.devices.mockResolvedValue([]);
		mocks.status.mockResolvedValue({ ...onStatus, enabled: false });
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await waitFor(() => expect(mocks.status).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 0));
		// Turned on elsewhere: the read Connect makes says so. It is held, so the
		// menu is seen while it is pending.
		let resolveStatus: (value: unknown) => void = () => {};
		mocks.status.mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }));
		await user.click(await screen.findByTestId("devices-connect"));
		// Open in Settings is offered while the status is read again, and no code
		// is drawn from the cached status.
		expect(screen.getByTestId("devices-open-settings")).toBeInTheDocument();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByTestId("pairing-qr")).toBeNull();
		resolveStatus(onStatus);
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
		expect(onOpenDevicesPage).not.toHaveBeenCalled();
	});

	it("stops loading when another reader of the list answers, but not when a read is cancelled", async () => {
		mocks.devices.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { client } = renderMenu();
		client.setQueryData(mobileDevicesQueryKey, []);
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		expect(await screen.findByText("Loading devices…")).toBeInTheDocument();
		// A removal in Settings cancels the open read: that is no answer.
		await act(async () => client.cancelQueries({ queryKey: mobileDevicesQueryKey }));
		expect(screen.getByText("Loading devices…")).toBeInTheDocument();
		// The replacement read comes from another reader (the sidebar's other
		// Devices menu, or Settings), not this menu's own fetcher.
		await act(async () => client.fetchQuery({ queryKey: mobileDevicesQueryKey, queryFn: async () => [] }));
		expect(await screen.findByText("Your agents, on your phone")).toBeInTheDocument();
		expect(screen.queryByText("Loading devices…")).toBeNull();
	});

	it("does not show the empty state while a cached empty list is read again", async () => {
		let resolveList: (value: unknown) => void = () => {};
		mocks.devices.mockReturnValue(new Promise((resolve) => { resolveList = resolve; }));
		const user = userEvent.setup();
		const { client } = renderMenu();
		client.setQueryData(mobileDevicesQueryKey, []);
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		// A phone may have paired elsewhere since the empty list was read.
		expect(await screen.findByText("Loading devices…")).toBeInTheDocument();
		expect(document.querySelector("[data-devices-empty]")).toBeNull();
		expect(screen.getByTestId("devices-connect")).toBeInTheDocument();
		await act(async () => resolveList([iphone]));
		expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
		expect(document.querySelector("[data-devices-empty]")).toBeNull();
	});

	it("reads the list for Connect even after the clock moves back", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await screen.findByTestId("devices-connect");
		// The cached list now looks a minute into the future, so fresh by its clock.
		const real = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(real - 60_000);
		try {
			const reads = mocks.devices.mock.calls.length;
			await user.click(screen.getByTestId("devices-connect"));
			expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
			expect(mocks.devices.mock.calls.length).toBeGreaterThan(reads);
		} finally {
			clock.mockRestore();
		}
	});

	it("only shows the Connect mobile page when the connection is off and phones are paired", async () => {
		// Turning the connection on makes a new password, which would unpair the iPhone.
		mocks.devices.mockResolvedValue([iphone]);
		mocks.status.mockResolvedValue({ ...onStatus, enabled: false });
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices, Connected" }));
		await waitFor(() => expect(mocks.status).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 0));
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(onOpenDevicesPage).toHaveBeenCalledTimes(1));
	});

	it("opens a device on the Connect mobile page without asking it to pair", async () => {
		mocks.devices.mockResolvedValue([iphone]);
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices, Connected" }));
		await user.click(await screen.findByText("iPhone 17 Pro"));
		// Pairing turns the connection on; looking at a device must not.
		expect(onOpenDevicesPage).toHaveBeenCalledTimes(1);
	});

	it.each([
		["an empty list", [] as unknown[]],
		["paired devices", [iphone]],
	])("says a failed refresh over %s instead of showing it as current", async (_label, cached) => {
		mocks.devices.mockResolvedValue(cached);
		const user = userEvent.setup();
		const { client } = renderMenu();
		await user.click(await screen.findByRole("button", { name: /^Devices/ }));
		// The first read has landed (Connect alone shows while it is still pending).
		expect(await screen.findByText(cached.length > 0 ? "iPhone 17 Pro" : "Your agents, on your phone")).toBeInTheDocument();

		mocks.devices.mockRejectedValue(new Error("boom"));
		await act(() => client.invalidateQueries({ queryKey: mobileDevicesQueryKey }));
		expect(await screen.findByRole("menuitem", { name: "Couldn't load your devices" })).toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't load your devices");
		// The empty state is not claimed; cached rows stay under the error.
		expect(document.querySelector("img[data-devices-empty]")).toBeNull();
		if (cached.length > 0) expect(screen.getByText("iPhone 17 Pro")).toBeInTheDocument();
		expect(screen.getByTestId("devices-connect")).toBeInTheDocument();
		expect(screen.getByTestId("awake-menu-item")).toBeInTheDocument();
	});

	it("says the list could not be read instead of showing the empty state", async () => {
		mocks.devices.mockRejectedValue(new Error("boom"));
		const user = userEvent.setup();
		const { onOpenDevicesPage } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		const error = await screen.findByRole("menuitem", { name: "Couldn't load your devices" });
		// Said to screen readers too: focus can be on Connect when the read fails.
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't load your devices");
		expect(document.querySelector("img[data-devices-empty]")).toBeNull();
		// Connect and Stay Awake do not depend on the list.
		expect(screen.getByTestId("devices-connect")).toBeInTheDocument();
		expect(screen.getByTestId("awake-menu-item")).toBeInTheDocument();
		await user.click(error);
		expect(onOpenDevicesPage).toHaveBeenCalledTimes(1);
	});

	it("does not take a device that pairs before the code is on screen for the phone that scanned", async () => {
		mocks.devices.mockResolvedValue([]);
		// The code is still being made when another phone pairs with the shared password.
		let resolveCode: (value: unknown) => void = () => {};
		mocks.code.mockReturnValue(new Promise((resolve) => { resolveCode = resolve; }));
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		mocks.devices.mockResolvedValue([iphone]);
		// Past the next 2 second poll, which sees it before any code is shown.
		await act(() => vi.advanceTimersByTimeAsync(2_500));
		resolveCode({ code: "one-time", expiresAt: Date.now() + 600_000 });
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
		await act(() => vi.advanceTimersByTimeAsync(2_500));
		expect(screen.queryByText("iPhone 17 Pro was added.")).toBeNull();
		expect(screen.getByTestId("pairing-qr")).toBeInTheDocument();
	});

	it("does not take a device paired elsewhere just before Connect for the phone that scanned", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await screen.findByTestId("devices-connect");
		// Paired from Settings after the menu's list was read.
		mocks.devices.mockResolvedValue([iphone]);
		await user.click(screen.getByTestId("devices-connect"));
		await screen.findByTestId("pairing-qr");
		// Past the next 2 second poll, nothing new has appeared.
		await act(() => vi.advanceTimersByTimeAsync(2_500));
		expect(screen.queryByText("iPhone 17 Pro was added.")).toBeNull();
		expect(screen.getByTestId("pairing-qr")).toBeInTheDocument();
	});

	it("says a failed status refresh while the code is up, and recovers on the next read", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = useTimedUser();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();

		mocks.status.mockRejectedValue(new Error("daemon down"));
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		const retry = await screen.findByTestId("devices-list-retry");
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't load your devices");
		mocks.status.mockResolvedValue(onStatus);
		await user.click(retry);
		await waitFor(() => expect(screen.queryByTestId("devices-list-retry")).toBeNull());
	});

	it("offers the connection's status again when its first read fails", async () => {
		mocks.devices.mockResolvedValue([]);
		mocks.status.mockRejectedValue(new Error("daemon down"));
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));

		const retry = await screen.findByTestId("devices-list-retry");
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't load your devices");

		mocks.status.mockResolvedValue(onStatus);
		await user.click(retry);
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
	});

	it("says so and offers the list again when the read at Connect fails", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await screen.findByTestId("devices-connect");
		// The list loaded before; the fresh read pairing waits for does not.
		mocks.devices.mockRejectedValue(new Error("boom"));
		await user.click(screen.getByTestId("devices-connect"));
		const retry = await screen.findByTestId("devices-list-retry");
		// A menu row, so arrow keys reach it.
		expect(retry).toHaveAttribute("role", "menuitem");
		// Shown under the square, and announced: the status region says it too.
		expect(screen.getAllByText("Couldn't load your devices")).toHaveLength(2);
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't load your devices");
		expect(screen.queryByTestId("pairing-qr")).toBeNull();

		mocks.devices.mockResolvedValue([]);
		await user.click(retry);
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
	});

	it("keeps Try again after the read at Connect fails, even when a later poll succeeds", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		const { client } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await screen.findByTestId("devices-connect");
		mocks.devices.mockRejectedValueOnce(new Error("boom"));
		await user.click(screen.getByTestId("devices-connect"));
		await screen.findByTestId("devices-list-retry");
		// A background poll succeeds, which clears the list's error but is no
		// baseline: the failure and its Try again stay until one is taken.
		await act(() => client.refetchQueries({ queryKey: mobileDevicesQueryKey }));
		await waitFor(() => expect(client.getQueryState(mobileDevicesQueryKey)?.status).toBe("success"));
		expect(screen.getByTestId("devices-list-retry")).toBeInTheDocument();
		expect(screen.queryByTestId("pairing-qr")).toBeNull();
		await user.click(screen.getByTestId("devices-list-retry"));
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
	});

	it("keeps Try again while its read is stalled, and starts the read over when chosen again", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await screen.findByTestId("devices-connect");
		mocks.devices.mockRejectedValueOnce(new Error("boom"));
		await user.click(screen.getByTestId("devices-connect"));
		const retry = await screen.findByTestId("devices-list-retry");
		// The retry's read never answers: the failure and Try again stay, marked busy.
		mocks.devices.mockImplementationOnce(() => new Promise(() => {}));
		await user.click(retry);
		await waitFor(() => expect(screen.getByTestId("devices-list-retry")).toHaveAttribute("aria-busy", "true"));
		expect(screen.getAllByText("Couldn't load your devices")).toHaveLength(2);
		expect(screen.queryByTestId("pairing-qr")).toBeNull();
		// Choosing it again drops the stalled read for one that answers.
		mocks.devices.mockResolvedValue([]);
		await user.click(screen.getByTestId("devices-list-retry"));
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
		expect(screen.queryByTestId("devices-list-retry")).toBeNull();
	});

	it("cancels a stalled read at Connect when Back leaves the code", async () => {
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await screen.findByText("Your agents, on your phone");
		let request: AbortSignal | undefined;
		mocks.devices.mockImplementation(({ signal }: { signal?: AbortSignal } = {}) => {
			request = signal;
			return new Promise(() => {});
		});
		await user.click(screen.getByTestId("devices-connect"));
		await waitFor(() => expect(request).toBeDefined());
		expect(request?.aborted).toBe(false);
		await user.click(screen.getByRole("menuitem", { name: "Back to devices" }));
		// Left behind, it would hold a reopened menu on its stalled read.
		await waitFor(() => expect(request?.aborted).toBe(true));
	});

	it("takes the baseline from a read started for Connect, not a cache write while it runs", async () => {
		// The iPhone paired before Connect but the cached list is empty. A revoke
		// elsewhere cancels the baseline read and patches the cache while the read
		// replacing it is still out; that read returns the iPhone, which must not
		// be taken for the scan.
		mocks.devices.mockResolvedValue([]);
		const user = userEvent.setup();
		const { client } = renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await screen.findByText("Your agents, on your phone");
		const readsBefore = mocks.devices.mock.calls.length;
		let finishReplacement: (list: unknown[]) => void = () => {};
		mocks.devices
			.mockReturnValueOnce(new Promise(() => {}))
			.mockReturnValueOnce(new Promise((resolve) => { finishReplacement = resolve; }))
			.mockResolvedValue([iphone]);
		await user.click(await screen.findByTestId("devices-connect"));
		await waitFor(() => expect(client.isFetching({ queryKey: mobileDevicesQueryKey })).toBe(1));
		await act(async () => {
			await client.cancelQueries({ queryKey: mobileDevicesQueryKey });
			client.setQueryData(mobileDevicesQueryKey, []);
		});
		await waitFor(() => expect(mocks.devices.mock.calls.length).toBe(readsBefore + 2));
		await act(async () => finishReplacement([iphone]));
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
		expect(client.getQueryData(mobileDevicesQueryKey)).toEqual([iphone]);
		// The revoke's own refresh brings the same list: still nothing paired.
		await act(() => client.invalidateQueries({ queryKey: mobileDevicesQueryKey }));
		expect(document.querySelector("[data-devices-paired]")).toBeNull();
		expect(screen.getByTestId("pairing-qr")).toBeInTheDocument();
	});

	it("offers the code again when it could not be made", async () => {
		mocks.devices.mockResolvedValue([]);
		mocks.code.mockRejectedValue(new Error("no code"));
		const user = userEvent.setup();
		renderMenu();
		await user.click(await screen.findByRole("button", { name: "Devices" }));
		await user.click(await screen.findByTestId("devices-connect"));
		const retry = await screen.findByTestId("devices-code-retry");
		expect(retry).toHaveAttribute("role", "menuitem");
		// Screen readers hear the failure, not "Preparing…", and the copy under the
		// warning says it too instead of asking for a scan.
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't create a pairing code");
		expect(document.querySelector("[data-devices-scan-copy]")).toHaveTextContent("Couldn't create a pairing code");
		expect(screen.queryByText(/point the camera at this code/)).toBeNull();
		// If Generate keeps failing, the Connect mobile page is still one row away.
		expect(screen.getByTestId("devices-open-settings")).toBeInTheDocument();
		mocks.code.mockResolvedValue({ code: "one-time", expiresAt: Date.now() + 600_000 });
		retry.focus();
		await user.keyboard("{Enter}");
		expect(await screen.findByTestId("pairing-qr")).toBeInTheDocument();
		// The retry row went away under focus; Back takes it so the arrow keys still work.
		await waitFor(() => expect(screen.getByRole("menuitem", { name: "Back to devices" })).toHaveFocus());
	});
});

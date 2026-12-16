import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DevicePanel, isDeviceOn, ROOM_RETRY_MS, withOpenedLease } from "./DevicePanel";
import { TooltipProvider } from "./ui/tooltip";

const { deleteMock, getMock, postMock } = vi.hoisted(() => ({ deleteMock: vi.fn(), getMock: vi.fn(), postMock: vi.fn() }));

const playMjpeg = vi.fn(() => ({ stop: vi.fn() }));
const playH264 = vi.fn(() => ({ stop: vi.fn() }));
vi.mock("../lib/device-stream", () => ({ playMjpeg: (...args: unknown[]) => playMjpeg(...(args as [])), playH264: (...args: unknown[]) => playH264(...(args as [])) }));

vi.mock("../lib/api-client", () => ({
	apiClient: { DELETE: deleteMock, GET: getMock, POST: postMock },
	apiErrorMessage: (error: unknown) => (error && typeof error === "object" && "message" in error ? String(error.message) : ""),
	getApiBaseUrl: () => "http://127.0.0.1:3001",
}));

class FakeSocket {
	static instances: FakeSocket[] = [];
	static OPEN = 1;
	readyState = 0;
	binaryType = "blob";
	sent: unknown[] = [];
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	constructor(readonly url: string) {
		FakeSocket.instances.push(this);
	}
	send(data: unknown) {
		this.sent.push(data);
	}
	close() {
		this.readyState = 3;
	}
	open() {
		this.readyState = FakeSocket.OPEN;
		this.onopen?.();
	}
	/** A message from the hub: a tag byte and JSON, as serve-sim frames them. */
	receive(tag: number, body: unknown) {
		const json = new TextEncoder().encode(JSON.stringify(body));
		const bytes = new Uint8Array(json.length + 1);
		bytes[0] = tag;
		bytes.set(json, 1);
		this.onmessage?.({ data: bytes.buffer });
	}
}

/** The JSON of an iOS input frame the panel sent (tag byte, then JSON). */
function sentJson(frame: unknown): { tag: number; body: Record<string, unknown> } {
	const bytes = frame as Uint8Array;
	return { tag: bytes[0], body: JSON.parse(new TextDecoder().decode(bytes.subarray(1))) as Record<string, unknown> };
}

/** Taps the screen canvas at (x, y) in a 200 × 100 box on the page. */
function tapScreen(canvas: HTMLElement, x: number, y: number) {
	canvas.setPointerCapture = vi.fn();
	canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
	act(() => {
		canvas.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: x, clientY: y }));
		canvas.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: x, clientY: y }));
	});
}

// A screen the hub reports holds for SCREEN_SETTLE_MS before the frame takes it.
const settled = { timeout: 3000 };
const duoCover = {
	identifier: "phone15",
	frame: { width: 532, height: 715 },
	body: { x: 9, y: 9, width: 514, height: 706 },
	screen: { x: 34, y: 23, width: 466, height: 678 },
	screenCornerRadii: { topLeft: 8, topRight: 59, bottomRight: 59, bottomLeft: 8 },
	screenId: 1,
	compositeImage: "PhoneComposite",
	buttons: [{ image: "X_Power BTN", onTop: false, frame: { x: 503, y: 211, width: 16, height: 113 } }],
};
const duoInner = {
	identifier: "phone14",
	frame: { width: 680, height: 944 },
	body: { x: 10, y: 10, width: 660, height: 924 },
	screen: { x: 27, y: 27, width: 626, height: 890 },
	screenRadius: 51.5,
	screenId: 3,
	compositeImage: "PhoneComposite",
};
const iphoneChrome = {
	identifier: "phone11",
	frame: { width: 454, height: 908 },
	body: { x: 9, y: 0, width: 436, height: 908 },
	screen: { x: 26, y: 17, width: 402, height: 874 },
	screenCornerRadii: { topLeft: 62, topRight: 62, bottomRight: 62, bottomLeft: 62 },
	screenId: 1,
	compositeImage: "PhoneComposite",
	buttons: [],
};

const iosLease = {
	sessionId: "ao-1",
	provider: "local",
	reason: "Runs on this machine",
	device: { id: "UDID-1", name: "iPhone 17 Pro", platform: "ios", version: "iOS 26.5", booted: true },
	agentDevice: { command: "/ao/agent-device", args: [] },
	openedAt: "2026-10-26T00:00:00Z",
};

const androidLease = {
	...iosLease,
	device: { id: "emulator-5554", name: "Pixel 9", platform: "android", version: "Android 16", booted: true },
	openedAt: "2026-10-26T00:05:00Z",
};

function status(overrides: Record<string, unknown> = {}) {
	return {
		enabled: true,
		state: "ready",
		platforms: [{ platform: "ios", available: true }, { platform: "android", available: false, reason: "Install the Android SDK." }],
		devices: [
			{ id: "UDID-1", name: "iPhone 17 Pro", platform: "ios", version: "iOS 26.5", booted: true },
			{ id: "UDID-2", name: "iPhone Air", platform: "ios", version: "iOS 26.5", booted: false },
		],
		leases: [{ ...iosLease, sessionId: "ao-2", device: { id: "UDID-2", name: "iPhone Air", platform: "ios", booted: false } }],
		...overrides,
	};
}

function mockApi({ deviceStatus = status(), lease = null as unknown, leases = undefined as unknown[] | undefined }: { deviceStatus?: unknown; lease?: unknown; leases?: unknown[] } = {}) {
	getMock.mockImplementation(async (path: string) => {
		if (path === "/api/v1/devices") return { data: deviceStatus };
		return { data: leases ? { lease, leases } : { lease } };
	});
	postMock.mockResolvedValue({ data: {} });
}

function renderPanel(ui: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrap = (node: ReactNode) => (
		<QueryClientProvider client={client}>
			<TooltipProvider>{node}</TooltipProvider>
		</QueryClientProvider>
	);
	const view = render(wrap(ui));
	return { ...view, rerender: (next: ReactNode) => view.rerender(wrap(next)) };
}

async function liveSocket() {
	await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
	const socket = FakeSocket.instances.at(-1)!;
	act(() => socket.open());
	return socket;
}

describe("DevicePanel", () => {
	beforeEach(() => {
		FakeSocket.instances = [];
		vi.stubGlobal("WebSocket", FakeSocket);
		// No Xcode frames unless a test serves the hub's catalog.
		vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		getMock.mockReset();
		postMock.mockReset();
		deleteMock.mockReset();
		playMjpeg.mockClear();
		playH264.mockClear();
	});

	it("offers to set up the tools before anything else", async () => {
		mockApi({ deviceStatus: status({ enabled: false, state: "off", devices: [], leases: [] }) });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("heading", { name: "Run your apps on a simulator" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Set up tools" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/devices/setup");
	});

	it("says why setup failed, with home paths written as ~, and offers to retry", async () => {
		mockApi({ deviceStatus: status({ state: "error", error: "device hub exited; see /Users/me/.ao/data/devices/hub.log", devices: [], leases: [] }) });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("alert")).toHaveTextContent("device hub exited; see ~/.ao/data/devices/hub.log");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/devices/setup");
	});

	it("offers setup rather than show a device kept from before support was off", async () => {
		mockApi({ deviceStatus: status({ enabled: false, state: "off", devices: [], leases: [iosLease] }), lease: iosLease });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("button", { name: "Set up tools" })).toBeInTheDocument();
		expect(FakeSocket.instances).toHaveLength(0);
	});

	it("lets the user choose a platform once the tools are ready, saying which need setup", async () => {
		mockApi();
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("button", { name: "iOS, Ready" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Android, Needs setup" }));
		expect(screen.getByRole("heading", { name: "Set up Android" })).toBeInTheDocument();
		expect(screen.getByText("Install Android Studio from developer.android.com.")).toBeInTheDocument();
		const calls = getMock.mock.calls.length;
		await userEvent.click(screen.getByRole("button", { name: "Check again" }));
		await waitFor(() => expect(getMock.mock.calls.length).toBeGreaterThan(calls));
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("heading", { name: "Choose a simulator" })).toBeInTheDocument();
	});

	it("walks through what an Android SDK is missing, with its path written as ~", async () => {
		mockApi({
			deviceStatus: status({
				platforms: [
					{ platform: "ios", available: true },
					{ platform: "android", available: false, reason: "The Android SDK at /Users/me/Library/Android/sdk is missing the command-line tools (avdmanager)." },
				],
			}),
		});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Android, Needs setup" }));
		expect(screen.getByText("Android SDK found at ~/Library/Android/sdk.")).toBeInTheDocument();
		expect(screen.getByText(/Android SDK Command-line Tools \(latest\)/)).toBeInTheDocument();
		expect(screen.queryByText(/\/Users\/me/)).not.toBeInTheDocument();
	});

	it("says a platform this host can never run is unavailable", async () => {
		mockApi({ deviceStatus: status({ platforms: [{ platform: "ios", available: false, reason: "iOS Simulators need macOS with Xcode." }, { platform: "android", available: true }] }) });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "iOS, Unavailable" }));
		expect(screen.getByRole("heading", { name: "iOS can't run here" })).toBeInTheDocument();
		expect(screen.getByText("iOS Simulators need macOS with Xcode.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
	});

	it("goes straight to the install guides when nothing can run yet", async () => {
		mockApi({
			deviceStatus: status({
				enabled: false,
				state: "off",
				devices: [],
				leases: [],
				platforms: [
					{ platform: "ios", available: false, reason: "Install Xcode and an iOS Simulator runtime (Xcode Settings → Components)." },
					{ platform: "android", available: false, reason: "Install the Android SDK (platform-tools and emulator) or set ANDROID_HOME." },
				],
			}),
		});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Set up tools" }));
		// There is nothing to install the tools for yet.
		expect(postMock).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Android, Needs setup" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "iOS, Needs setup" }));
		expect(screen.getByRole("heading", { name: "Set up iOS" })).toBeInTheDocument();
		expect(screen.getByText("Install Xcode from the Mac App Store.")).toBeInTheDocument();
	});

	it("goes to the install guides from a failed setup once nothing can run", async () => {
		mockApi({
			deviceStatus: status({
				state: "error",
				error: "device hub exited during startup",
				devices: [],
				leases: [],
				platforms: [
					{ platform: "ios", available: false, reason: "Install Xcode and an iOS Simulator runtime (Xcode Settings → Components)." },
					{ platform: "android", available: false, reason: "Install the Android SDK (platform-tools and emulator) or set ANDROID_HOME." },
				],
			}),
		});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
		// The daemon would refuse a setup with nothing to run it for.
		expect(postMock).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "iOS, Needs setup" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Android, Needs setup" })).toBeInTheDocument();
	});

	it("sets up the tools when a platform becomes ready after its guide", async () => {
		let deviceStatus = status({
			enabled: false,
			state: "off",
			devices: [],
			leases: [],
			platforms: [
				{ platform: "ios", available: false, reason: "Install Xcode and an iOS Simulator runtime (Xcode Settings → Components)." },
				{ platform: "android", available: false, reason: "Install the Android SDK (platform-tools and emulator) or set ANDROID_HOME." },
			],
		});
		getMock.mockImplementation(async (path: string) => (path === "/api/v1/devices" ? { data: deviceStatus } : { data: { lease: null } }));
		postMock.mockResolvedValue({ data: {} });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Set up tools" }));
		await userEvent.click(screen.getByRole("button", { name: "iOS, Needs setup" }));
		// Xcode is installed now.
		deviceStatus = { ...deviceStatus, platforms: [{ platform: "ios", available: true }, deviceStatus.platforms[1]] };
		await userEvent.click(screen.getByRole("button", { name: "Check again" }));
		await userEvent.click(await screen.findByRole("button", { name: "iOS, Ready" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/devices/setup");
	});

	it("opens a free device and blocks one another session holds", async () => {
		mockApi();
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "iOS, Ready" }));
		expect(screen.getByText("iPhone 17 Pro")).toBeInTheDocument();
		const buttons = screen.getAllByRole("button", { name: "Open" });
		expect(buttons[1]).toBeDisabled();
		expect(screen.getByText(/In use by ao-2/)).toBeInTheDocument();
		await userEvent.click(buttons[0]);
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/open", {
			params: { path: { sessionId: "ao-1" } },
			body: { deviceId: "UDID-1", platform: "ios" },
		});
	});

	it("shows the newest of two devices and switches between them", async () => {
		const bothAvailable = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }] });
		mockApi({ deviceStatus: bothAvailable, lease: androidLease, leases: [iosLease, androidLease] });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		const switcher = await screen.findByRole("tablist", { name: "Session devices" });
		expect(switcher).toBeInTheDocument();
		expect(screen.getByRole("tab", { name: "Android 16" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByText("Pixel 9")).toBeInTheDocument();
		await waitFor(() => expect(playH264).toHaveBeenCalled());
		expect((playH264.mock.calls.at(-1) as unknown[])[0]).toContain("platform=android");

		await userEvent.click(screen.getByRole("tab", { name: "iOS 26.5" }));
		expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
		await waitFor(() => expect(playMjpeg).toHaveBeenCalled());
		expect((playMjpeg.mock.calls.at(-1) as unknown[])[0]).toContain("platform=ios");
		// The session holds both platforms, so there is nothing to add.
		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		expect(screen.queryByRole("menuitem", { name: /^Add / })).not.toBeInTheDocument();
		// The daemon holds only the Android device once the iOS one is released.
		postMock.mockImplementation(async (path: string) => {
			if (path.endsWith("/device/close")) mockApi({ deviceStatus: bothAvailable, lease: androidLease, leases: [androidLease] });
			return { data: {} };
		});
		await userEvent.click(await screen.findByRole("menuitem", { name: "Release device" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/close", { params: { path: { sessionId: "ao-1" } }, body: { platform: "ios" } });
		// Released: the other device is shown, without the switcher.
		expect(await screen.findByText("Pixel 9")).toBeInTheDocument();
		expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
	});

	it("keeps keyboard focus on the switch as it changes device", async () => {
		const bothAvailable = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }] });
		mockApi({ deviceStatus: bothAvailable, lease: androidLease, leases: [iosLease, androidLease] });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		const android = await screen.findByRole("tab", { name: "Android 16" });
		act(() => android.focus());
		await userEvent.keyboard("{ArrowLeft}");
		expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
		expect(screen.getByRole("tab", { name: "iOS 26.5" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("tab", { name: "iOS 26.5" })).toHaveFocus();
		// The selected tab controls the panel showing its device.
		const panel = screen.getByRole("tabpanel", { name: "iOS 26.5" });
		expect(screen.getByRole("tab", { name: "iOS 26.5" })).toHaveAttribute("aria-controls", panel.id);
		expect(within(panel).getByRole("img", { name: /iPhone 17 Pro/ })).toBeInTheDocument();
		await userEvent.keyboard("{ArrowRight}");
		expect(await screen.findByText("Pixel 9")).toBeInTheDocument();
		expect(screen.getByRole("tab", { name: "Android 16" })).toHaveFocus();
	});

	it("names each switch tab's platform even when the version leaves it out", async () => {
		const bothAvailable = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }] });
		const bare = { ...androidLease, device: { ...androidLease.device, version: "15.0" } };
		mockApi({ deviceStatus: bothAvailable, lease: bare, leases: [iosLease, bare] });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("tab", { name: "Android 15.0" })).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("tab", { name: "iOS 26.5" })).toBeInTheDocument();
	});

	it("adds a device of the other platform from the device menu", async () => {
		const bothAvailable = status({
			platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }],
			devices: [...(status().devices as unknown[]), { id: "Pixel_9", name: "Pixel 9", platform: "android", booted: false }],
		});
		mockApi({ deviceStatus: bothAvailable, lease: iosLease, leases: [iosLease] });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
		expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Add Android device" }));
		expect(await screen.findByRole("heading", { name: "Android" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Open" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/open", {
			params: { path: { sessionId: "ao-1" } },
			body: { deviceId: "Pixel_9", platform: "android" },
		});
	});

	it("streams the leased device and sends taps and buttons over the input socket", async () => {
		mockApi({ lease: iosLease });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		// iOS draws the MJPEG stream on a canvas, without the daemon's repeated frame.
		await waitFor(() => expect(playMjpeg).toHaveBeenCalled());
		expect((playMjpeg.mock.calls[0] as unknown[])[0]).toBe("http://127.0.0.1:3001/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/helper/UDID-1/stream.mjpeg?repeat=0&platform=ios");
		expect(playH264).not.toHaveBeenCalled();
		expect(screen.getByText("iOS 26.5")).toBeInTheDocument();
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
		const socket = FakeSocket.instances[0];
		expect(socket.url).toBe("ws://127.0.0.1:3001/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/helper/ws?device=UDID-1&platform=ios");
		socket.open();
		// iOS Home goes through the daemon's device driver: the simulator's own
		// Home button does nothing on a Face ID iPhone.
		await userEvent.click(await screen.findByRole("button", { name: "Home" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/button", { params: { path: { sessionId: "ao-1" } }, body: { button: "home", platform: "ios" } });
		expect(socket.sent).toHaveLength(0);
		expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();

		// Releasing and shutting down are named in the device menu, as on the phone.
		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Release device" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/close", { params: { path: { sessionId: "ao-1" } }, body: { platform: "ios" } });
		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Shut down device" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/close", { params: { path: { sessionId: "ao-1" } }, body: { platform: "ios", shutdown: true } });
	});

	it("lists connected phones apart from the emulators and says what a phone not ready needs", async () => {
		mockApi({
			deviceStatus: status({
				platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }],
				devices: [
					{ id: "emulator-5554", name: "Pixel 9", platform: "android", version: "Android 16", booted: false },
					{ id: "69101XEA33V537", name: "Google Pixel 10a", platform: "android", version: "Android 17.0", booted: true, physical: true },
					{ id: "R5CT1234ABC", name: "Android phone", platform: "android", booted: false, physical: true, problem: "unauthorized" },
				],
				leases: [],
			}),
		});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Android, Ready" }));
		const connected = screen.getByRole("region", { name: "Connected" });
		const emulators = screen.getByRole("region", { name: "Emulators" });
		expect(within(connected).getByText("Google Pixel 10a")).toBeInTheDocument();
		expect(within(connected).getByText("Allow USB debugging on the phone")).toBeInTheDocument();
		expect(within(connected).getByText("Android 17.0 · Ready")).toBeInTheDocument();
		expect(within(emulators).getByText("Pixel 9")).toBeInTheDocument();
		const [ready, unauthorized] = within(connected).getAllByRole("button", { name: "Open" });
		expect(unauthorized).toBeDisabled();
		await userEvent.click(ready!);
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/open", {
			params: { path: { sessionId: "ao-1" } },
			body: { deviceId: "69101XEA33V537", platform: "android" },
		});
	});

	it("opens a connected phone when only adb is installed, and keeps the emulator setup a step away", async () => {
		mockApi({
			deviceStatus: status({
				platforms: [
					{ platform: "ios", available: false, reason: "iOS Simulators need macOS with Xcode." },
					{ platform: "android", available: false, phones: true, reason: "The Android SDK at /home/me/Android/Sdk is missing platform-tools or the emulator." },
				],
				devices: [
					{ id: "69101XEA33V537", name: "Google Pixel 10a", platform: "android", booted: true, physical: true },
					{ id: "0123ABCDEF", name: "Android phone", platform: "android", booted: false, physical: true, problem: "no_permission" },
				],
				leases: [],
			}),
		});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: /^Android,/ }));
		expect(screen.getByText("Linux can't open it. Add a udev rule, then plug it in again.")).toBeInTheDocument();
		await userEvent.click(screen.getAllByRole("button", { name: "Open" })[0]!);
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/open", {
			params: { path: { sessionId: "ao-1" } },
			body: { deviceId: "69101XEA33V537", platform: "android" },
		});
		await userEvent.click(screen.getByRole("button", { name: "Set up emulators" }));
		expect(await screen.findByText(/missing platform-tools or the emulator|Android Emulator/)).toBeInTheDocument();
	});

	it("asks for a phone when only adb is installed and none is plugged in", async () => {
		mockApi({
			deviceStatus: status({
				platforms: [
					{ platform: "ios", available: false, reason: "iOS Simulators need macOS with Xcode." },
					{ platform: "android", available: false, phones: true, reason: "The Android SDK at /home/me/Android/Sdk is missing platform-tools or the emulator." },
				],
				devices: [],
				leases: [],
			}),
		});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: /^Android,/ }));
		expect(screen.getByText("No phones connected. Plug one in with USB debugging on.")).toBeInTheDocument();
		expect(screen.queryByText(/No Android emulators found/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Set up emulators" })).toBeInTheDocument();
	});

	it("reaches the emulator setup from the added-device picker without letting the held device go", async () => {
		mockApi({
			deviceStatus: status({
				platforms: [
					{ platform: "ios", available: true },
					{ platform: "android", available: false, phones: true, reason: "The Android SDK at /home/me/Android/Sdk is missing platform-tools or the emulator." },
				],
				devices: [{ id: "69101XEA33V537", name: "Google Pixel 10a", platform: "android", booted: true, physical: true }],
				leases: [iosLease],
			}),
			lease: iosLease,
			leases: [iosLease],
		});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Add Android device" }));
		await userEvent.click(await screen.findByRole("button", { name: "Set up emulators" }));
		expect(await screen.findByText(/missing platform-tools or the emulator|Android Emulator/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(await screen.findByText("Google Pixel 10a")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(await screen.findByText("iPhone 17 Pro")).toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/close", expect.anything());
	});

	it("connects to a held phone the daemon has no word on yet instead of calling it unplugged", async () => {
		mockApi({ lease: { ...androidLease, device: { id: "69101XEA33V537", name: "Google Pixel 10a", platform: "android", booted: false, physical: true } } });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("status", { name: "Connecting…" })).toBeInTheDocument();
		expect(screen.queryByText("Not connected. Plug it in to continue.")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Start" })).not.toBeInTheDocument();
	});

	it("says to plug a held phone back in, offers no Start, and never shuts a phone down", async () => {
		mockApi({ lease: { ...androidLease, device: { id: "69101XEA33V537", name: "Google Pixel 10a", platform: "android", booted: false, physical: true, problem: "disconnected" } } });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("status", { name: "Not connected. Plug it in to continue." })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Start" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		expect(await screen.findByRole("menuitem", { name: "Release device" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Shut down device" })).not.toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/open", expect.anything());
	});

	it("pairs a phone over Wi-Fi from a QR code and stops waiting when cancelled", async () => {
		const androidReady = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }], devices: [], leases: [] });
		const qr = "WIFI:T:ADB;S:ao-k3m9x2p7qa;P:x7h2m9q4kc;;";
		let pairing: Record<string, unknown> = { id: "p-1", qr, state: "waiting", expiresAt: "2026-12-07T10:00:00Z" };
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/devices") return { data: androidReady };
			if (path === "/api/v1/devices/wireless-pairings/{pairingId}") return { data: { pairing } };
			return { data: { lease: null } };
		});
		postMock.mockImplementation(async (path: string) => (path === "/api/v1/devices/wireless-pairings" ? { data: { pairing } } : { data: {} }));
		deleteMock.mockResolvedValue({});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Android, Ready" }));

		// Cancelled while it waits: the daemon stops waiting for a scan.
		await userEvent.click(screen.getByRole("button", { name: "Pair over Wi-Fi" }));
		const dialog = await screen.findByRole("dialog", { name: "Pair a phone over Wi-Fi" });
		expect(await within(dialog).findByText("Waiting for the phone to scan the code…")).toBeInTheDocument();
		expect(dialog.querySelector(`[data-qr-value="${qr}"]`)).not.toBeNull();
		await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(deleteMock).toHaveBeenCalledWith("/api/v1/devices/wireless-pairings/{pairingId}", { params: { path: { pairingId: "p-1" } } }));

		// Scanned and connected: it says which phone, and closing then stops nothing.
		deleteMock.mockClear();
		pairing = { ...pairing, state: "connected", device: { id: "adb-69101XEA33V537-AbCdEf._adb-tls-connect._tcp", name: "Google Pixel 10a", platform: "android", booted: true, physical: true, wireless: true } };
		await userEvent.click(screen.getByRole("button", { name: "Pair over Wi-Fi" }));
		const again = await screen.findByRole("dialog", { name: "Pair a phone over Wi-Fi" });
		expect(await within(again).findByText("Paired with Google Pixel 10a")).toBeInTheDocument();
		await userEvent.click(within(again).getByRole("button", { name: "Done" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(deleteMock).not.toHaveBeenCalled();
	});

	it("keeps a pairing open while an agent opens a device for the session", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const androidReady = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }], devices: [], leases: [] });
			const pairing = { id: "p-1", qr: "WIFI:T:ADB;S:ao-k3m9x2p7qa;P:x7h2m9q4kc;;", state: "waiting", expiresAt: "2026-12-07T10:00:00Z" };
			let lease: unknown = null;
			getMock.mockImplementation(async (path: string) => {
				if (path === "/api/v1/devices") return { data: androidReady };
				if (path === "/api/v1/devices/wireless-pairings/{pairingId}") return { data: { pairing } };
				return { data: { lease } };
			});
			postMock.mockImplementation(async (path: string) => (path === "/api/v1/devices/wireless-pairings" ? { data: { pairing } } : { data: {} }));
			deleteMock.mockResolvedValue({});
			renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			await userEvent.click(await screen.findByRole("button", { name: "Android, Ready" }));
			await userEvent.click(screen.getByRole("button", { name: "Pair over Wi-Fi" }));
			const dialog = await screen.findByRole("dialog", { name: "Pair a phone over Wi-Fi" });
			expect(await within(dialog).findByText("Waiting for the phone to scan the code…")).toBeInTheDocument();

			lease = androidLease;
			await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
			await waitFor(() => expect(screen.queryByRole("button", { name: "Pair over Wi-Fi" })).not.toBeInTheDocument());
			expect(screen.getByRole("dialog", { name: "Pair a phone over Wi-Fi" })).toBeInTheDocument();
			expect(deleteMock).not.toHaveBeenCalled();
			await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
			await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
			expect(deleteMock).toHaveBeenCalledWith("/api/v1/devices/wireless-pairings/{pairingId}", { params: { path: { pairingId: "p-1" } } });
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops a pairing whose start answers after the dialog closed", async () => {
		const androidReady = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }], devices: [], leases: [] });
		const pairing = { id: "p-late", qr: "WIFI:T:ADB;S:ao-k3m9x2p7qa;P:x7h2m9q4kc;;", state: "waiting", expiresAt: "2026-12-07T10:00:00Z" };
		getMock.mockImplementation(async (path: string) => (path === "/api/v1/devices" ? { data: androidReady } : { data: { lease: null } }));
		let answer: (value: unknown) => void = () => {};
		postMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
		deleteMock.mockResolvedValue({});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Android, Ready" }));
		await userEvent.click(screen.getByRole("button", { name: "Pair over Wi-Fi" }));
		const dialog = await screen.findByRole("dialog", { name: "Pair a phone over Wi-Fi" });
		await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(deleteMock).not.toHaveBeenCalled();

		await act(async () => answer({ data: { pairing } }));
		await waitFor(() => expect(deleteMock).toHaveBeenCalledWith("/api/v1/devices/wireless-pairings/{pairingId}", { params: { path: { pairingId: "p-late" } } }));
	});

	it("asks again to stop a pairing when the request does not get through", async () => {
		const androidReady = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }], devices: [], leases: [] });
		const pairing = { id: "p-1", qr: "WIFI:T:ADB;S:ao-k3m9x2p7qa;P:x7h2m9q4kc;;", state: "waiting", expiresAt: "2026-12-07T10:00:00Z" };
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/devices") return { data: androidReady };
			if (path === "/api/v1/devices/wireless-pairings/{pairingId}") return { data: { pairing } };
			return { data: { lease: null } };
		});
		postMock.mockImplementation(async (path: string) => (path === "/api/v1/devices/wireless-pairings" ? { data: { pairing } } : { data: {} }));
		deleteMock.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Android, Ready" }));
		await userEvent.click(screen.getByRole("button", { name: "Pair over Wi-Fi" }));
		const dialog = await screen.findByRole("dialog", { name: "Pair a phone over Wi-Fi" });
		expect(await within(dialog).findByText("Waiting for the phone to scan the code…")).toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
		expect(deleteMock).toHaveBeenLastCalledWith("/api/v1/devices/wireless-pairings/{pairingId}", { params: { path: { pairingId: "p-1" } } });
	});

	it("says when it cannot check on a pairing, and carries on once it can", async () => {
		const androidReady = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }], devices: [], leases: [] });
		const pairing = { id: "p-1", qr: "WIFI:T:ADB;S:ao-k3m9x2p7qa;P:x7h2m9q4kc;;", state: "waiting", expiresAt: "2026-12-07T10:00:00Z" };
		let reachable = true;
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/devices") return { data: androidReady };
			if (path === "/api/v1/devices/wireless-pairings/{pairingId}") {
				if (!reachable) throw new TypeError("Failed to fetch");
				return { data: { pairing } };
			}
			return { data: { lease: null } };
		});
		postMock.mockImplementation(async (path: string) => (path === "/api/v1/devices/wireless-pairings" ? { data: { pairing } } : { data: {} }));
		deleteMock.mockResolvedValue({});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Android, Ready" }));
		await userEvent.click(screen.getByRole("button", { name: "Pair over Wi-Fi" }));
		const dialog = await screen.findByRole("dialog", { name: "Pair a phone over Wi-Fi" });
		expect(await within(dialog).findByText("Waiting for the phone to scan the code…")).toBeInTheDocument();

		reachable = false;
		expect(await within(dialog).findByText("Lost touch with the pairing (Failed to fetch). Still trying…", {}, { timeout: 3000 })).toBeInTheDocument();
		reachable = true;
		expect(await within(dialog).findByText("Waiting for the phone to scan the code…", {}, { timeout: 3000 })).toBeInTheDocument();
	});

	it("ends a pairing the daemon no longer has and offers a new code", async () => {
		const androidReady = status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }], devices: [], leases: [] });
		const first = { id: "p-1", qr: "WIFI:T:ADB;S:ao-k3m9x2p7qa;P:x7h2m9q4kc;;", state: "waiting", expiresAt: "2026-12-07T10:00:00Z" };
		const second = { ...first, id: "p-2", qr: "WIFI:T:ADB;S:ao-m4n8r2t6vb;P:c3d7f9h2jk;;" };
		let replaced = false;
		getMock.mockImplementation(async (path: string, init?: { params?: { path?: { pairingId?: string } } }) => {
			if (path === "/api/v1/devices") return { data: androidReady };
			if (path === "/api/v1/devices/wireless-pairings/{pairingId}") {
				const id = init?.params?.path?.pairingId;
				if (id === "p-1" && replaced) return { error: { code: "DEVICE_PAIRING_NOT_FOUND", message: "No pairing with that id is under way." } };
				return { data: { pairing: id === "p-2" ? second : first } };
			}
			return { data: { lease: null } };
		});
		postMock.mockResolvedValueOnce({ data: { pairing: first } }).mockResolvedValueOnce({ data: { pairing: second } });
		deleteMock.mockResolvedValue({});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Android, Ready" }));
		await userEvent.click(screen.getByRole("button", { name: "Pair over Wi-Fi" }));
		const dialog = await screen.findByRole("dialog", { name: "Pair a phone over Wi-Fi" });
		expect(await within(dialog).findByText("Waiting for the phone to scan the code…")).toBeInTheDocument();

		replaced = true;
		expect(await within(dialog).findByText("This code is no longer available.", {}, { timeout: 3000 })).toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole("button", { name: "New code" }));
		await waitFor(() => expect(dialog.querySelector(`[data-qr-value="${second.qr}"]`)).not.toBeNull());
		expect(await within(dialog).findByText("Waiting for the phone to scan the code…")).toBeInTheDocument();
	});

	it("draws a simulator in Xcode's frame for its model, and the drawn frame when the art will not load", async () => {
		const chrome = {
			identifier: "phone11",
			frame: { width: 454, height: 908 },
			body: { x: 9, y: 0, width: 436, height: 908 },
			screen: { x: 26, y: 17, width: 402, height: 874 },
			screenCornerRadii: { topLeft: 62, topRight: 62, bottomRight: 62, bottomLeft: 62 },
			compositeImage: "PhoneComposite",
			buttons: [{ image: "X_Power BTN", onTop: false, frame: { x: 432, y: 262, width: 16, height: 101 } }],
		};
		const fetchMock = vi.fn(async () => Response.json({ devices: [{ device: "UDID-1", name: "iPhone 17 Pro", chrome }] }));
		vi.stubGlobal("fetch", fetchMock);
		mockApi({ lease: iosLease });
		const { container } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await waitFor(() => expect(container.querySelector('[data-device-frame="apple"]')).not.toBeNull());
		expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/grid/api/catalog?platform=ios", expect.anything());
		const art = [...container.querySelectorAll('img[src*="devicekit-chrome"]')].map((img) => img.getAttribute("src"));
		expect(art).toEqual([
			"http://127.0.0.1:3001/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/grid/api/devicekit-chrome?chrome=phone11&image=X_Power%20BTN&platform=ios",
			"http://127.0.0.1:3001/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/grid/api/devicekit-chrome?chrome=phone11&image=PhoneComposite&platform=ios",
		]);
		const screenCanvas = screen.getByRole("img", { name: "iPhone 17 Pro screen", hidden: true });
		expect(screenCanvas.closest('[data-device-frame="apple"]')).not.toBeNull();
		await waitFor(() => expect(playMjpeg).toHaveBeenCalledTimes(1));

		// The art is gone: the drawn frame takes over, and the stream starts again in its screen.
		act(() => container.querySelectorAll('img[src*="devicekit-chrome"]')[1].dispatchEvent(new Event("error")));
		await waitFor(() => expect(container.querySelector('[data-device-frame="iphone"]')).not.toBeNull());
		expect(container.querySelector('[data-device-frame="apple"]')).toBeNull();
		await waitFor(() => expect(playMjpeg).toHaveBeenCalledTimes(2));
		expect((playMjpeg.mock.calls.at(-1) as unknown[])[1]).toBe(screen.getByRole("img", { name: "iPhone 17 Pro screen", hidden: true }));
	});

	it("turns an opened iPhone Duo with its screen and taps, and folds and unfolds it from one button", async () => {
		const duoLease = { ...iosLease, device: { ...iosLease.device, id: "DUO-1", name: "AO Duo", version: "iOS 27.1" } };
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices: [{ device: "DUO-1", chrome: { ...duoCover, displayVariants: { "1": duoCover, "3": duoInner } } }] })));
		mockApi({ lease: duoLease });
		const { container } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await waitFor(() => expect(container.querySelector('[data-device-chrome="phone15"]')).not.toBeNull());
		await waitFor(() => expect(playMjpeg).toHaveBeenCalledTimes(1));
		const canvas = screen.getByRole("img", { name: "AO Duo screen", hidden: true });
		const socket = await liveSocket();
		// No fold button until the hub says the device folds.
		expect(screen.queryByRole("button", { name: /^(Fold|Unfold)$/ })).not.toBeInTheDocument();

		// Folded: the cover screen, upright, and the button opens it.
		act(() => socket.receive(130, { width: 1100, height: 1600, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: 0 }));
		const unfold = await screen.findByRole("button", { name: "Unfold" });
		expect(screen.queryByRole("button", { name: "Fold" })).not.toBeInTheDocument();
		expect(container.querySelector('[data-device-frame="apple"]')).toHaveAttribute("data-device-turn", "0");

		// Open: the inner display, on its side, turned upright like Simulator shows it.
		await userEvent.click(unfold);
		expect(sentJson(socket.sent.at(-1))).toEqual({ tag: 16, body: { requestId: 1, command: { control: "pose", value: "open" } } });
		expect(screen.getByRole("button", { name: "Unfold" })).toBeDisabled();
		act(() => socket.receive(144, { requestId: 1, ok: true }));
		act(() => socket.receive(130, { width: 1126, height: 1600, orientation: "landscape_left", screenId: 3, supportsHingeAngle: true, hingeAngle: 180 }));
		await waitFor(() => expect(container.querySelector('[data-device-chrome="phone14"]')).toHaveAttribute("data-device-turn", "90"), settled);
		// The same button now folds it.
		expect(screen.getByRole("button", { name: "Fold" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: "Unfold" })).not.toBeInTheDocument();
		// The same screen throughout: turning and switching displays never restarts the stream.
		expect(screen.getByRole("img", { name: "AO Duo screen", hidden: true })).toBe(canvas);
		expect(playMjpeg).toHaveBeenCalledTimes(1);

		// A tap on the turned picture lands where it shows: its top-right corner is the frame's top-left.
		const before = socket.sent.length;
		tapScreen(canvas, 200, 0);
		expect(sentJson(socket.sent[before])).toEqual({ tag: 3, body: { type: "begin", x: 0, y: 0 } });
		tapScreen(canvas, 50, 50);
		expect(sentJson(socket.sent[before + 2])).toEqual({ tag: 3, body: { type: "begin", x: 0.5, y: 0.75 } });

		// A fold the simulator refuses is said, like a refused button.
		await userEvent.click(screen.getByRole("button", { name: "Fold" }));
		expect(sentJson(socket.sent.at(-1))).toEqual({ tag: 16, body: { requestId: 2, command: { control: "pose", value: "closed" } } });
		act(() => socket.receive(144, { requestId: 2, ok: false, error: "Simulator could not change the device pose." }));
		expect(await screen.findByRole("alert")).toHaveTextContent("The simulator could not change its pose.");
		expect(screen.getByRole("button", { name: "Fold" })).toBeEnabled();

		// An agent folds it (agent-device fold closed): the frame and the button follow the hub.
		act(() => socket.receive(130, { width: 1100, height: 1600, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: 0 }));
		await waitFor(() => expect(container.querySelector('[data-device-chrome="phone15"]')).toHaveAttribute("data-device-turn", "0"), settled);
		expect(screen.getByRole("button", { name: "Unfold" })).toBeEnabled();
		expect(playMjpeg).toHaveBeenCalledTimes(1);
	});

	it("lets a Duo fold again after its socket closed while a fold was on its way", async () => {
		const duoLease = { ...iosLease, device: { ...iosLease.device, id: "DUO-1", name: "AO Duo", version: "iOS 27.1" } };
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices: [{ device: "DUO-1", chrome: { ...duoCover, displayVariants: { "1": duoCover, "3": duoInner } } }] })));
		mockApi({ lease: duoLease });
		const { container, rerender } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await waitFor(() => expect(container.querySelector('[data-device-chrome="phone15"]')).not.toBeNull());
		const socket = await liveSocket();
		act(() => socket.receive(130, { width: 1100, height: 1600, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: 0 }));
		await userEvent.click(await screen.findByRole("button", { name: "Unfold" }));
		expect(screen.getByRole("button", { name: "Unfold" })).toBeDisabled();

		// Hidden before the hub answers: that socket closes, and its answer never comes.
		rerender(<DevicePanel isActive={false} sessionId="ao-1" />);
		rerender(<DevicePanel isActive sessionId="ao-1" />);
		const next = await liveSocket();
		expect(next).not.toBe(socket);
		// Not sent again: the simulator may have folded already.
		expect(next.sent.some((sent) => sentJson(sent)?.tag === 16)).toBe(false);
		expect(screen.getByRole("button", { name: "Unfold" })).toBeEnabled();
	});

	it("shows the picture of an iPhone an agent opens in place of a Duo caught mid-fold", async () => {
		const duoLease = { ...iosLease, device: { ...iosLease.device, id: "DUO-1", name: "AO Duo", version: "iOS 27.1" } };
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices: [{ device: "DUO-1", chrome: { ...duoCover, displayVariants: { "1": duoCover, "3": duoInner } } }] })));
		mockApi({ lease: duoLease });
		const { container } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await waitFor(() => expect(container.querySelector('[data-device-chrome="phone15"]')).not.toBeNull());
		const socket = await liveSocket();
		act(() => socket.receive(130, { width: 1100, height: 1600, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: 0 }));
		// The hinge opens: the Duo's screen goes dark until the inner display lights.
		act(() => socket.receive(130, { width: 1100, height: 1600, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: 180 }));

		// An agent opens an iPhone in its place before that happens.
		mockApi({ lease: iosLease });
		await waitFor(() => expect(FakeSocket.instances.at(-1)?.url).toContain("device=UDID-1"), { timeout: 2500 });
		const next = await liveSocket();
		act(() => next.receive(130, { width: 1206, height: 2622, orientation: "portrait", screenId: 1 }));
		await waitFor(() => expect(playMjpeg.mock.calls.some((call) => String((call as unknown[])[0]).includes("/UDID-1/"))).toBe(true));
		act(() => ((playMjpeg.mock.calls.at(-1) as unknown[])[2] as () => void)());
		expect(screen.getByRole("img", { name: "iPhone 17 Pro screen", hidden: true })).not.toHaveClass("invisible");
	});

	const duoPanel = async () => {
		const duoLease = { ...iosLease, device: { ...iosLease.device, id: "DUO-1", name: "AO Duo", version: "iOS 27.1" } };
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices: [{ device: "DUO-1", chrome: { ...duoCover, displayVariants: { "1": duoCover, "3": duoInner } } }] })));
		mockApi({ lease: duoLease });
		const { container } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await waitFor(() => expect(container.querySelector('[data-device-chrome="phone15"]')).not.toBeNull());
		const socket = await liveSocket();
		const frameNow = () => {
			const frame = container.querySelector('[data-device-frame="apple"]');
			return `${frame?.getAttribute("data-device-chrome")} ${frame?.getAttribute("data-device-turn")}`;
		};
		const canvas = screen.getByRole("img", { name: "AO Duo screen", hidden: true });
		const firstPicture = async () => {
			await waitFor(() => expect(playMjpeg).toHaveBeenCalled());
			act(() => ((playMjpeg.mock.calls.at(-1) as unknown[])[2] as () => void)());
			expect(canvas).not.toHaveClass("invisible");
		};
		// Past the wait before a screen the hub reports is drawn: nothing changes late.
		const afterSettling = () => act(() => new Promise((resolve) => setTimeout(resolve, 600)));
		return { afterSettling, canvas, firstPicture, frameNow, socket };
	};

	it("opens a Duo as soon as its hinge moves, never drawing the in-between screens, and shows the picture once the inner display is lit", async () => {
		const { afterSettling, canvas, firstPicture, frameNow, socket } = await duoPanel();
		act(() => socket.receive(130, { width: 1398, height: 2034, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: 0 }));
		await screen.findByRole("button", { name: "Unfold" });
		await firstPicture();
		// What the hub sends while the Duo opens (agent-device fold open), a few hundred ms apart.
		act(() => socket.receive(130, { width: 1398, height: 2034, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: 180 }));
		// The hinge leads: the open frame, on its side, at once; the cover's picture goes dark.
		expect(frameNow()).toBe("phone14 90");
		expect(canvas).toHaveClass("invisible");
		expect(screen.getByRole("button", { name: "Fold" })).toBeEnabled();
		// The cover on its side, which the hub only passes through, changes nothing.
		act(() => socket.receive(130, { width: 1398, height: 2034, orientation: "landscape_left", screenId: 1, supportsHingeAngle: true, hingeAngle: 180 }));
		expect(frameNow()).toBe("phone14 90");
		expect(canvas).toHaveClass("invisible");
		// The inner display is lit: its picture shows in the frame already there.
		act(() => socket.receive(130, { width: 2007, height: 2853, orientation: "landscape_left", screenId: 3, supportsHingeAngle: true, hingeAngle: 180 }));
		expect(frameNow()).toBe("phone14 90");
		expect(canvas).not.toHaveClass("invisible");
		await afterSettling();
		expect(frameNow()).toBe("phone14 90");
		expect(canvas).not.toHaveClass("invisible");
	});

	it("folds a Duo as soon as its hinge closes, the cover upright and dark until the hub lights it", async () => {
		const { afterSettling, canvas, firstPicture, frameNow, socket } = await duoPanel();
		act(() => socket.receive(130, { width: 1126, height: 1600, orientation: "landscape_left", screenId: 3, supportsHingeAngle: true, hingeAngle: 180 }));
		await screen.findByRole("button", { name: "Fold" });
		expect(frameNow()).toBe("phone14 90");
		await firstPicture();
		// The hinge closes about a second before the hub switches to the cover display.
		act(() => socket.receive(130, { width: 1126, height: 1600, orientation: "landscape_left", screenId: 3, supportsHingeAngle: true, hingeAngle: 0 }));
		expect(frameNow()).toBe("phone15 0");
		expect(canvas).toHaveClass("invisible");
		expect(screen.getByRole("button", { name: "Unfold" })).toBeEnabled();
		act(() => socket.receive(130, { width: 1100, height: 1600, orientation: "portrait", screenId: 1, supportsHingeAngle: true, hingeAngle: 0 }));
		expect(frameNow()).toBe("phone15 0");
		expect(canvas).not.toHaveClass("invisible");
		await afterSettling();
		expect(frameNow()).toBe("phone15 0");
		expect(canvas).not.toHaveClass("invisible");
	});

	it("leaves an iPhone that does not fold as it was: upright, no fold control, taps where they land", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices: [{ device: "UDID-1", chrome: iphoneChrome }] })));
		mockApi({ lease: iosLease });
		const { container } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await waitFor(() => expect(container.querySelector('[data-device-chrome="phone11"]')).not.toBeNull());
		const socket = await liveSocket();
		act(() => socket.receive(130, { width: 1206, height: 2622, orientation: "portrait", screenId: 1, supportsHingeAngle: false }));
		act(() => socket.receive(131, {}));
		expect(container.querySelector('[data-device-frame="apple"]')).toHaveAttribute("data-device-turn", "0");
		expect(screen.queryByRole("button", { name: /^(Fold|Unfold)$/ })).not.toBeInTheDocument();
		tapScreen(screen.getByRole("img", { name: "iPhone 17 Pro screen", hidden: true }), 50, 25);
		expect(sentJson(socket.sent.at(-2))).toEqual({ tag: 3, body: { type: "begin", x: 0.25, y: 0.25 } });
	});

	it("leaves an Android emulator as it was: the drawn frame, no fold control, plain taps", async () => {
		mockApi({ deviceStatus: status({ platforms: [{ platform: "ios", available: true }, { platform: "android", available: true }] }), lease: androidLease });
		const { container } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await waitFor(() => expect(playH264).toHaveBeenCalled());
		const socket = await liveSocket();
		expect(socket.onmessage).toBeNull();
		expect(container.querySelector('[data-device-frame="android-phone"]')).not.toBeNull();
		expect(fetch).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: /^(Fold|Unfold)$/ })).not.toBeInTheDocument();
		tapScreen(screen.getByRole("img", { name: "Pixel 9 screen", hidden: true }), 50, 25);
		expect(JSON.parse(socket.sent.at(-2) as string)).toEqual({ type: "touch", action: "down", x: 0.25, y: 0.25 });
	});

	it("streams a simulator in the drawn frame while the frame lookup fails, and gives it Xcode's frame once a retry answers", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const chrome = {
				identifier: "phone11",
				frame: { width: 454, height: 908 },
				body: { x: 9, y: 0, width: 436, height: 908 },
				screen: { x: 26, y: 17, width: 402, height: 874 },
				screenCornerRadii: { topLeft: 62, topRight: 62, bottomRight: 62, bottomLeft: 62 },
				compositeImage: "PhoneComposite",
				buttons: [],
			};
			const fetchMock = vi.fn(async () => new Response("", { status: 502 }));
			vi.stubGlobal("fetch", fetchMock);
			mockApi({ lease: iosLease });
			const { container } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			// No waiting on a lookup that failed: the stream starts in the drawn frame.
			await waitFor(() => expect(playMjpeg).toHaveBeenCalledTimes(1));
			expect(container.querySelector('[data-device-frame="iphone"]')).not.toBeNull();

			// Asked again later, not kept as "no art". While that retry is under way, and
			// when it fails too, the drawn frame and its stream carry on undisturbed.
			let failRetry: (response: Response) => void = () => {};
			fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (failRetry = resolve)));
			const stream = playMjpeg.mock.results[0].value as { stop: ReturnType<typeof vi.fn> };
			await act(async () => vi.advanceTimersByTime(10_000));
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(container.querySelector('[data-device-frame="iphone"]')).not.toBeNull();
			await act(async () => failRetry(new Response("", { status: 502 })));
			expect(container.querySelector('[data-device-frame="iphone"]')).not.toBeNull();
			expect(stream.stop).not.toHaveBeenCalled();
			expect(playMjpeg).toHaveBeenCalledTimes(1);

			// The next retry, twice as late, answers: Xcode's frame takes over.
			fetchMock.mockImplementation(async () => Response.json({ devices: [{ device: "UDID-1", name: "iPhone 17 Pro", chrome }] }));
			await act(async () => vi.advanceTimersByTime(20_000));
			await waitFor(() => expect(container.querySelector('[data-device-frame="apple"]')).not.toBeNull());
			expect(fetchMock).toHaveBeenCalledTimes(3);
			await waitFor(() => expect(playMjpeg).toHaveBeenCalledTimes(2));
		} finally {
			vi.useRealTimers();
		}
	});

	it("asks for a sleeping simulator's Xcode frame only once it wakes", async () => {
		const chrome = {
			identifier: "phone11",
			frame: { width: 454, height: 908 },
			body: { x: 9, y: 0, width: 436, height: 908 },
			screen: { x: 26, y: 17, width: 402, height: 874 },
			screenCornerRadii: { topLeft: 62, topRight: 62, bottomRight: 62, bottomLeft: 62 },
			compositeImage: "PhoneComposite",
			buttons: [],
		};
		const fetchMock = vi.fn(async () => Response.json({ devices: [{ device: "UDID-1", name: "iPhone 17 Pro", chrome }] }));
		vi.stubGlobal("fetch", fetchMock);
		let finish: (value: unknown) => void = () => {};
		mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
		postMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		const { container } = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("status", { name: "Starting iPhone 17 Pro…" })).toBeInTheDocument();
		// The daemon turns away a sleeping lease's hub requests: none is made, so none is kept as "no art".
		expect(fetchMock).not.toHaveBeenCalled();

		mockApi({ lease: iosLease });
		await act(async () => finish({ data: {} }));
		await waitFor(() => expect(container.querySelector('[data-device-frame="apple"]')).not.toBeNull());
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("says a leased device shut down outside AO is off and starts it again", async () => {
		mockApi({ lease: { ...iosLease, device: { ...iosLease.device, booted: false } } });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("status", { name: "iPhone 17 Pro is off" })).toBeInTheDocument();
		// The frame stays, with Ruto at rest over a screen that shows nothing.
		const screenCanvas = screen.getByRole("img", { name: "iPhone 17 Pro screen", hidden: true });
		expect(screenCanvas.closest("[data-device-frame]")).not.toHaveClass("hidden");
		expect(screenCanvas).toHaveClass("invisible");
		await userEvent.click(screen.getByRole("button", { name: "Start" }));
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/open", {
			params: { path: { sessionId: "ao-1" } },
			body: { deviceId: "UDID-1", platform: "ios" },
		});
	});

	it("starts a device that went to sleep once its tab is shown", async () => {
		let finish: (value: unknown) => void = () => {};
		mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
		postMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("status", { name: "Starting iPhone 17 Pro…" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Start" })).not.toBeInTheDocument();
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/open", {
			params: { path: { sessionId: "ao-1" } },
			body: { deviceId: "UDID-1", platform: "ios" },
		});
		await act(async () => finish({ data: {} }));
		expect(postMock).toHaveBeenCalledTimes(1);
	});

	it("leaves a sleeping device off while its tab is hidden", async () => {
		mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
		renderPanel(<DevicePanel isActive={false} sessionId="ao-1" />);
		await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
		expect(postMock).not.toHaveBeenCalled();
	});

	it("waits for room on the machine and starts the device on its own once there is", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
			const full = "Devices on this machine already use about 12 GB of the 12 GB AO lets them use: Pixel 9 (session ao-2).";
			postMock.mockResolvedValue({ error: { code: "NO_DEVICE_ROOM", message: full } });
			renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			// Waiting, not failed: no Start, the reason behind the info mark.
			expect(await screen.findByRole("status", { name: "iPhone 17 Pro starts when there's room" })).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Start" })).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: full })).toBeInTheDocument();
			expect(postMock).toHaveBeenCalledTimes(1);
			postMock.mockResolvedValue({ data: {} });
			await act(async () => { await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS); });
			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
		} finally {
			vi.useRealTimers();
		}
	});

	it("forgets a wait for room once the device runs, so a later stop asks for Start", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
			postMock.mockResolvedValue({ error: { code: "NO_DEVICE_ROOM", message: "No room." } });
			renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			expect(await screen.findByRole("status", { name: "iPhone 17 Pro starts when there's room" })).toBeInTheDocument();
			// Another client starts it, then it is shut down outside AO.
			mockApi({ lease: iosLease });
			await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
			await waitFor(() => expect(screen.queryByRole("status", { name: "iPhone 17 Pro starts when there's room" })).not.toBeInTheDocument());
			mockApi({ lease: { ...iosLease, device: { ...iosLease.device, booted: false } } });
			await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
			expect(await screen.findByRole("button", { name: "Start" })).toBeInTheDocument();
			await act(async () => { await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS * 3); });
			const opens = postMock.mock.calls.filter(([path]) => path === "/api/v1/sessions/{sessionId}/device/open");
			expect(opens).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not start a sleeping device that is shown again while it is being released", async () => {
		mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
		postMock.mockResolvedValue({ error: { code: "DEVICE_BOOT_FAILED", message: "The simulator could not boot." } });
		const view = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("button", { name: "Start" })).toBeInTheDocument();
		postMock.mockImplementation(() => new Promise(() => {}));
		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Release device" }));
		view.rerender(<DevicePanel isActive={false} sessionId="ao-1" />);
		view.rerender(<DevicePanel isActive sessionId="ao-1" />);
		await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
		const opens = postMock.mock.calls.filter(([path]) => path === "/api/v1/sessions/{sessionId}/device/open");
		expect(opens).toHaveLength(1);
	});

	it("forgets a refusal for room that arrives after the device is already running", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			let refuse: (value: unknown) => void = () => {};
			mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
			postMock.mockImplementationOnce(() => new Promise((resolve) => (refuse = resolve)));
			renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
			// Another client starts it while this open is still on its way.
			mockApi({ lease: iosLease });
			await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
			await act(async () => refuse({ error: { code: "NO_DEVICE_ROOM", message: "No room." } }));
			// Then it is shut down outside AO: Start, not a start of its own.
			mockApi({ lease: { ...iosLease, device: { ...iosLease.device, booted: false } } });
			await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
			expect(await screen.findByRole("button", { name: "Start" })).toBeInTheDocument();
			await act(async () => { await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS * 3); });
			const opens = postMock.mock.calls.filter(([path]) => path === "/api/v1/sessions/{sessionId}/device/open");
			expect(opens).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not wake a device that was just released while its lease is still cached", async () => {
		mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
		postMock.mockResolvedValue({ error: { code: "DEVICE_BOOT_FAILED", message: "The simulator could not boot." } });
		const view = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("button", { name: "Start" })).toBeInTheDocument();
		// The release succeeds; the lease's refetch has not come back yet.
		postMock.mockResolvedValue({ data: {} });
		getMock.mockImplementation(async (path: string) => (path === "/api/v1/devices" ? { data: status() } : new Promise(() => {})));
		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Release device" }));
		await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/close", { params: { path: { sessionId: "ao-1" } }, body: { platform: "ios" } }));
		view.rerender(<DevicePanel isActive={false} sessionId="ao-1" />);
		view.rerender(<DevicePanel isActive sessionId="ao-1" />);
		await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
		const opens = postMock.mock.calls.filter(([path]) => path === "/api/v1/sessions/{sessionId}/device/open");
		expect(opens).toHaveLength(1);
	});

	it("does not wake a released device when the tab comes back after the release ended while hidden", async () => {
		mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
		postMock.mockResolvedValue({ error: { code: "DEVICE_BOOT_FAILED", message: "The simulator could not boot." } });
		const view = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		expect(await screen.findByRole("button", { name: "Start" })).toBeInTheDocument();
		let finishClose: (value: unknown) => void = () => {};
		postMock.mockImplementation(() => new Promise((resolve) => (finishClose = resolve)));
		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Release device" }));
		// Hidden while the release is out: the lease query is off, so nothing refetches it.
		view.rerender(<DevicePanel isActive={false} sessionId="ao-1" />);
		getMock.mockImplementation(async (path: string) => (path === "/api/v1/devices" ? { data: status() } : new Promise(() => {})));
		await act(async () => finishClose({ data: {} }));
		view.rerender(<DevicePanel isActive sessionId="ao-1" />);
		await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
		const opens = postMock.mock.calls.filter(([path]) => path === "/api/v1/sessions/{sessionId}/device/open");
		expect(opens).toHaveLength(1);
	});

	it("stops waiting for room once the device is being released", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
			postMock.mockResolvedValue({ error: { code: "NO_DEVICE_ROOM", message: "No room." } });
			renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			expect(await screen.findByRole("status", { name: "iPhone 17 Pro starts when there's room" })).toBeInTheDocument();
			// The release hangs: no start may go out meanwhile, or it would lease the device again.
			postMock.mockImplementation(() => new Promise(() => {}));
			await userEvent.click(screen.getByRole("button", { name: "Device options" }));
			await userEvent.click(await screen.findByRole("menuitem", { name: "Release device" }));
			await act(async () => { await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS * 3); });
			const opens = postMock.mock.calls.filter(([path]) => path === "/api/v1/sessions/{sessionId}/device/open");
			expect(opens).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("offers Start for a start that failed for good, and does not retry it on its own", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
			const failure = "The simulator could not boot.";
			postMock.mockResolvedValue({ error: { code: "DEVICE_BOOT_FAILED", message: failure } });
			const view = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			expect(await screen.findByRole("button", { name: "Start" })).toBeInTheDocument();
			expect(screen.getByRole("button", { name: failure })).toBeInTheDocument();
			expect(screen.queryByText(failure)).not.toBeInTheDocument();
			await act(async () => { await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS * 3); });
			expect(postMock).toHaveBeenCalledTimes(1);
			view.rerender(<DevicePanel isActive={false} sessionId="ao-1" />);
			view.rerender(<DevicePanel isActive sessionId="ao-1" />);
			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops watching while the window is hidden, and starts a sleeping device only once it is seen", async () => {
		let visibility: DocumentVisibilityState = "visible";
		const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
		try {
			const stop = vi.fn();
			playMjpeg.mockReturnValueOnce({ stop });
			mockApi({ lease: iosLease });
			renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			await waitFor(() => expect(playMjpeg).toHaveBeenCalled());
			const socket = await liveSocket();
			visibility = "hidden";
			act(() => document.dispatchEvent(new Event("visibilitychange")));
			expect(stop).toHaveBeenCalledTimes(1);
			expect(socket.readyState).toBe(3);
		} finally {
			spy.mockRestore();
		}
	});

	it("leaves a sleeping device off while the window is hidden", async () => {
		const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "hidden");
		try {
			mockApi({ lease: { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } });
			renderPanel(<DevicePanel isActive sessionId="ao-1" />);
			expect(await screen.findByRole("status", { name: "iPhone 17 Pro is asleep" })).toBeInTheDocument();
			await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	it("stops the stream and closes the input socket when the tab is hidden", async () => {
		const stop = vi.fn();
		playMjpeg.mockReturnValueOnce({ stop });
		mockApi({ lease: iosLease });
		const view = renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await waitFor(() => expect(playMjpeg).toHaveBeenCalled());
		const socket = await liveSocket();

		view.rerender(<DevicePanel isActive={false} sessionId="ao-1" />);

		expect(stop).toHaveBeenCalledTimes(1);
		expect(socket.readyState).toBe(3);
		expect(FakeSocket.instances).toHaveLength(1);
	});

	it("reconnects the input socket after it drops", async () => {
		mockApi({ lease: iosLease });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		const first = await liveSocket();
		expect(screen.getByRole("button", { name: "Home" })).toBeEnabled();

		act(() => {
			first.readyState = 3;
			first.onclose?.();
		});

		expect(screen.getByRole("status", { name: "Reconnecting…" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Home" })).toBeDisabled();
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(2), { timeout: 3_000 });
		const second = await liveSocket();
		expect(second.url).toBe(first.url);
		expect(screen.getByRole("button", { name: "Home" })).toBeEnabled();
	});

	it("sends iOS Home on the socket only when the daemon says to, and says any other failure, unanswered ones included", async () => {
		mockApi({ lease: iosLease });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		const socket = await liveSocket();

		postMock.mockResolvedValueOnce({ error: { code: "DEVICE_BUTTON_UNSUPPORTED", message: "Send this button on the device's input socket." } });
		await userEvent.click(screen.getByRole("button", { name: "Home" }));
		await waitFor(() => expect(socket.sent).toHaveLength(1));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();

		postMock.mockResolvedValueOnce({ error: { code: "DEVICE_BUTTON_FAILED", message: "The simulator did not respond." } });
		await userEvent.click(screen.getByRole("button", { name: "Recents" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("The simulator did not respond.");
		expect(socket.sent).toHaveLength(1);

		// No answer at all: the daemon may have pressed it already, so it is said,
		// not pressed again on the socket.
		postMock.mockRejectedValueOnce(new Error("Failed to fetch"));
		await userEvent.click(screen.getByRole("button", { name: "Home" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Failed to fetch"));
		expect(socket.sent).toHaveLength(1);
	});

	it("goes back to the device list once the device is released", async () => {
		let lease: unknown = iosLease;
		getMock.mockImplementation(async (path: string) => (path === "/api/v1/devices" ? { data: status({ leases: [] }) } : { data: { lease } }));
		postMock.mockImplementation(async () => {
			lease = null;
			return { data: {} };
		});
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await liveSocket();

		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Shut down device" }));

		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/device/close", { params: { path: { sessionId: "ao-1" } }, body: { platform: "ios", shutdown: true } });
		expect(await screen.findAllByRole("button", { name: "Open" })).toHaveLength(2);
	});

	it("says why a release failed and keeps the device", async () => {
		mockApi({ lease: iosLease });
		postMock.mockResolvedValue({ error: { code: "DEVICE_CLOSE_FAILED", message: "The device could not be shut down." } });
		renderPanel(<DevicePanel isActive sessionId="ao-1" />);
		await liveSocket();

		await userEvent.click(screen.getByRole("button", { name: "Device options" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Release device" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("The device could not be shut down.");
		expect(screen.getByRole("img", { name: "iPhone 17 Pro screen", hidden: true })).toBeInTheDocument();
	});

	it("loads nothing while the tab is hidden", () => {
		mockApi({ lease: iosLease });
		renderPanel(<DevicePanel isActive={false} sessionId="ao-1" />);
		expect(getMock).not.toHaveBeenCalled();
		expect(FakeSocket.instances).toHaveLength(0);
	});
});

describe("isDeviceOn", () => {
	it("is on only while booted and not asleep", () => {
		expect(isDeviceOn(iosLease as never)).toBe(true);
		expect(isDeviceOn({ ...iosLease, device: { ...iosLease.device, booted: false } } as never)).toBe(false);
		expect(isDeviceOn({ ...iosLease, suspended: true } as never)).toBe(false);
	});
});

describe("withOpenedLease", () => {
	it("puts a woken device in place of its sleeping lease, keeping the newest last", () => {
		const asleep = { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } };
		const woken = { ...iosLease, device: { ...iosLease.device, booted: true } };
		const next = withOpenedLease({ lease: androidLease, leases: [asleep, androidLease] } as never, woken as never);
		expect(next.leases).toEqual([woken, androidLease]);
		expect(next.lease).toEqual(androidLease);
	});

	it("adds a device of another platform as the newest", () => {
		const next = withOpenedLease({ lease: iosLease, leases: [iosLease] } as never, androidLease as never);
		expect(next.leases).toEqual([iosLease, androidLease]);
		expect(next.lease).toEqual(androidLease);
	});

	it("makes a device opened in place of an older one the newest", () => {
		const replaced = { ...iosLease, device: { ...iosLease.device, id: "UDID-2", name: "iPhone Air" }, openedAt: "2026-10-26T00:10:00Z" };
		const next = withOpenedLease({ lease: androidLease, leases: [iosLease, androidLease] } as never, replaced as never);
		expect(next.leases).toEqual([androidLease, replaced]);
		expect(next.lease).toEqual(replaced);
	});

	it("keeps a newer device of the platform over a late, older open", () => {
		const newer = { ...iosLease, device: { ...iosLease.device, id: "UDID-2", name: "iPhone Air" }, openedAt: "2026-10-26T00:10:00Z" };
		const held = { lease: newer, leases: [androidLease, newer] };
		expect(withOpenedLease(held as never, iosLease as never)).toEqual(held);
	});

	it("starts from nothing when nothing was read yet", () => {
		expect(withOpenedLease(undefined, iosLease as never)).toEqual({ lease: iosLease, leases: [iosLease] });
	});
});

import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderView, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awakeQueryKey, type AwakeState } from "../hooks/useAwake";
import { useStayAwake } from "../hooks/useStayAwake";
import { mobileStatusQueryKey } from "../lib/mobile-status-key";
import { AwakeControl, AwakeMenuItem, awakeNeedsAttention, useFooterStayAwake } from "./AwakeControl";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { ConnectMobileContent } from "./settings/ConnectMobileContent";
import { TooltipProvider } from "./ui/tooltip";

function render(ui: React.ReactNode) {
	return renderView(<TooltipProvider delayDuration={0}>{ui}</TooltipProvider>);
}

const test = vi.hoisted(() => ({ mac: true, get: vi.fn(), post: vi.fn() }));
vi.mock("../lib/platform", () => ({ isMacPlatform: () => test.mac }));
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));
vi.mock("../lib/api-client", () => ({
	apiClient: { GET: test.get, POST: test.post },
	apiErrorMessage: (e: unknown) => String(e),
}));
let client: QueryClient;
let state: AwakeState;
let mobile: { keepAwake: { supported: boolean; enabled: boolean; active: boolean; lidClosed: boolean; hasBattery: boolean } };
let mobileEnabled: boolean;
let release: (() => void) | undefined;
let blockStart: boolean;
function snapshot() { return structuredClone(state); }
function awakeSession(overrides: Partial<AwakeState["sessions"][number]>) {
	return { id: "awake", scope: "ao" as const, sessionId: "", mode: "indefinite" as const,
		boundId: "", boundIdentity: "", createdAt: "2026-10-19T00:00:00Z", endReason: "", label: "For AO", lidClosed: false, ...overrides };
}
beforeEach(() => {
	test.mac = true;
	release = undefined;
	blockStart = false;
	client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	state = { settings: { lidClosed: true }, sessions: [], rules: [], activeRules: [], active: false, paused: false, capabilities: [{ id: "idle", available: true }] } as unknown as AwakeState;
	mobile = { keepAwake: { supported: true, enabled: false, active: false, lidClosed: false, hasBattery: true } };
	mobileEnabled = false;
	test.get.mockReset().mockImplementation(async (path) => ({ data: path === "/api/v1/awake" ? snapshot() : structuredClone(mobile) }));
	test.post.mockReset().mockImplementation(async (path, options) => {
		if (path === "/api/v1/mobile/keep-awake") {
			Object.assign(mobile.keepAwake, options.body);
			mobile.keepAwake.active = options.body.enabled;
			return { data: structuredClone(mobile) };
		}
		if (path === "/api/v1/mobile/disable") mobileEnabled = false;
		if (path === "/api/v1/awake/sessions") {
			if (blockStart) await new Promise<void>((resolve) => { release = resolve; });
			state.sessions.push(awakeSession({ id: "new", ...options.body }));
			state.active = true;
		} else if (path === "/api/v1/awake/stop") {
			state.sessions = state.sessions.map((s) => ({ ...s, endedAt: "now" }));
			state.paused = true;
			state.active = false;
			state.lidActive = false;
			state.activeRules = [];
		} else if (path === "/api/v1/awake/resume") state.paused = false;
		return { data: snapshot() };
	});
});
function MobileControl() {
	const stay = useStayAwake();
	return <>
		<button disabled={stay.busy || !stay.supported} onClick={() => stay.set(!stay.on, true)} aria-pressed={stay.on}>Mobile wake</button>
		<button disabled={stay.busy || !stay.supported} onClick={() => stay.setLid(!stay.lidOn)} aria-pressed={stay.lidOn}>Lid wake</button>
	</>;
}
async function show() {
	render(<QueryClientProvider client={client}><AwakeControl /><MobileControl /></QueryClientProvider>);
	await waitFor(() => expect(coffee()).toBeEnabled());
}
function coffee() { return screen.getByRole("button", { name: "Stay Awake" }); }

async function showCombinedMobile(bridgeEnabled = false) {
	mobileEnabled = bridgeEnabled;
	const mobileSnapshot = () => ({
		enabled: mobileEnabled, browserRemoteAccess: false, loopbackOnly: false, noPublicTunnel: false,
		host: "", hostId: "h_fixture", tailscaleHost: "", port: 0, password: "", warning: "", endpoints: [],
		tunnel: { supported: true, running: false, ready: false, hostname: "", location: "", lastError: "" },
		securePairing: { enabled: false, available: false, active: false, host: "", port: 0, reason: "" },
		keepAwake: { ...mobile.keepAwake, hasBattery: true, lidSupported: true, lidActive: mobile.keepAwake.active && mobile.keepAwake.lidClosed },
	});
	test.get.mockImplementation(async (path) => ({ data: path === "/api/v1/awake" ? snapshot() : mobileSnapshot() }));
	const post = test.post.getMockImplementation()!;
	test.post.mockImplementation(async (path, options) => {
		const response = await post(path, options);
		return path.startsWith("/api/v1/mobile/") && response.data ? { ...response, data: mobileSnapshot() } : response;
	});
	render(<QueryClientProvider client={client}><AwakeControl /><ConnectMobileContent active /></QueryClientProvider>);
	await waitFor(() => expect(screen.getByRole("switch", { name: "Keep this Mac awake" })).toBeEnabled());
}

// Settings, where the toggle was clicked, says the failure on screen; the
// sidebar's coffee button shares it through its screen-reader alert.
function expectFailureInSettingsAndSidebar(message: string) {
	const shown = screen.getAllByText(message);
	const sidebar = (el: HTMLElement) => el.matches('span.sr-only[role="alert"]');
	expect(shown.filter((el) => !sidebar(el)).length).toBeGreaterThan(0);
	expect(shown.filter(sidebar)).toHaveLength(1);
}

describe("combined mobile wake with the shared hook", () => {
	it("turns the Settings switch on when the sidebar starts wake on a lid-capable Mac", async () => {
		await showCombinedMobile();
		const toggle = screen.getByRole("switch", { name: "Keep this Mac awake" });
		expect(toggle).not.toBeChecked();
		fireEvent.click(coffee());
		await waitFor(() => {
			expect(toggle).toBeChecked();
			expect(toggle).toBeEnabled();
		});
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		expect(test.post).toHaveBeenCalledWith("/api/v1/mobile/keep-awake", { body: { enabled: true, lidClosed: true } });
		expect(mobile.keepAwake).toMatchObject({ enabled: true, active: true, lidClosed: true });
		fireEvent.click(coffee());
		await waitFor(() => expect(toggle).not.toBeChecked());
		expect(mobile.keepAwake).toMatchObject({ enabled: false, lidClosed: false });
	});

	it("keeps the transient lid starting status hidden and re-reads it until the helper confirms", async () => {
		const keepAwake = mobile.keepAwake as typeof mobile.keepAwake & { lidReason?: string };
		await showCombinedMobile();
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => {
			if (path === "/api/v1/mobile/keep-awake") keepAwake.lidReason = "starting";
			return post(path, options);
		});
		const get = test.get.getMockImplementation()!;
		let statusReads = 0;
		test.get.mockImplementation(async (path, options) => {
			if (path === "/api/v1/mobile/status" && keepAwake.lidReason === "starting") statusReads++;
			if (statusReads > 0) keepAwake.lidReason = undefined;
			return get(path, options);
		});
		const toggle = screen.getByRole("switch", { name: "Keep this Mac awake" });
		await userEvent.click(toggle);
		expect(screen.queryByText(/Starting closed-lid keep awake/)).not.toBeInTheDocument();
		await waitFor(() => expect(statusReads).toBeGreaterThan(0), { timeout: 3_000 });
		await waitFor(() => expect(screen.getByText("Closed-lid keep awake is armed.")).toBeInTheDocument());
		expect(toggle).toBeChecked();
		expect(screen.queryByText(/Starting closed-lid keep awake/)).not.toBeInTheDocument();
	});

	it("falls back to idle wake from the sidebar when closed-lid setup fails", async () => {
		await showCombinedMobile();
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => {
			if (path === "/api/v1/mobile/keep-awake" && options.body.lidClosed) return { error: "helper setup failed" };
			return post(path, options);
		});
		const toggle = screen.getByRole("switch", { name: "Keep this Mac awake" });
		fireEvent.click(coffee());
		await waitFor(() => {
			expect(coffee()).toHaveAttribute("aria-pressed", "true");
			expect(toggle).toBeEnabled();
		});
		expect(state.sessions.some((s) => !s.endedAt)).toBe(true);
		expect(toggle).not.toBeChecked();
		expect(screen.queryByText(/helper setup failed/)).not.toBeInTheDocument();
	});

	it("shows a closed-lid lease that never armed once no request is in flight", async () => {
		Object.assign(mobile.keepAwake, { enabled: true, lidClosed: true, active: false, lidReason: "starting" });
		await showCombinedMobile();
		expect(screen.getByRole("switch", { name: "Keep this Mac awake" })).toBeChecked();
		expect(screen.getByText("Starting closed-lid keep awake…")).toBeInTheDocument();
	});

	it.each([false, true])("keeps both wake modes independent of mobile access (initially enabled=%s)", async (bridgeEnabled) => {
		await showCombinedMobile(bridgeEnabled);
		const toggle = screen.getByRole("switch", { name: "Keep this Mac awake" });
		await userEvent.click(toggle);
		await waitFor(() => {
			expect(toggle).toBeChecked();
			expect(toggle).toBeEnabled();
		});
		expect(mobile.keepAwake).toMatchObject({ enabled: true, active: true, lidClosed: true });
		expect(mobileEnabled).toBe(bridgeEnabled);
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		if (bridgeEnabled) {
			await userEvent.click(screen.getByRole("switch", { name: "Connect mobile" }));
			await waitFor(() => expect(mobileEnabled).toBe(false));
			await waitFor(() => expect(toggle).toBeEnabled());
			expect(toggle).toBeChecked();
			expect(mobile.keepAwake.active).toBe(true);
			expect(test.post).not.toHaveBeenCalledWith("/api/v1/awake/stop");
		}
		await userEvent.click(toggle);
		await waitFor(() => expect(toggle).not.toBeChecked());
		expect(mobile.keepAwake).toMatchObject({ enabled: false, active: false, lidClosed: false });
		expect(mobileEnabled).toBe(false);
		expect(test.post.mock.calls.some(([path]) => path === "/api/v1/mobile/enable" || path === "/api/v1/mobile/start-remote-access")).toBe(false);
	});

	it.each(["empty", "existing", "paused"])("preserves %s desktop ownership when lid registration fails", async (ownership) => {
		if (ownership === "existing") {
			state.sessions = [awakeSession({ id: "existing" })];
			state.active = true;
		}
		if (ownership === "paused") state.paused = true;
		const before = snapshot();
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => path === "/api/v1/mobile/keep-awake"
			? { error: "lid registration failed" } : post(path, options));
		await showCombinedMobile();
		await userEvent.click(screen.getByRole("switch", { name: "Keep this Mac awake" }));
		await waitFor(() => expectFailureInSettingsAndSidebar("lid registration failed"));
		expect(state.sessions).toEqual(before.sessions);
		expect(state.active).toBe(before.active);
		expect(state.paused).toBe(before.paused);
		expect(mobile.keepAwake.enabled).toBe(false);
		expect(screen.getByRole("switch", { name: "Keep this Mac awake" })).not.toBeChecked();
		expect(coffee()).toHaveAttribute("aria-pressed", String(ownership === "existing"));
	});

	it("waits for lid registration before acquiring idle wake while keeping coffee clickable", async () => {
		const post = test.post.getMockImplementation()!;
		let finishMobile: (() => Promise<void>) | undefined;
		test.post.mockImplementation(async (path, options) => path === "/api/v1/mobile/keep-awake"
			? new Promise((resolve) => { finishMobile = async () => resolve(await post(path, options)); })
			: post(path, options));
		await showCombinedMobile();
		const toggle = screen.getByRole("switch", { name: "Keep this Mac awake" });
		await userEvent.click(toggle);
		await waitFor(() => expect(finishMobile).toBeDefined());
		expect(toggle).toBeChecked();
		expect(toggle).toBeDisabled();
		expect(coffee()).toBeEnabled();
		expect(state.sessions).toEqual([]);
		expect(state.active).toBe(false);
		await act(async () => finishMobile!());
		await waitFor(() => expect(toggle).toBeEnabled());
		expect(toggle).toBeChecked();
		expect(mobile.keepAwake.lidClosed).toBe(true);
		expect(state.sessions).toEqual([expect.objectContaining({ lidClosed: false })]);
		expect(state.active).toBe(true);
	});

	it("keeps a registered mobile request clearable when desktop start fails", async () => {
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => path === "/api/v1/awake/sessions"
			? { error: "desktop start failed" } : post(path, options));
		await showCombinedMobile();
		const toggle = screen.getByRole("switch", { name: "Keep this Mac awake" });
		await userEvent.click(toggle);
		await waitFor(() => expectFailureInSettingsAndSidebar("desktop start failed"));
		expect(toggle).toBeChecked();
		expect(toggle).toBeEnabled();
		expect(mobile.keepAwake.lidClosed).toBe(true);
		await userEvent.click(toggle);
		await waitFor(() => expect(toggle).not.toBeChecked());
		expect(mobile.keepAwake.enabled).toBe(false);
		expect(mobile.keepAwake.lidClosed).toBe(false);
		expect(state.sessions).toEqual([]);
	});
});

describe("shared Stay Awake controls", () => {
	it("renders no coffee button off macOS", () => {
		test.mac = false;
		render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		expect(screen.queryByTestId("awake-button")).toBeNull();
	});
	it.each([false, true])("does not poll mobile status in steady state (error=%s)", async (failing) => {
		vi.useFakeTimers();
		focusManager.setFocused(true);
		test.get.mockImplementation(async (path) => path === "/api/v1/awake"
			? { data: snapshot() }
			: failing ? { error: "mobile unavailable" } : { data: structuredClone(mobile) });
		const view = render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		try {
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
			const mobileReads = () => test.get.mock.calls.filter(([path]) => path === "/api/v1/mobile/status").length;
			expect(mobileReads()).toBe(1);
			await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
			expect(mobileReads()).toBe(1);
		} finally {
			view.unmount();
			client.clear();
			vi.useRealTimers();
			focusManager.setFocused(undefined);
		}
	});
	it("refreshes mobile status on focus only after its freshness window expires", async () => {
		vi.useFakeTimers();
		focusManager.setFocused(false);
		client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
		const view = render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		try {
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
			const mobileReads = () => test.get.mock.calls.filter(([path]) => path === "/api/v1/mobile/status").length;
			expect(mobileReads()).toBe(1);
			await act(async () => { focusManager.setFocused(true); await vi.advanceTimersByTimeAsync(0); });
			expect(mobileReads()).toBe(1);
			focusManager.setFocused(false);
			await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
			expect(mobileReads()).toBe(1);
			await act(async () => { focusManager.setFocused(true); await vi.advanceTimersByTimeAsync(0); });
			expect(mobileReads()).toBe(2);
		} finally {
			view.unmount();
			client.clear();
			vi.useRealTimers();
			focusManager.setFocused(undefined);
		}
	});

	it("allows desktop wake while the mobile startup request is still pending", async () => {
		let finishMobile: (() => void) | undefined;
		test.get.mockImplementation(async (path) => path === "/api/v1/awake" ? { data: snapshot() }
			: await new Promise((resolve) => { finishMobile = () => resolve({ data: structuredClone(mobile) }); }));
		render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		await waitFor(() => expect(coffee()).toBeEnabled());
		expect(client.getQueryData(mobileStatusQueryKey)).toBeUndefined();
		fireEvent.click(coffee());
		await waitFor(() => expect(state.active).toBe(true));
		await act(async () => finishMobile!());
	});
	it("allows desktop wake when mobile status fails", async () => {
		test.get.mockImplementation(async (path) => path === "/api/v1/awake" ? { data: snapshot() } : { error: "mobile unavailable" });
		render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		await waitFor(() => expect(client.getQueryState(mobileStatusQueryKey)?.status).toBe("error"));
		expect(coffee()).toBeEnabled();
		fireEvent.click(coffee());
		await waitFor(() => expect(state.active).toBe(true));
	});

	it.each([-1, 0])("forwards tabIndex %i to the coffee button and respects keyboard navigation", async (tabIndex) => {
		const user = userEvent.setup();
		render(<QueryClientProvider client={client}>
			<button>Before coffee</button><AwakeControl tabIndex={tabIndex} /><button>After coffee</button>
		</QueryClientProvider>);
		await waitFor(() => expect(coffee()).toBeEnabled());
		expect(coffee()).toHaveAttribute("tabindex", String(tabIndex));
		await user.click(screen.getByRole("button", { name: "Before coffee" }));
		await user.tab();
		expect(tabIndex === -1 ? screen.getByRole("button", { name: "After coffee" }) : coffee()).toHaveFocus();
		expect(test.post).not.toHaveBeenCalled();
	});

	it("starts idle-only wake even when the saved desktop lid default is true", async () => {
		await show();
		expect(coffee()).toHaveAccessibleDescription("Stay Awake is off. Click to turn on.");
		fireEvent.click(coffee());
		await waitFor(() => expect(test.post).toHaveBeenCalledWith("/api/v1/awake/sessions", { body: expect.objectContaining({ scope: "ao", mode: "indefinite", lidClosed: false }) }));
		await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", "true"));
		expect(screen.getByRole("button", { name: "Lid wake" })).toHaveAttribute("aria-pressed", "false");
	});
	it("stops session-scoped, timed, and automatic wake owners", async () => {
		state.sessions = [awakeSession({ id: "scoped", scope: "session", sessionId: "work" }), awakeSession({ id: "timer", mode: "duration" })];
		state.rules = [{ id: "automatic", enabled: true }] as AwakeState["rules"];
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(test.post).toHaveBeenCalledWith("/api/v1/awake/stop"));
		await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", "false"));
		expect(state.paused).toBe(true);
		expect(state.sessions.every((s) => s.endedAt)).toBe(true);
	});
	it("shows armed automatic rules even without a manual session", async () => {
		state.rules = [{ id: "automatic", enabled: true }] as AwakeState["rules"];
		await show();
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		fireEvent.click(coffee());
		await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", "false"));
	});
	it.each(["mobile", "session", "rule"])("does not report a persisted %s wake request as starting", async (source) => {
		if (source === "mobile") mobile.keepAwake.enabled = true;
		if (source === "session") state.sessions = [awakeSession({})];
		if (source === "rule") state.rules = [{ id: "automatic", enabled: true }] as AwakeState["rules"];
		await show();
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		expect(coffee()).not.toHaveAttribute("aria-busy");
	});

	it.each([
		{ reason: "low_battery", stopBatteryPercent: 10, explanation: /Paused: battery below 10%/ },
		{ reason: "low_battery", stopBatteryPercent: 45, explanation: /Paused: battery below 45%/ },
		{ reason: "critical_heat", stopBatteryPercent: 10, explanation: /Mac cools/ },
		{ reason: "battery_unknown", stopBatteryPercent: 10, explanation: /Battery status unavailable/ },
	])("explains a confirmed $reason safety stop (battery limit $stopBatteryPercent%) and keeps it clearable", async ({ reason, stopBatteryPercent, explanation }) => {
		state.sessions = [awakeSession({})];
		state.settings.stopBatteryPercent = stopBatteryPercent;
		state.active = true;
		await show();
		expect(coffee().querySelector("[data-nav-row-highlight]")).toHaveClass("bg-interactive-active");
		state.active = false;
		state.paused = true;
		state.reason = reason;
		await act(async () => { await client.invalidateQueries({ queryKey: awakeQueryKey }); });
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		await waitFor(() => expect(screen.getByTestId("awake-inactive-indicator")).toHaveClass("size-icon-glyph"));
		expect(coffee().querySelector("[data-nav-row-highlight]")).not.toHaveClass("bg-interactive-active");
		expect(coffee()).toHaveAccessibleDescription(explanation);
		await userEvent.hover(coffee());
		await screen.findByRole("tooltip");
		expect(screen.getByRole("tooltip")).toHaveTextContent(explanation);
		if (reason === "low_battery") expect(screen.getByRole("tooltip")).toHaveTextContent(`${stopBatteryPercent}%`);
		fireEvent.click(coffee());
		await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", "false"));
		expect(test.post).toHaveBeenCalledWith("/api/v1/awake/stop");
	});
	it("clears the red battery marker automatically after recovery while keeping the sidebar-sized coffee icon", async () => {
		state.sessions = [awakeSession({})];
		state.paused = true;
		state.reason = "low_battery";
		await show();
		expect(screen.getByTestId("awake-inactive-indicator")).toHaveClass("icon-triangle-alert", "size-icon-glyph", "text-error", "-right-1", "-top-1");
		expect(coffee().querySelector(".icon-coffee")).toHaveClass("size-icon-sm");
		expect(coffee()).toHaveAccessibleDescription("Paused: battery below 10%.\nResumes after charging.");
		state.paused = false;
		state.reason = "";
		state.active = true;
		await act(async () => { await client.invalidateQueries({ queryKey: awakeQueryKey }); });
		await waitFor(() => expect(screen.queryByTestId("awake-inactive-indicator")).toBeNull());
		expect(coffee().querySelector(".icon-coffee")).toHaveClass("size-icon-sm");
		expect(coffee().querySelector("[data-nav-row-highlight]")).toHaveClass("bg-interactive-active");
		expect(test.post).not.toHaveBeenCalled();
	});
	it.each(["helper_missing", "unsupported", "isolated_data_dir", "observation_unavailable", "persistence_failed"])("keeps an unmatched armed rule's inactive description generic despite %s", async (reason) => {
		state.rules = [{ id: "automatic", enabled: true }] as AwakeState["rules"];
		state.reason = reason;
		await show();
		const description = "Stay Awake is paused. Click to turn off.";
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		expect(coffee()).toHaveAccessibleDescription(description);
		await userEvent.hover(coffee());
		expect(await screen.findByRole("tooltip")).toHaveTextContent(description);
	});
	it.each([
		{ paused: false, reason: "low_battery" },
		{ paused: false, reason: "critical_heat" },
		{ paused: false, reason: "battery_unknown" },
		{ paused: true, reason: "observation_unavailable" },
		{ paused: true, reason: "persistence_failed" },
		{ paused: true, reason: "unknown_future_reason" },
	])("does not describe an unconfirmed safety stop ($reason, paused=$paused)", async ({ paused, reason }) => {
		state.sessions = [awakeSession({})];
		state.paused = paused;
		state.reason = reason;
		await show();
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		expect(coffee()).toHaveAccessibleDescription("Stay Awake is paused. Click to turn off.");
	});
	it.each(["mobile", "rule"])("marks configured but inactive %s wake without an active fill", async (source) => {
		if (source === "mobile") mobile.keepAwake.enabled = true;
		else state.rules = [{ id: "automatic", enabled: true }] as AwakeState["rules"];
		await show();
		expect(coffee()).toHaveAccessibleDescription(/Stay Awake is paused/);
		expect(screen.getByTestId("awake-inactive-indicator")).toBeInTheDocument();
		expect(coffee().querySelector("[data-nav-row-highlight]")).not.toHaveClass("bg-interactive-active");
	});
	it.each(["desktop", "mobile"])("fills the coffee button only when %s actually holds wake", async (source) => {
		if (source === "desktop") state.active = true;
		else Object.assign(mobile.keepAwake, { enabled: true, active: true });
		await show();
		expect(coffee()).toHaveAccessibleDescription(/Stay Awake is on/);
		expect(screen.queryByTestId("awake-inactive-indicator")).toBeNull();
		expect(coffee().querySelector("[data-nav-row-highlight]")).toHaveClass("bg-interactive-active");
	});

	it("fetches restored mobile wake with an empty cache and clears its cached response", async () => {
		mobile.keepAwake.enabled = true;
		await show();
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		fireEvent.click(coffee());
		await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", "false"));
		expect(client.getQueryData(mobileStatusQueryKey)).toMatchObject({ keepAwake: { enabled: false } });
	});
	it.each([2, 3, 6, 7])("coalesces %s rapid clicks while keeping the button enabled and the latest intent visible", async (clicks) => {
		blockStart = true;
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(release).toBeDefined());
		for (let i = 1; i < clicks; i++) {
			fireEvent.click(coffee());
			expect(coffee()).toBeEnabled();
			await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", String((i + 1) % 2 === 1)));
		}
		const wanted = clicks % 2 === 1;
		if (wanted) expect(coffee().querySelector("[data-nav-row-highlight]")).toHaveClass("bg-interactive-active");
		else expect(coffee().querySelector("[data-nav-row-highlight]")).not.toHaveClass("bg-interactive-active");
		await act(async () => release!());
		await waitFor(() => expect(client.isMutating()).toBe(0));
		await waitFor(() => expect(coffee()).toBeEnabled());
		expect(coffee()).toHaveAttribute("aria-pressed", String(wanted));
		expect(state.active).toBe(wanted);
		expect(state.sessions.filter((s) => !s.endedAt)).toHaveLength(wanted ? 1 : 0);
		expect(test.post.mock.calls.filter(([path]) => path === "/api/v1/awake/sessions")).toHaveLength(1);
		expect(test.post.mock.calls.filter(([path]) => path === "/api/v1/awake/stop")).toHaveLength(wanted ? 0 : 1);
	});
	it.each([2, 3, 8, 9])("counts all %s clicks even before the pending-intent subscription re-renders", async (clicks) => {
		blockStart = true;
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(release).toBeDefined());
		act(() => { for (let i = 1; i < clicks; i++) fireEvent.click(coffee()); });
		await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", String(clicks % 2 === 1)));
		await act(async () => release!());
		await waitFor(() => expect(client.isMutating()).toBe(0));
		expect(state.active).toBe(clicks % 2 === 1);
		expect(state.sessions.filter((s) => !s.endedAt)).toHaveLength(clicks % 2 === 1 ? 1 : 0);
	});
	it("serializes a new start after a delayed stop and reads the latest sessions", async () => {
		state.active = true;
		state.sessions = [awakeSession({ id: "old" })];
		let finishStop: (() => void) | undefined;
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => {
			if (path === "/api/v1/awake/stop") await new Promise<void>((resolve) => { finishStop = resolve; });
			return post(path, options);
		});
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(finishStop).toBeDefined());
		fireEvent.click(coffee());
		await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", "true"));
		expect(state.sessions).toHaveLength(1);
		await act(async () => finishStop!());
		await waitFor(() => expect(client.isMutating()).toBe(0));
		await waitFor(() => expect(coffee()).toBeEnabled());
		expect(state.active).toBe(true);
		expect(state.sessions.filter((s) => !s.endedAt)).toHaveLength(1);
		expect(state.sessions[0].endedAt).toBeDefined();
	});

	it("rolls back the immediate highlight when a delayed start fails", async () => {
		let fail: ((value: { error: string }) => void) | undefined;
		test.post.mockImplementation(() => new Promise((resolve) => { fail = resolve; }));
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(fail).toBeDefined());
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
		expect(coffee().querySelector("[data-nav-row-highlight]")).toHaveClass("bg-interactive-active");
		await act(async () => fail!({ error: "native request failed" }));
		await waitFor(() => expect(client.isMutating()).toBe(0));
		await waitFor(() => expect(coffee()).toBeEnabled());
		expect(coffee()).toHaveAttribute("aria-pressed", "false");
		expect(coffee().querySelector("[data-nav-row-highlight]")).not.toHaveClass("bg-interactive-active");
		expect(coffee()).toHaveAccessibleDescription(/Couldn’t update Stay Awake\.\s+Stay Awake is off\. Click to turn on\./);
	});

	it.each(["active", "safety stop", "timeout", "status error", "hung status"])("shows optimistic feedback until native acknowledgement settles (%s)", async (outcome) => {
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => {
			const result = await post(path, options);
			if (path === "/api/v1/awake/sessions") {
				state.active = false;
				state.reason = "starting";
				return { data: snapshot() };
			}
			return result;
		});
		await show();
		vi.useFakeTimers();
		try {
			fireEvent.click(coffee());
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
			// The POST has finished, but native ownership has not been acknowledged.
			expect(state.sessions).toHaveLength(1);
			for (let i = 0; i < 4; i++) {
				expect(coffee()).not.toHaveAttribute("aria-busy");
				expect(coffee()).toHaveAttribute("aria-pressed", "true");
				expect(coffee().querySelector("[data-nav-row-highlight]")).toHaveClass("bg-interactive-active");
				expect(coffee()).toHaveAccessibleDescription(/Stay Awake is on/);
				expect(coffee()).toBeEnabled();
				expect(screen.getByRole("button", { name: "Mobile wake" })).toBeDisabled();
				expect(screen.queryByTestId("awake-inactive-indicator")).toBeNull();
				await act(async () => { await vi.advanceTimersByTimeAsync(500); });
			}
			if (outcome === "active") state.active = true;
			if (outcome === "safety stop") {
				state.paused = true;
				state.reason = "low_battery";
			}
			if (outcome === "status error") test.get.mockRejectedValue(new Error("status unavailable"));
			if (outcome === "hung status") test.get.mockImplementation(() => new Promise(() => {}));
			await act(async () => { await vi.advanceTimersByTimeAsync(outcome === "timeout" || outcome === "hung status" ? 3_100 : 600); });
			expect(coffee()).not.toHaveAttribute("aria-busy");
			expect(coffee()).toBeEnabled();
			if (outcome === "active") {
				expect(screen.queryByTestId("awake-inactive-indicator")).toBeNull();
				expect(coffee()).toHaveAccessibleDescription(/Stay Awake is on/);
				expect(coffee().querySelector("[data-nav-row-highlight]")).toHaveClass("bg-interactive-active");
			} else {
				expect(screen.getByTestId("awake-inactive-indicator")).toBeInTheDocument();
				if (outcome === "safety stop") expect(coffee()).toHaveAccessibleDescription(/battery/i);
			}
		} finally {
			client.clear();
			vi.useRealTimers();
		}
	});

	it("keeps confirming a start after the control that started it unmounts", async () => {
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => {
			const result = await post(path, options);
			if (path !== "/api/v1/awake/sessions") return result;
			state.active = false;
			state.reason = "starting";
			return { data: snapshot() };
		});
		const view = render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		await waitFor(() => expect(coffee()).toBeEnabled());
		const reads = () => test.get.mock.calls.filter(([path]) => path === "/api/v1/awake").length;
		vi.useFakeTimers();
		try {
			fireEvent.click(coffee());
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
			expect(state.sessions).toHaveLength(1);
			// Picking the footer menu row closes the menu, so no mounted query
			// observer is left to lend the confirmation read its queryFn.
			view.unmount();
			const before = reads();
			state.active = true;
			await act(async () => { await vi.advanceTimersByTimeAsync(600); });
			expect(reads()).toBeGreaterThan(before);
			expect(client.getQueryState(awakeQueryKey)?.error ?? null).toBeNull();
		} finally {
			client.clear();
			vi.useRealTimers();
		}
	});

	it("releases legacy desktop lid ownership when the lid option is turned off", async () => {
		state.sessions = [awakeSession({ id: "legacy", lidClosed: true })];
		mobile.keepAwake.enabled = true;
		mobile.keepAwake.lidClosed = true;
		await show();
		fireEvent.click(screen.getByRole("button", { name: "Lid wake" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Lid wake" })).toHaveAttribute("aria-pressed", "false"));
		expect(state.sessions.filter((s) => !s.endedAt)).toEqual([expect.objectContaining({ lidClosed: false })]);
		expect(mobile.keepAwake.lidClosed).toBe(false);
		expect(coffee()).toHaveAttribute("aria-pressed", "true");
	});
	it("keeps lid opt-in on the mobile backend and desktop idle-only", async () => {
		await show();
		fireEvent.click(screen.getByRole("button", { name: "Lid wake" }));
		await waitFor(() => expect(mobile.keepAwake.lidClosed).toBe(true));
		expect(state.sessions[0].lidClosed).toBe(false);
	});
	it("resumes paused wake before starting", async () => {
		state.paused = true;
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(state.active).toBe(true));
		expect(test.post.mock.calls.map(([path]) => path)).toEqual(["/api/v1/awake/resume", "/api/v1/awake/sessions"]);
	});
	it("refreshes a safety stop that happened after the last poll without parsing the error wording", async () => {
		const post = test.post.getMockImplementation()!;
		let attempts = 0;
		test.post.mockImplementation(async (path, options) => {
			if (path === "/api/v1/awake/sessions" && attempts++ === 0) {
				state.paused = true;
				return { error: "A completely reworded daemon error" };
			}
			return post(path, options);
		});
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(state.active).toBe(true));
		expect(test.post.mock.calls.map(([path]) => path)).toEqual(["/api/v1/awake/sessions", "/api/v1/awake/resume", "/api/v1/awake/sessions"]);
		expect(screen.queryByRole("alert")).toBeNull();
	});
	it("does not resume or retry an unrelated failure even when its text mentions safety stop", async () => {
		test.post.mockResolvedValue({ error: "unrelated failure mentioning safety stop" });
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("unrelated failure"));
		expect(test.post).toHaveBeenCalledTimes(1);
		expect(state.paused).toBe(false);
	});
	it("preserves the start failure without resuming when refreshed state is unavailable", async () => {
		await show();
		test.post.mockImplementation(async () => {
			test.get.mockRejectedValue(new Error("status unavailable"));
			return { error: "start refused" };
		});
		fireEvent.click(coffee());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("start refused"));
		expect(test.post).toHaveBeenCalledTimes(1);
	});

	it("does not arm mobile wake when the sidebar starts desktop wake on a battery Mac", async () => {
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(state.active).toBe(true));
		expect(mobile.keepAwake.enabled).toBe(false);
		expect(test.post).not.toHaveBeenCalledWith("/api/v1/mobile/keep-awake", expect.anything());
	});
	it("remembers sidebar wake on a Mac without a battery when clicked before mobile status loads", async () => {
		mobile.keepAwake.hasBattery = false;
		const get = test.get.getMockImplementation()!;
		let mobileReads = 0;
		test.get.mockImplementation(async (path, options) => path !== "/api/v1/awake" && mobileReads++ === 0
			? new Promise(() => {})
			: get(path, options));
		render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		await waitFor(() => expect(coffee()).toBeEnabled());
		expect(client.getQueryData(mobileStatusQueryKey)).toBeUndefined();
		fireEvent.click(coffee());
		await waitFor(() => expect(test.post).toHaveBeenCalledWith("/api/v1/mobile/keep-awake", { body: { enabled: true, lidClosed: false } }));
		expect(state.active).toBe(true);
	});
	it("does not let a hung mobile status read block turning Stay Awake off", async () => {
		test.get.mockImplementation(async (path) => path === "/api/v1/awake" ? { data: snapshot() } : new Promise(() => {}));
		render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		await waitFor(() => expect(coffee()).toBeEnabled());
		fireEvent.click(coffee());
		await waitFor(() => expect(state.active).toBe(true));
		fireEvent.click(coffee());
		await waitFor(() => expect(test.post).toHaveBeenCalledWith("/api/v1/mobile/keep-awake", { body: { enabled: false, lidClosed: false } }), { timeout: 5_000 });
		expect(state.active).toBe(false);
		expect(test.post).not.toHaveBeenCalledWith("/api/v1/mobile/keep-awake", { body: { enabled: true, lidClosed: false } });
	});
	it("keeps sidebar wake on across a daemon restart on a Mac without a battery or closed-lid wake", async () => {
		mobile.keepAwake.hasBattery = false;
		const view = render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		await waitFor(() => expect(coffee()).toBeEnabled());
		fireEvent.click(coffee());
		await waitFor(() => expect(state.active).toBe(true));
		expect(test.post).toHaveBeenCalledWith("/api/v1/mobile/keep-awake", { body: { enabled: true, lidClosed: false } });
		// Daemon restart: the desktop request ends by design; the saved choice is restored on boot.
		view.unmount();
		state.sessions = state.sessions.map((s) => ({ ...s, endedAt: "now", endReason: "shutdown" }));
		state.active = false;
		client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={client}><AwakeControl /></QueryClientProvider>);
		await waitFor(() => expect(coffee()).toHaveAttribute("aria-pressed", "true"));
	});
	it("reports safety rearm failures without enabling mobile wake", async () => {
		state.paused = true;
		test.post.mockResolvedValue({ error: "cannot rearm: low_battery" });
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("low_battery"));
		expect(coffee()).not.toHaveAttribute("aria-busy");
		expect(test.post).toHaveBeenCalledTimes(1);
		expect(mobile.keepAwake.enabled).toBe(false);
	});

	it("attempts mobile cleanup even when desktop stop fails and displays the error", async () => {
		mobile.keepAwake.enabled = true;
		test.post.mockImplementation(async (path) => path === "/api/v1/awake/stop" ? { error: "stop failed" } : { data: { keepAwake: { enabled: false } } });
		await show();
		fireEvent.click(coffee());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("stop failed"));
		expect(test.post).toHaveBeenCalledWith("/api/v1/mobile/keep-awake", { body: { enabled: false, lidClosed: false } });
	});
});

describe("footer Stay Awake menu row", () => {
	// Mirrors the sidebar footer: the trigger holds the state, the row only renders it.
	function FooterMenu() {
		const stay = useFooterStayAwake();
		return (
			<DropdownMenu>
				<DropdownMenuTrigger data-attention={awakeNeedsAttention(stay)}>Mobile</DropdownMenuTrigger>
				<DropdownMenuContent>
					<AwakeMenuItem stay={stay} />
				</DropdownMenuContent>
			</DropdownMenu>
		);
	}

	it("keeps a later success over an older failure after the success leaves the mutation cache", async () => {
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => path === "/api/v1/awake/sessions"
			? { error: "helper unavailable" } : post(path, options));
		let stay!: ReturnType<typeof useStayAwake>;
		function Probe() {
			stay = useStayAwake(true);
			return <span data-testid="probe-error">{stay.error ?? ""}</span>;
		}
		const view = render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
		act(() => stay.set(true));
		await waitFor(() => expect(screen.getByTestId("probe-error")).not.toBeEmptyDOMElement());

		test.post.mockImplementation(post);
		act(() => stay.set(true));
		await waitFor(() => expect(client.isMutating()).toBe(0), { timeout: 7_000 });
		await waitFor(() => expect(screen.getByTestId("probe-error")).toBeEmptyDOMElement());

		// The success is dropped from the mutation cache, as when its control
		// unmounts and it is collected; the older failure must not come back.
		const cache = client.getMutationCache();
		const success = cache.getAll().find((m) => m.state.status === "success");
		expect(success).toBeDefined();
		act(() => cache.remove(success!));
		view.rerender(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
		expect(screen.getByTestId("probe-error")).toBeEmptyDOMElement();
	}, 15_000);

	it("shows a failed toggle in every Stay Awake control, not only the one clicked", async () => {
		const user = userEvent.setup();
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => path === "/api/v1/awake/sessions"
			? { error: "helper unavailable" } : post(path, options));
		function Other() {
			const stay = useFooterStayAwake();
			return <span data-attention={awakeNeedsAttention(stay)} data-testid="other-control" />;
		}
		render(<QueryClientProvider client={client}><FooterMenu /><Other /></QueryClientProvider>);
		expect(screen.getByTestId("other-control")).toHaveAttribute("data-attention", "false");

		await user.click(screen.getByRole("button", { name: "Mobile" }));
		const row = await screen.findByTestId("awake-menu-item");
		await waitFor(() => expect(row).not.toHaveAttribute("data-disabled"));
		await user.click(row);
		await screen.findByText(/Couldn’t update Stay Awake\.\s+Stay Awake is off\. Click to turn on\./);
		expect(screen.getByRole("alert")).toHaveTextContent(/Couldn’t update Stay Awake\./);
		expect(screen.getByTestId("other-control")).toHaveAttribute("data-attention", "true");
	});

	it("keeps a failed toggle badged and explained after the menu closes", async () => {
		const user = userEvent.setup();
		const post = test.post.getMockImplementation()!;
		test.post.mockImplementation(async (path, options) => path === "/api/v1/awake/sessions"
			? { error: "helper unavailable" } : post(path, options));
		render(<QueryClientProvider client={client}><FooterMenu /></QueryClientProvider>);
		const trigger = screen.getByRole("button", { name: "Mobile" });
		expect(trigger).toHaveAttribute("data-attention", "false");

		await user.click(trigger);
		const row = await screen.findByTestId("awake-menu-item");
		await waitFor(() => expect(row).not.toHaveAttribute("data-disabled"));
		await user.click(row);
		await screen.findByText(/Couldn’t update Stay Awake\.\s+Stay Awake is off\. Click to turn on\./);
		expect(row).toHaveAttribute("aria-checked", "false");

		await user.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByTestId("awake-menu-item")).toBeNull());
		expect(trigger).toHaveAttribute("data-attention", "true");

		await user.click(trigger);
		expect(await screen.findByText(/Couldn’t update Stay Awake\.\s+Stay Awake is off\. Click to turn on\./)).toBeVisible();
	});
});

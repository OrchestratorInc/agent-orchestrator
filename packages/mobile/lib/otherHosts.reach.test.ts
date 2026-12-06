import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Host } from "./hosts";
import type { HostSnapshot } from "./otherHosts";

// A machine that is down is retried every 15 s for as long as the app is open.
// Each retry used to publish `loading: true` and `connection: "connecting"`,
// so the board went back to its spinner, and every label went back to
// "Connecting", for the length of each retry (15-35 s of every ~50 s), forever.
// Connecting lasts until the first attempt settles; retries of a machine known
// to be offline keep it offline.
vi.mock("./api", () => ({ ApiError: class extends Error {}, getSessions: vi.fn(), getNotifications: vi.fn() }));
vi.mock("./connectRuntime", () => ({ connectToHost: vi.fn() }));
vi.mock("./hosts", () => ({ findHost: vi.fn() }));
vi.mock("./config", () => ({ isConfigured: () => true }));
vi.mock("./pollInterval", () => ({ pollIntervalFor: () => 8_000 }));

const host: Host = { id: "mac-mini", name: "Mac mini", platform: "darwin", endpoints: [], token: "t", lastConnected: 0 };
// A dead LAN address times out after 3 s and gets one 12 s retry.
const RACE_MS = 15_000;

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
afterEach(() => vi.useRealTimers());

it("keeps a machine offline, not connecting, while it retries", async () => {
	const { connectToHost } = await import("./connectRuntime");
	vi.mocked(connectToHost).mockImplementation(() => new Promise((resolve) => {
		setTimeout(() => resolve({ ok: false, reason: "none-reachable" } as never), RACE_MS);
	}));
	const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
	const { environmentStatus } = await import("./environmentView");
	let snapshot: HostSnapshot = emptyHostSnapshot(host);
	const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
	try {
		void runner.refresh();
		await vi.advanceTimersByTimeAsync(1_000);
		// The first attempt: nothing is known about the machine yet.
		expect(snapshot.loading).toBe(true);
		expect(environmentStatus(snapshot).label).toBe("Connecting");

		await vi.advanceTimersByTimeAsync(RACE_MS);
		expect(snapshot.loading).toBe(false);
		expect(environmentStatus(snapshot).label).toBe("Offline");

		// Every later retry, sampled across several rounds of attempt and wait.
		const seen = new Set<string>();
		for (let elapsed = 0; elapsed < 4 * (RACE_MS + 15_000); elapsed += 500) {
			await vi.advanceTimersByTimeAsync(500);
			seen.add(`${snapshot.loading}:${environmentStatus(snapshot).label}`);
		}
		expect(vi.mocked(connectToHost).mock.calls.length).toBeGreaterThan(3);
		expect([...seen]).toEqual(["false:Offline"]);
	} finally {
		runner.stop();
	}
});

it("still says connecting while a machine that has never answered makes its first attempt", async () => {
	const { connectToHost } = await import("./connectRuntime");
	vi.mocked(connectToHost).mockImplementation(() => new Promise(() => {}));
	const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
	const { environmentStatus } = await import("./environmentView");
	let snapshot: HostSnapshot = emptyHostSnapshot(host);
	const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
	try {
		void runner.refresh();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(snapshot.loading).toBe(true);
		expect(environmentStatus(snapshot).label).toBe("Connecting");
	} finally {
		runner.stop();
	}
});

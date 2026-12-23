import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const host = { hostId: "h_box", label: "Box", url: "https://box.example.test:443" };
	return {
		host,
		remotes: {
			list: vi.fn(async () => [host]),
			// The account read goes through the main process and takes a moment.
			syncAccountHosts: vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 50))),
			connect: vi.fn(async () => ({ ...host, base: "http://127.0.0.1:4100" })),
			disconnect: vi.fn(async () => undefined),
		},
	};
});

vi.mock("../lib/bridge", () => ({ aoBridge: { remotes: mocks.remotes } }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated", session: { user: { id: "acct" } } }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "https://cloud.example.test" } }) }));
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));

import { useRemoteHosts } from "./useRemoteHosts";
import { useUiStore } from "../stores/ui-store";

let hidden = false;

function setHidden(next: boolean): void {
	hidden = next;
	document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	hidden = false;
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
	useUiStore.setState({ remoteHosts: true });
});

afterEach(() => {
	setHidden(false);
	useUiStore.setState({ remoteHosts: false });
	vi.useRealTimers();
});

const elapse = async (ms: number) => {
	await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

it("reads the account's machines once per tick for every mounted list, not while hidden, and once on coming back", async () => {
	const first = renderHook(() => useRemoteHosts());
	const second = renderHook(() => useRemoteHosts());
	await elapse(100);
	// Each list reads once as it mounts.
	expect(mocks.remotes.syncAccountHosts).toHaveBeenCalledTimes(2);
	expect(first.result.current.hosts[0]?.status).toBe("connected");
	expect(second.result.current.hosts[0]?.status).toBe("connected");

	mocks.remotes.syncAccountHosts.mockClear();
	mocks.remotes.list.mockClear();
	await elapse(5 * 60_000);
	// No more ticks, and a read that began in the last moments ends.
	setHidden(true);
	await elapse(100);
	// Every 30 s +20% at most, never sooner: 8 to 10 ticks in five minutes,
	// one read each however many lists are mounted.
	const ticks = mocks.remotes.syncAccountHosts.mock.calls.length;
	expect(ticks).toBeGreaterThanOrEqual(8);
	expect(ticks).toBeLessThanOrEqual(10);
	// Both lists refreshed on every tick (each lists before and after the read).
	expect(mocks.remotes.list).toHaveBeenCalledTimes(ticks * 4);

	mocks.remotes.syncAccountHosts.mockClear();
	await elapse(10 * 60_000);
	expect(mocks.remotes.syncAccountHosts).not.toHaveBeenCalled();
	setHidden(false);
	await elapse(100);
	expect(mocks.remotes.syncAccountHosts).toHaveBeenCalledTimes(1);

	first.unmount();
	second.unmount();
});

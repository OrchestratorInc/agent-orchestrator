import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const host = { hostId: "h_dead", label: "Orchestrator", url: "https://dead.example.test:443" };
	return {
		host,
		remotes: {
			list: vi.fn(async () => [host]),
			syncAccountHosts: vi.fn(async () => undefined),
			connect: vi.fn(async (_url: string, _hostId?: string): Promise<unknown> => { throw new Error("unset"); }),
			disconnect: vi.fn(async () => undefined),
		},
	};
});

vi.mock("../lib/bridge", () => ({ aoBridge: { remotes: mocks.remotes } }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated", session: { user: { id: "acct" } } }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "https://cloud.example.test" } }) }));
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));

import { connectErrorMessage, useRemoteHosts } from "./useRemoteHosts";
import { useUiStore } from "../stores/ui-store";

// What Electron hands the renderer for a rejected remotes:connect.
const ipcError = (message: string) => new Error(`Error invoking remote method 'remotes:connect': Error: ${message}`);

beforeEach(() => {
	vi.clearAllMocks();
	useUiStore.setState({ remoteHosts: true });
});
afterEach(() => { useUiStore.setState({ remoteHosts: false }); });

it.each([
	["Error invoking remote method 'remotes:connect': Error: host https://x is offline", "host https://x is offline"],
	["Error invoking remote method 'remotes:connect': ExpectedIpcError: Error: Sign in to Orchestrator Cloud", "Sign in to Orchestrator Cloud"],
	["plain reason", "plain reason"],
])("strips Electron's IPC wrapper from %s", (raw, shown) => {
	expect(connectErrorMessage(new Error(raw))).toBe(shown);
});

it("keeps that nothing answered at the host's address, and clears it on every Retry until it fails again", async () => {
	mocks.remotes.connect.mockRejectedValue(ipcError(`host ${mocks.host.url} is offline`));
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]).toMatchObject({ status: "offline", unreachable: true }));
	expect(result.current.hosts[0].error).toBeUndefined();
	const calls = mocks.remotes.connect.mock.calls.length;
	await act(async () => { await result.current.retryNow(); });
	expect(mocks.remotes.connect.mock.calls.length).toBeGreaterThan(calls);
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", unreachable: true });
});

it("keeps any other connect failure's reason, without the IPC wrapper", async () => {
	mocks.remotes.connect.mockRejectedValue(ipcError("remote host identity changed for https://dead.example.test:443; connection refused"));
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]).toMatchObject({
		status: "offline", error: "remote host identity changed for https://dead.example.test:443; connection refused",
	}));
	expect(result.current.hosts[0].unreachable).toBeUndefined();
});

it("keeps a rejected password as its own reason, with no extra error text", async () => {
	mocks.remotes.connect.mockRejectedValue(ipcError(`host ${mocks.host.url} is unauthorized`));
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]).toMatchObject({ status: "offline", failureReason: "unauthorized" }));
	expect(result.current.hosts[0].error).toBeUndefined();
	expect(result.current.hosts[0].unreachable).toBeUndefined();
});

it("connects a saved host while the account's list is read, once, and drops one the account no longer has", async () => {
	const gone = { hostId: "h_gone", label: "Old", url: "https://gone.example.test:443" };
	let synced: () => void = () => undefined;
	mocks.remotes.list.mockResolvedValueOnce([mocks.host, gone]);
	mocks.remotes.syncAccountHosts.mockReturnValueOnce(new Promise<undefined>((resolve) => { synced = () => resolve(undefined); }));
	let lateConnect: () => void = () => undefined;
	const late = new Promise<void>((resolve) => { lateConnect = resolve; });
	mocks.remotes.connect.mockImplementation(async (url: string, hostId?: string) => {
		if (url === gone.url) await late;
		return { hostId, label: "x", url, base: "http://127.0.0.1:4999" };
	});
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts.map((host) => host.status)).toEqual(["connected", "connecting"]));
	expect(result.current.settled).toBe(false);
	await act(async () => synced());
	await waitFor(() => expect(result.current.settled).toBe(true));
	await act(async () => lateConnect());
	await waitFor(() => expect(mocks.remotes.disconnect).toHaveBeenCalledWith(gone.url));
	expect(result.current.hosts).toEqual([{ ...mocks.host, status: "connected" }]);
	expect(mocks.remotes.connect).toHaveBeenCalledTimes(2);
});

it("drops the old reason once the host connects", async () => {
	mocks.remotes.connect.mockRejectedValue(ipcError(`host ${mocks.host.url} is offline`));
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]).toMatchObject({ status: "offline", unreachable: true }));
	mocks.remotes.connect.mockResolvedValue({ ...mocks.host, base: "http://127.0.0.1:4999" });
	await act(async () => { await result.current.retryNow(); });
	await waitFor(() => expect(result.current.hosts[0].status).toBe("connected"));
	expect(result.current.hosts[0].unreachable).toBeUndefined();
	expect(result.current.hosts[0].error).toBeUndefined();
});

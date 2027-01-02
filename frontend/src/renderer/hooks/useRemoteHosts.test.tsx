import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setRemoteEventsConnected } from "../lib/events-connection";
import { useUiStore } from "../stores/ui-store";

const remotes = vi.hoisted(() => ({
	list: vi.fn(),
	connect: vi.fn(),
	disconnect: vi.fn(),
	connected: vi.fn(),
}));
const account = vi.hoisted(() => ({ status: "authenticated" as "authenticated" | "unauthenticated" }));

vi.mock("../lib/bridge", () => ({ aoBridge: { remotes } }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: account.status, session: account.status === "authenticated" ? { user: { id: "user-a" } } : null }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "" } }) }));

import { baseUrlForHost, connectedHosts } from "../lib/host-clients";
import { keepUnchangedHosts, requestRemoteHostCheck, requestRemoteHostsRefresh, retryDelayMs, useRemoteHosts, type RemoteHost } from "./useRemoteHosts";
import { savedRemoteHosts } from "../lib/saved-remote-hosts";
import { IDENTITY_CHANGED_MESSAGE } from "../../shared/remote-host-health";

beforeEach(() => {
	account.status = "authenticated";
	remotes.list.mockReset().mockResolvedValue([
		{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" },
		{ hostId: "box-b", label: "Box B", url: "http://box-b:3001" },
	]);
	remotes.connect.mockReset().mockImplementation(async (url: string) => ({
		hostId: url.includes("box-a") ? "box-a" : "box-b",
		label: url.includes("box-a") ? "Box A" : "Box B",
		url,
		base: "http://127.0.0.1:4000",
	}));
	remotes.disconnect.mockReset().mockResolvedValue(undefined);
	useUiStore.setState({ developerMode: true, remoteHosts: false });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	useUiStore.setState({ developerMode: false, remoteHosts: false });
});

/** Renders between ticks, as the app does, so each retry sees the state the last one left. */
async function pass(ms: number) {
	for (let left = ms; left > 0; left -= 500) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 500)); });
}

it("does not connect to saved boxes until Remote hosts is enabled", async () => {
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts).toHaveLength(0));
	expect(remotes.list).not.toHaveBeenCalled();
	expect(remotes.connect).not.toHaveBeenCalled();
});

it("connects saved hosts signed out and drops the account's hosts on sign-out", async () => {
	useUiStore.setState({ remoteHosts: true });
	account.status = "unauthenticated";
	const { result, rerender } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts.map((host) => host.status)).toEqual(["connected", "connected"]));
	account.status = "authenticated";
	rerender();
	await waitFor(() => expect(result.current.hosts).toHaveLength(2));
	remotes.list.mockResolvedValueOnce([]);
	account.status = "unauthenticated";
	rerender();
	await waitFor(() => expect(result.current.hosts).toEqual([]));
	expect(connectedHosts()).toEqual([]);
});

it("settles signed out when the saved hosts cannot be read, so links do not wait forever", async () => {
	useUiStore.setState({ remoteHosts: true });
	account.status = "unauthenticated";
	remotes.list.mockRejectedValueOnce(new Error("unreadable"));
	const { result } = renderHook(() => useRemoteHosts());
	expect(result.current.settled).toBe(false);
	await waitFor(() => expect(result.current.settled).toBe(true));
	act(() => useUiStore.setState({ remoteHosts: false }));
	remotes.list.mockImplementationOnce(() => new Promise(() => undefined));
	act(() => useUiStore.setState({ remoteHosts: true }));
	expect(result.current.settled).toBe(false);
});

it("connects both saved boxes and exposes their stable IDs", async () => {
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts).toEqual([
		{ hostId: "box-a", label: "Box A", url: "http://box-a:3001", status: "connected" },
		{ hostId: "box-b", label: "Box B", url: "http://box-b:3001", status: "connected" },
	]));
	// Search across machines reads the saved machines from here, without
	// connecting to them a second time.
	await waitFor(() => expect(savedRemoteHosts()).toEqual([
		{ hostId: "box-a", label: "Box A", status: "connected" },
		{ hostId: "box-b", label: "Box B", status: "connected" },
	]));
});

it("disconnects the prior proxy when a connected host becomes unreachable", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	remotes.connect.mockRejectedValueOnce(new Error("host offline"));
	await act(async () => result.current.refresh());
	expect(result.current.hosts[0]?.status).toBe("offline");
	expect(remotes.disconnect).toHaveBeenCalledWith("http://box-a:3001");
	expect(connectedHosts()).not.toContain("box-a");
});

it("shows password rejected when a connected host rejects its saved credential", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	remotes.connect.mockRejectedValueOnce(new Error("host http://box-a:3001 is unauthorized"));
	await act(async () => result.current.refresh());
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", failureReason: "unauthorized" });
	expect(connectedHosts()).not.toContain("box-a");
	// Search across machines names the reason too, rather than "offline".
	await waitFor(() => expect(savedRemoteHosts()).toEqual([
		{ hostId: "box-a", label: "Box A", status: "offline", failureReason: "unauthorized" },
	]));
});

// The account sync re-checks every saved machine each 30 s. A machine already
// known to be down stays shown as down, with its reason, while it is checked,
// rather than flickering to "connecting"; a refresh someone asks for shows it.
it("keeps an offline host offline during a quiet re-check, and shows connecting on a requested one", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	remotes.connect.mockRejectedValueOnce(new Error("host http://box-a:3001 is unauthorized"));
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]).toMatchObject({ status: "offline", failureReason: "unauthorized" }));
	remotes.connect.mockImplementation(() => new Promise(() => {}));
	act(() => { void result.current.refresh({ quiet: true }); });
	await waitFor(() => expect(remotes.connect).toHaveBeenCalledTimes(2));
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", failureReason: "unauthorized" });
	act(() => { void result.current.refresh(); });
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connecting"));
	expect(result.current.hosts[0]).not.toHaveProperty("failureReason");
});

it("turns a connected host offline when a remote request asks for a connection recheck", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	remotes.connect.mockRejectedValueOnce(new Error("host http://box-a:3001 is unauthorized"));
	act(() => requestRemoteHostCheck("box-a"));
	await waitFor(() => expect(result.current.hosts[0]).toMatchObject({ status: "offline", failureReason: "unauthorized" }));
	expect(connectedHosts()).not.toContain("box-a");
});

it("shows an incompatible API version after reconnect without retaining the old proxy", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	remotes.connect.mockRejectedValueOnce(new Error("host http://box-a:3001 is incompatible"));
	await act(async () => result.current.refresh());
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", failureReason: "incompatible" });
	expect(connectedHosts()).not.toContain("box-a");
});

it("keeps a host connected when a refresh probe fails after a later check succeeded", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	let failRefresh!: (reason: Error) => void;
	remotes.connect.mockImplementationOnce(() => new Promise((_, reject) => { failRefresh = reject; }));
	let refresh!: Promise<void>;
	await act(async () => { refresh = result.current.refresh(); });
	await waitFor(() => expect(remotes.connect).toHaveBeenCalledTimes(2));
	act(() => requestRemoteHostCheck("box-a"));
	await waitFor(() => expect(remotes.connect).toHaveBeenCalledTimes(3));
	await act(async () => {
		failRefresh(new Error("host http://box-a:3001 is offline"));
		await refresh;
	});
	expect(result.current.hosts[0]?.status).toBe("connected");
	expect(connectedHosts()).toContain("box-a");
	expect(remotes.disconnect).not.toHaveBeenCalled();
});

it("keeps healthy hosts visible while rechecking a failed one", async () => {
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts.every((host) => host.status === "connected")).toBe(true));
	let failA!: (reason: Error) => void;
	let finishB!: (host: { hostId: string; label: string; url: string; base: string }) => void;
	remotes.connect.mockImplementationOnce(() => new Promise((_, reject) => { failA = reject; }));
	remotes.connect.mockImplementationOnce(() => new Promise((resolve) => { finishB = resolve; }));
	let refresh!: Promise<void>;
	await act(async () => { refresh = result.current.refresh(); await Promise.resolve(); });
	expect(result.current.hosts.find((host) => host.hostId === "box-b")?.status).toBe("connected");
	await act(async () => {
		finishB({ hostId: "box-b", label: "Box B", url: "http://box-b:3001", base: "http://127.0.0.1:4000" });
		failA(new Error("host http://box-a:3001 is unauthorized"));
		await refresh;
	});
	expect(result.current.hosts.map((host) => [host.hostId, host.status])).toEqual([["box-a", "offline"], ["box-b", "connected"]]);
});

it("keeps a connected host through unanswered checks, and drops it only after 30 s of them", async () => {
	vi.useFakeTimers();
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	const connect = remotes.connect.getMockImplementation()!;
	let answering = true;
	remotes.connect.mockImplementation((url: string, hostId: string) => answering ? connect(url, hostId) : Promise.reject(new Error(`host ${url} is offline`)));
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await vi.advanceTimersByTimeAsync(0); });
	expect(result.current.hosts[0]?.status).toBe("connected");
	answering = false;
	await act(async () => { requestRemoteHostCheck("box-a"); await vi.advanceTimersByTimeAsync(0); });
	expect(result.current.hosts[0]).toMatchObject({ status: "connected", missedCheck: "silent" });
	answering = true;
	await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
	expect(remotes.connect).toHaveBeenCalledTimes(3);
	expect(result.current.hosts[0]).not.toHaveProperty("missedCheck");
	expect(remotes.disconnect).not.toHaveBeenCalled();
	answering = false;
	await act(async () => { requestRemoteHostCheck("box-a"); await vi.advanceTimersByTimeAsync(0); });
	await pass(28_000);
	expect(result.current.hosts[0]).toMatchObject({ status: "connected", missedCheck: "silent" });
	expect(connectedHosts()).toContain("box-a");
	await pass(5_500);
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", unreachable: true, cantReach: true, wasConnected: true });
	expect(result.current.hosts[0]).not.toHaveProperty("missedCheck");
	expect(remotes.disconnect).toHaveBeenCalledWith("http://box-a:3001");
	expect(connectedHosts()).not.toContain("box-a");
});

it("checks a connected host every 10 s and shows the first missed check, even while its connection carries traffic", async () => {
	vi.useFakeTimers();
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	const connect = remotes.connect.getMockImplementation()!;
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await vi.advanceTimersByTimeAsync(0); });
	remotes.connect.mockImplementation(async (url: string, hostId: string) => ({ ...await connect(url, hostId), missedCheck: true }));
	await pass(9_000);
	expect(result.current.hosts[0]).not.toHaveProperty("missedCheck");
	await pass(1_500);
	expect(result.current.hosts[0]).toMatchObject({ status: "connected", missedCheck: "answering" });
	await pass(60_000);
	expect(result.current.hosts[0]).toMatchObject({ status: "connected", missedCheck: "answering" });
	expect(remotes.disconnect).not.toHaveBeenCalled();
	remotes.connect.mockImplementation(async (url: string) => { throw new Error(`host ${url} is offline`); });
	await pass(3_500);
	expect(result.current.hosts[0]).toMatchObject({ status: "connected", missedCheck: "silent" });
	remotes.connect.mockImplementation(connect);
	await pass(3_500);
	expect(result.current.hosts[0]).not.toHaveProperty("missedCheck");
});

it("shows a missed check at once when a newer check has already started", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	const answers: { pass: () => void; fail: () => void }[] = [];
	remotes.connect.mockImplementation((url: string) => new Promise((resolve, reject) => answers.push({
		pass: () => resolve({ hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" }),
		fail: () => reject(new Error(`host ${url} is offline`)),
	})));
	const older = result.current.refresh();
	await waitFor(() => expect(answers).toHaveLength(1));
	const newer = result.current.refresh();
	await waitFor(() => expect(answers).toHaveLength(2));
	await act(async () => { answers[0].fail(); await older; });
	expect(result.current.hosts[0]).toMatchObject({ status: "connected", missedCheck: "silent" });
	await act(async () => { answers[1].pass(); await newer; });
	expect(result.current.hosts[0]).not.toHaveProperty("missedCheck");
	expect(remotes.disconnect).not.toHaveBeenCalled();
});

it.each([
	["disconnects on a rejected credential", "host http://box-a:3001 is unauthorized", "times out", { status: "offline", failureReason: "unauthorized" }],
	["disconnects on a rejected credential", "host http://box-a:3001 is unauthorized", "is missed", { status: "offline", failureReason: "unauthorized" }],
	["disconnects on a changed identity", IDENTITY_CHANGED_MESSAGE, "times out", { status: "offline", error: IDENTITY_CHANGED_MESSAGE }],
	["keeps the connection after an edit during the check", "The host was edited or removed while it was being checked.", "times out", { status: "connected", missedCheck: "silent" }],
	["keeps the connection after an edit during the check", "The host was edited or removed while it was being checked.", "is missed", { status: "connected", missedCheck: "answering" }],
])("%s (%s) when the newer check %s", async (_name, olderError, newerAnswer, shown) => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	let refuse = () => {};
	let answerNewer = () => {};
	remotes.connect
		.mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error(olderError)); }))
		.mockImplementationOnce((url: string) => new Promise<void>((resolve) => { answerNewer = resolve; }).then(() => {
			if (newerAnswer === "times out") throw new Error(`host ${url} is offline`);
			return { hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000", missedCheck: true };
		}));
	const older = result.current.refresh();
	await waitFor(() => expect(remotes.connect).toHaveBeenCalledTimes(2));
	const newer = result.current.refresh();
	await waitFor(() => expect(remotes.connect).toHaveBeenCalledTimes(3));
	await act(async () => { refuse(); await older; });
	await act(async () => { answerNewer(); await newer; });
	expect(result.current.hosts[0]).toMatchObject(shown);
	expect(remotes.disconnect).toHaveBeenCalledTimes(shown.status === "offline" ? 1 : 0);
	await waitFor(() => expect(result.current.hosts[0]).toEqual({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", status: "connected" }), { timeout: 4_000 });
});

it("keeps B connected when A's corrupted saved address points at B", async () => {
	const sharedUrl = "http://box-b:3001";
	remotes.list.mockResolvedValue([
		{ hostId: "box-a", label: "Box A", url: sharedUrl },
		{ hostId: "box-b", label: "Box B", url: sharedUrl },
	]);
	remotes.connect.mockImplementation(async (url: string, hostId?: string) => {
		if (hostId === "box-a") throw new Error("remote host identity changed");
		return { hostId: "box-b", label: "Box B", url, base: "http://127.0.0.1:4000" };
	});
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts.map((host) => [host.hostId, host.status])).toEqual([
		["box-a", "offline"], ["box-b", "connected"],
	]));
	expect(connectedHosts()).toContain("box-b");
	expect(remotes.disconnect).not.toHaveBeenCalledWith(sharedUrl);
});

it("does not disconnect a newer successful connection after an older refresh fails", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	let failOld!: (reason: Error) => void;
	remotes.connect.mockImplementationOnce(() => new Promise((_, reject) => { failOld = reject; }));
	const oldRefresh = result.current.refresh();
	await waitFor(() => expect(remotes.connect).toHaveBeenCalledTimes(2));
	const newRefresh = result.current.refresh();
	await act(async () => { await newRefresh; failOld(new Error("stale failure")); await oldRefresh; });
	expect(result.current.hosts[0]?.status).toBe("connected");
	expect(connectedHosts()).toContain("box-a");
	expect(remotes.disconnect).not.toHaveBeenCalledWith("http://box-a:3001");
});

it("does not replace a newer proxy when an older refresh succeeds late", async () => {
	const oldUrl = "http://box-a:3001";
	const newUrl = "http://box-a-new:3001";
	remotes.list.mockReset().mockResolvedValueOnce([{ hostId: "box-a", label: "Box A", url: oldUrl }])
		.mockResolvedValueOnce([{ hostId: "box-a", label: "Box A", url: oldUrl }])
		.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: newUrl }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	let finishOld!: (host: { hostId: string; label: string; url: string; base: string }) => void;
	remotes.connect.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
		.mockResolvedValueOnce({ hostId: "box-a", label: "Box A", url: newUrl, base: "http://127.0.0.1:4001" });
	let oldRefresh!: Promise<void>;
	await act(async () => { oldRefresh = result.current.refresh(); await Promise.resolve(); });
	await waitFor(() => expect(remotes.connect).toHaveBeenCalledTimes(2));
	await act(async () => { await result.current.refresh(); });
	expect(baseUrlForHost("box-a")).toBe("http://127.0.0.1:4001");
	await act(async () => { finishOld({ hostId: "box-a", label: "Box A", url: oldUrl, base: "http://127.0.0.1:4000" }); await oldRefresh; });
	expect(baseUrlForHost("box-a")).toBe("http://127.0.0.1:4001");
	expect(remotes.disconnect).not.toHaveBeenCalledWith(newUrl);
});

it("closes a connection that finishes after the feature is disabled", async () => {
	let finishConnect!: (value: { hostId: string; label: string; url: string; base: string }) => void;
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	remotes.connect.mockImplementation(() => new Promise((resolve) => { finishConnect = resolve; }));
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(remotes.connect).toHaveBeenCalledOnce());
	act(() => useUiStore.setState({ remoteHosts: false }));
	await act(async () => finishConnect({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" }));
	await waitFor(() => expect(remotes.disconnect).toHaveBeenCalledWith("http://box-a:3001"));
	expect(result.current.hosts).toEqual([]);
});

it("reconnects a saved host that was offline at startup, checking healthy hosts only every 10 s", async () => {
	vi.useFakeTimers();
	let boxAOnline = false;
	const connect = remotes.connect.getMockImplementation()!;
	remotes.connect.mockImplementation((url: string, hostId: string) =>
		url.includes("box-a") && !boxAOnline
			? Promise.reject(new Error(`host ${url} is offline`))
			: connect(url, hostId),
	);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await Promise.resolve(); });
	expect(result.current.hosts.map(({ status }) => status)).toEqual(["offline", "connected"]);
	boxAOnline = true;
	await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
	expect(result.current.hosts.map(({ status }) => status)).toEqual(["connected", "connected"]);
	expect(remotes.connect.mock.calls.filter(([url]) => url.includes("box-b"))).toHaveLength(2);
});

it("does not automatically retry a saved host with an invalid password", async () => {
	vi.useFakeTimers();
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	remotes.connect.mockRejectedValue(new Error("host http://box-a:3001 is unauthorized"));
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await Promise.resolve(); });
	expect(result.current.hosts[0]?.status).toBe("offline");
	expect(result.current.hosts[0]?.failureReason).toBe("unauthorized");
	await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
	expect(remotes.connect).toHaveBeenCalledTimes(1);
});

it("does not replace a newer proxy when an old offline retry finishes late", async () => {
	vi.useFakeTimers();
	const oldUrl = "http://box-a:3001";
	const newUrl = "http://box-a-new:3001";
	remotes.list.mockResolvedValueOnce([{ hostId: "box-a", label: "Box A", url: oldUrl }]);
	let finishRetry!: (host: { hostId: string; label: string; url: string; base: string }) => void;
	remotes.connect.mockRejectedValueOnce(new Error(`host ${oldUrl} is offline`))
		.mockImplementationOnce(() => new Promise((resolve) => { finishRetry = resolve; }))
		.mockResolvedValueOnce({ hostId: "box-a", label: "Box A", url: newUrl, base: "http://127.0.0.1:4001" });
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await Promise.resolve(); });
	expect(result.current.hosts[0]?.status).toBe("offline");
	await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: newUrl }]);
	await act(async () => { await result.current.refresh(); });
	expect(baseUrlForHost("box-a")).toBe("http://127.0.0.1:4001");
	await act(async () => finishRetry({ hostId: "box-a", label: "Box A", url: oldUrl, base: "http://127.0.0.1:4000" }));
	expect(baseUrlForHost("box-a")).toBe("http://127.0.0.1:4001");
	expect(remotes.disconnect).toHaveBeenCalledWith(oldUrl);
	expect(remotes.disconnect).not.toHaveBeenCalledWith(newUrl);
});

it("rereads the saved hosts when the saved list changes", async () => {
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(result.current.hosts[0]?.status).toBe("connected"));
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }, { hostId: "box-b", label: "Box B", url: "http://box-b:3001" }]);
	act(() => requestRemoteHostsRefresh());
	await waitFor(() => expect(result.current.hosts.map(({ hostId, status }) => [hostId, status])).toEqual([["box-a", "connected"], ["box-b", "connected"]]));
});

it("keeps the host list when a retry leaves every host as it was", () => {
	const offline: RemoteHost = { hostId: "box-a", label: "Box A", url: "http://a", status: "offline" };
	const connected: RemoteHost = { hostId: "box-b", label: "Box B", url: "http://b", status: "connected" };
	const previous = [offline, connected];
	expect(keepUnchangedHosts(previous, [{ ...offline }, { ...connected }])).toBe(previous);
	const next = keepUnchangedHosts(previous, [{ ...offline, status: "connected" }, { ...connected }]);
	expect(next).not.toBe(previous);
	expect(next[0]).toEqual({ ...offline, status: "connected" });
	expect(next[1]).toBe(connected);
	expect(keepUnchangedHosts(previous, [{ ...offline }])).toEqual([offline]);
});

it("backs off reconnect attempts from 1 s to 30 s", () => {
	expect([0, 1, 2, 3, 4, 9].map((attempt) => retryDelayMs(attempt, 1))).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
	expect(retryDelayMs(0, 0)).toBe(500);
	expect(retryDelayMs(9, 0)).toBe(15_000);
});

it("checks only the host whose read failed, and leaves an offline host to its backoff", async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(1);
	const connect = remotes.connect.getMockImplementation()!;
	remotes.connect.mockImplementation((url: string, hostId: string) =>
		url.includes("box-b") ? Promise.reject(new Error(`host ${url} is offline`)) : connect(url, hostId));
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await Promise.resolve(); });
	expect(result.current.hosts.map(({ status }) => status)).toEqual(["connected", "offline"]);
	remotes.connect.mockClear();
	await act(async () => { requestRemoteHostCheck("box-b"); await Promise.resolve(); });
	expect(remotes.connect).not.toHaveBeenCalled();
	await act(async () => { requestRemoteHostCheck("box-a"); await Promise.resolve(); });
	expect(remotes.connect.mock.calls.map(([url]) => url)).toEqual(["http://box-a:3001"]);
	expect(remotes.list).toHaveBeenCalledOnce();
});

it("retries an offline host about a second after it drops, then less often", async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(1);
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	remotes.connect.mockRejectedValue(new Error("host http://box-a:3001 is offline"));
	useUiStore.setState({ remoteHosts: true });
	renderHook(() => useRemoteHosts());
	await act(async () => { await Promise.resolve(); });
	expect(remotes.connect).toHaveBeenCalledTimes(1);
	await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
	expect(remotes.connect).toHaveBeenCalledTimes(2);
	await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
	expect(remotes.connect).toHaveBeenCalledTimes(3);
	await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
	expect(remotes.connect).toHaveBeenCalledTimes(3);
	await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
	expect(remotes.connect).toHaveBeenCalledTimes(4);
});

it.each([
	["the window gets focus", () => window.dispatchEvent(new Event("focus"))],
	["the network comes back", () => window.dispatchEvent(new Event("online"))],
])("retries an offline host at once when %s", async (_trigger, fire) => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(1);
	let online = false;
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	const connect = remotes.connect.getMockImplementation()!;
	remotes.connect.mockImplementation((url: string, hostId: string) =>
		online ? connect(url, hostId) : Promise.reject(new Error(`host ${url} is offline`)));
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
	const attempts = remotes.connect.mock.calls.length;
	online = true;
	await act(async () => { fire(); await Promise.resolve(); });
	expect(remotes.connect).toHaveBeenCalledTimes(attempts + 1);
	expect(result.current.hosts[0]?.status).toBe("connected");
});

it("stops retrying and shows why when a retry is refused", async () => {
	vi.useFakeTimers();
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	remotes.connect.mockRejectedValueOnce(new Error("host http://box-a:3001 is offline"))
		.mockRejectedValue(new Error("host http://box-a:3001 is unauthorized"));
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await Promise.resolve(); });
	expect(result.current.hosts[0]).toMatchObject({ status: "offline" });
	await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", failureReason: "unauthorized" });
	await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
	expect(remotes.connect).toHaveBeenCalledTimes(2);
});

it("keeps retrying an offline host when Retry cannot read the saved hosts", async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(1);
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	remotes.connect.mockRejectedValue(new Error("host http://box-a:3001 is offline"));
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await Promise.resolve(); });
	expect(result.current.hosts[0]?.status).toBe("offline");
	remotes.list.mockRejectedValue(new Error("account changed"));
	await act(async () => { await expect(result.current.retryNow()).rejects.toThrow("account changed"); });
	const attempts = remotes.connect.mock.calls.length;
	await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
	expect(remotes.connect.mock.calls.length).toBeGreaterThan(attempts);
});

const offline = async (url: string) => { throw new Error(`host ${url} is offline`); };

async function connectedBoxA() {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(1);
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await vi.advanceTimersByTimeAsync(0); });
	expect(result.current.hosts[0]?.status).toBe("connected");
	return result;
}

it("does not drop a connection on two failed checks a long sleep apart", async () => {
	const result = await connectedBoxA();
	remotes.connect.mockImplementation(offline);
	await act(async () => { requestRemoteHostCheck("box-a"); await vi.advanceTimersByTimeAsync(0); });
	vi.setSystemTime(Date.now() + 60 * 60_000);
	await act(async () => { await vi.advanceTimersByTimeAsync(500); });
	expect(remotes.connect).toHaveBeenCalledTimes(3);
	expect(result.current.hosts[0]).toMatchObject({ status: "connected", missedCheck: "silent" });
	expect(remotes.disconnect).not.toHaveBeenCalled();
});

it.each([["focus"], ["online"]])("checks a reconnecting host at once on %s", async (event) => {
	const result = await connectedBoxA();
	remotes.connect.mockImplementationOnce(offline);
	await act(async () => { requestRemoteHostCheck("box-a"); await vi.advanceTimersByTimeAsync(0); });
	expect(result.current.hosts[0]).toMatchObject({ missedCheck: "silent" });
	await act(async () => { window.dispatchEvent(new Event(event)); await vi.advanceTimersByTimeAsync(0); });
	expect(result.current.hosts[0]).toEqual({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", status: "connected" });
});

it("says a host can't be reached after 30 s, keeps retrying, and recovers", async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(1);
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	const connect = remotes.connect.getMockImplementation()!;
	remotes.connect.mockImplementation(offline);
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await pass(29_000);
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", unreachable: true });
	expect(result.current.hosts[0]).not.toHaveProperty("cantReach");
	await pass(1_500);
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", cantReach: true });
	const attempts = remotes.connect.mock.calls.length;
	await pass(31_000);
	expect(remotes.connect.mock.calls.length).toBeGreaterThan(attempts);
	remotes.connect.mockImplementation(connect);
	await pass(31_000);
	expect(result.current.hosts[0]).toEqual({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", status: "connected" });
});

it("does not blame the host while Orchestrator on this computer is not ready, and connects once it is", async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(1);
	remotes.list.mockResolvedValue([{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }]);
	remotes.connect.mockResolvedValueOnce({ failure: "Orchestrator on this computer is not ready, so the remote host was not checked." });
	useUiStore.setState({ remoteHosts: true });
	const { result } = renderHook(() => useRemoteHosts());
	await act(async () => { await vi.advanceTimersByTimeAsync(0); });
	expect(result.current.hosts[0]).toMatchObject({ status: "offline", localNotReady: true });
	expect(result.current.hosts[0]).not.toHaveProperty("unreachable");
	expect(result.current.hosts[0]).not.toHaveProperty("error");
	await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
	expect(result.current.hosts[0]?.status).toBe("connected");
});

it("still checks a streaming host every minute and resumes normal checks when it stops", async () => {
	vi.useFakeTimers();
	useUiStore.setState({ remoteHosts: true });
	const view = renderHook(() => useRemoteHosts());
	await pass(500);
	setRemoteEventsConnected("box-a", true);
	try {
		remotes.connect.mockClear();
		await pass(60_000);
		const calls = (id: string) => remotes.connect.mock.calls.filter(([, host]) => host === id).length;
		expect(calls("box-a")).toBe(1);
		expect(calls("box-b")).toBe(6);
		setRemoteEventsConnected("box-a", false);
		await pass(10_000);
		expect(calls("box-a")).toBe(2);
	} finally {
		setRemoteEventsConnected("box-a", false);
		view.unmount();
	}
});

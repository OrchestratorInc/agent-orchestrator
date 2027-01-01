import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Host } from "./hosts";
import type { ServerConfig } from "./config";
import type { DashboardSession } from "./api";
import type { HostSnapshot } from "./otherHosts";

vi.mock("./api", () => ({
	ApiError: class ApiError extends Error { constructor(public status: number) { super(String(status)); } },
	getSessions: vi.fn(),
	getNotifications: vi.fn(),
}));
vi.mock("./connectRuntime", () => ({ connectToHost: vi.fn() }));
vi.mock("./hosts", () => ({ findHost: vi.fn() }));
vi.mock("./config", () => ({ isConfigured: (config: ServerConfig) => Boolean(config.host) }));
vi.mock("./pollInterval", () => ({ pollIntervalFor: () => 8_000 }));

const host: Host = {
	id: "host-b", name: "Host B", platform: "linux", endpoints: [], token: "secret", lastConnected: 0,
};
const config: ServerConfig = {
	host: "host-b.test", hostId: host.id, httpPort: "3011", muxPort: "14801", password: "secret",
};

describe("another paired host's live runner", () => {
	beforeEach(() => vi.clearAllMocks());
	afterEach(() => vi.useRealTimers());

	it("polls and publishes its own verified sessions", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const { getSessions, getNotifications } = await import("./api");
		vi.mocked(connectToHost).mockResolvedValue({ ok: true, hostId: host.id, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config });
		vi.mocked(getSessions).mockResolvedValue({
			projects: [{ id: "same-project", name: "Todo" }],
			sessions: [{ id: "same-session", projectId: "same-project", mode: "chat" } as DashboardSession],
			orchestrators: [], orchestratorId: null, stats: {},
		});
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 2, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(host);
		const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			expect(getSessions).toHaveBeenCalledWith(config, "all");
			expect(snapshot.connection).toBe("open");
			expect(snapshot.sessions[0].id).toBe("same-session");
			expect(snapshot.notificationsUnread).toBe(2);
		} finally { runner.stop(); }
	});

	it("reads the board again on a pull while the last unread count is still out, and keeps one poll going", async () => {
		vi.useFakeTimers();
		const { getSessions, getNotifications } = await import("./api");
		const { emptyHostSnapshot, startVerifiedOtherHost } = await import("./otherHosts");
		const board = { projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} };
		const unread = { notifications: [], unreadCount: 0, nextCursor: undefined };
		let answerUnread = (_page: typeof unread) => {};
		const counts: number[] = [];
		vi.mocked(getSessions).mockResolvedValue(board);
		vi.mocked(getNotifications).mockResolvedValue(unread).mockReturnValueOnce(new Promise((resolve) => { answerUnread = resolve; }));
		const runner = startVerifiedOtherHost(host, { ...emptyHostSnapshot(host), config, connection: "open" }, (patch) => { if (patch.notificationsUnread !== undefined) counts.push(patch.notificationsUnread); })!;
		try {
			void runner.refresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(getSessions).toHaveBeenCalledTimes(1);
			await runner.pull();
			expect(getSessions).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(0);
			answerUnread({ ...unread, unreadCount: 7 });
			await vi.advanceTimersByTimeAsync(0);
			expect(counts).toEqual([0]);
			await vi.advanceTimersByTimeAsync(8_000);
			expect(getSessions).toHaveBeenCalledTimes(3);
			await vi.advanceTimersByTimeAsync(8_000);
			expect(getSessions).toHaveBeenCalledTimes(4);
		} finally { runner.stop(); }
	});

	// One unanswered poll on another machine used to read as "This machine is
	// offline" in its chat and project views. Its outcomes are tracked like the
	// selected machine's, so a blip reads as reconnecting and only a sustained
	// run of failed polls and races reads as unreachable.
	it("tracks poll and race outcomes so a blip is not an offline machine", async () => {
		vi.useFakeTimers();
		const { connectToHost } = await import("./connectRuntime");
		const { getSessions, getNotifications } = await import("./api");
		const { classifyLink, UNKNOWN_PHONE_NETWORK } = await import("./linkHealth");
		vi.mocked(connectToHost).mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config })
			.mockResolvedValue({ ok: false, reason: "unreachable" } as never);
		vi.mocked(getSessions).mockRejectedValue(new Error("network lost"));
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(host);
		const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		const health = () => classifyLink(snapshot.linkTracker!, UNKNOWN_PHONE_NETWORK, Date.now());
		try {
			await runner.refresh();
			expect(snapshot.connection).toBe("closed");
			expect(health()).toBe("reconnecting");
			await vi.advanceTimersByTimeAsync(14_000);
			expect(health()).toBe("reconnecting");
			await vi.advanceTimersByTimeAsync(2_000);
			expect(health()).toBe("unreachable");
		} finally { runner.stop(); }
	});

	// A failed race used to wait a flat 15 s, so a machine restarted the moment
	// the board marked it unreachable stayed marked for up to 15 s more.
	it("finds a machine that comes back after a short outage within 2 s", async () => {
		vi.useFakeTimers();
		const { connectToHost } = await import("./connectRuntime");
		const { getSessions, getNotifications } = await import("./api");
		let up = true;
		vi.mocked(connectToHost).mockImplementation(async () => up
			? { ok: true, hostId: host.id, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config }
			: { ok: false, reason: "none-reachable" });
		vi.mocked(getSessions).mockImplementation(async () => {
			if (!up) throw new TypeError("Network request failed");
			return { projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} };
		});
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(host);
		const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			expect(snapshot.connection).toBe("open");
			up = false;
			await vi.advanceTimersByTimeAsync(8_000);
			expect(snapshot.connection).toBe("closed");
			await vi.advanceTimersByTimeAsync(25_000);
			up = true;
			await vi.advanceTimersByTimeAsync(2_000);
			expect(snapshot.connection).toBe("open");
		} finally { runner.stop(); }
	});

	it("tries a machine that stays off less often as the outage goes on", async () => {
		vi.useFakeTimers();
		const { connectToHost } = await import("./connectRuntime");
		vi.mocked(connectToHost).mockResolvedValue({ ok: false, reason: "none-reachable" });
		const { startOtherHost } = await import("./otherHosts");
		const runner = startOtherHost(host, undefined, () => {});
		const triesDuring = async (ms: number) => {
			const before = vi.mocked(connectToHost).mock.calls.length;
			await vi.advanceTimersByTimeAsync(ms);
			return vi.mocked(connectToHost).mock.calls.length - before;
		};
		try {
			await runner.refresh();
			expect(await triesDuring(60_000)).toBe(30);
			expect(await triesDuring(240_000)).toBe(48);
			expect(await triesDuring(600_000)).toBe(40);
		} finally { runner.stop(); }
	});

	it("counts a machine that stops answering after an incompatible answer as a new outage", async () => {
		vi.useFakeTimers();
		const { connectToHost } = await import("./connectRuntime");
		let answer: "none-reachable" | "incompatible" = "none-reachable";
		vi.mocked(connectToHost).mockImplementation(async () => ({ ok: false, reason: answer }) as never);
		const { startOtherHost } = await import("./otherHosts");
		const runner = startOtherHost(host, undefined, () => {});
		try {
			await runner.refresh();
			await vi.advanceTimersByTimeAsync(6 * 60_000);
			answer = "incompatible";
			await vi.advanceTimersByTimeAsync(15_000);
			answer = "none-reachable";
			await vi.advanceTimersByTimeAsync(15_000);
			const before = vi.mocked(connectToHost).mock.calls.length;
			await vi.advanceTimersByTimeAsync(2_000);
			expect(vi.mocked(connectToHost).mock.calls.length - before).toBe(1);
		} finally { runner.stop(); }
	});

	it("keeps an incompatible machine on the slow pace: it answered", async () => {
		vi.useFakeTimers();
		const { connectToHost } = await import("./connectRuntime");
		vi.mocked(connectToHost).mockResolvedValue({ ok: false, reason: "incompatible" } as never);
		const { startOtherHost } = await import("./otherHosts");
		const runner = startOtherHost(host, undefined, () => {});
		try {
			await runner.refresh();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(connectToHost).toHaveBeenCalledTimes(5);
		} finally { runner.stop(); }
	});

	it("never sends a bearer to a host with the wrong identity", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const { getSessions } = await import("./api");
		vi.mocked(connectToHost).mockResolvedValue({ ok: true, hostId: "different-host", endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(host);
		const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			expect(runner.config).toBeNull();
			expect(snapshot.connection).toBe("closed");
			expect(getSessions).not.toHaveBeenCalled();
		} finally { runner.stop(); }
	});

	it.each([
		["network path fails", undefined],
		["saved address reports another host", 421],
	])("re-races and reconnects after a host's %s", async (_reason, status) => {
		vi.useFakeTimers();
		const { connectToHost } = await import("./connectRuntime");
		const { ApiError, getSessions, getNotifications } = await import("./api");
		vi.mocked(connectToHost).mockResolvedValue({ ok: true, hostId: host.id, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config });
		vi.mocked(getSessions)
			.mockRejectedValueOnce(status === undefined ? new Error("network lost") : new ApiError(status, "host mismatch"))
			.mockResolvedValue({ projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} });
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(host);
		const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			expect(snapshot.connection).toBe("closed");
			expect(snapshot.config).toBeNull();
			await vi.advanceTimersByTimeAsync(2_000);
			expect(connectToHost).toHaveBeenCalledTimes(2);
			expect(snapshot.connection).toBe("open");
		} finally { runner.stop(); }
	});

	it("keeps a reassigned address offline when no endpoint still belongs to the paired host", async () => {
		vi.useFakeTimers();
		const { connectToHost } = await import("./connectRuntime");
		const { ApiError, getSessions } = await import("./api");
		vi.mocked(connectToHost)
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config })
			.mockResolvedValueOnce({ ok: false, reason: "none-reachable" });
		vi.mocked(getSessions).mockRejectedValue(new ApiError(421, "host mismatch"));
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(host);
		const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			await vi.advanceTimersByTimeAsync(2_000);
			expect(connectToHost).toHaveBeenCalledTimes(2);
			expect(snapshot.hostId).toBe(host.id);
			expect(snapshot.connection).toBe("closed");
			expect(snapshot.config).toBeNull();
			expect(getSessions).toHaveBeenCalledTimes(1);
		} finally { runner.stop(); }
	});

	it("stops polling a host after a rejected credential", async () => {
		vi.useFakeTimers();
		const { connectToHost } = await import("./connectRuntime");
		const { findHost } = await import("./hosts");
		const { ApiError, getSessions } = await import("./api");
		const tunnel = { kind: "tunnel" as const, host: config.host, port: 3011, secure: false };
		const paired = { ...host, endpoints: [{ kind: "lan" as const, host: "lan.test", port: 3011, secure: false }, tunnel] };
		vi.mocked(findHost).mockResolvedValue(paired);
		vi.mocked(connectToHost).mockResolvedValue({ ok: true, hostId: host.id, endpoint: tunnel, config: { ...config, endpointKind: "tunnel" } });
		vi.mocked(getSessions).mockRejectedValue(new ApiError(401, "unauthorized"));
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(paired);
		const runner = startOtherHost(paired, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(snapshot.errorStatus).toBe(401);
			expect(snapshot.config).toBeNull();
			expect(runner.config).toBeNull();
			expect(getSessions).toHaveBeenCalledTimes(1);
			expect(connectToHost).toHaveBeenCalledTimes(1);
		} finally { runner.stop(); }
	});

	// #8369: the connection is handed back before its endpoint refresh finishes,
	// so a late fallback to the kept password cannot change the config in use.
	it("connects again with the kept password after a late credential repair", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const { ApiError, getSessions, getNotifications } = await import("./api");
		const endpoint = { kind: "lan" as const, host: config.host, port: 3011, secure: false };
		let repair!: (repaired: boolean) => void;
		const refused = { ...config, password: "aod_refused" };
		vi.mocked(connectToHost)
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint, config: refused, credentialRepair: new Promise<boolean>((done) => { repair = done; }) })
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint, config });
		vi.mocked(getSessions).mockImplementation(async (c: ServerConfig) => {
			if (c.password === refused.password) throw new ApiError(401, "unauthorized");
			return { projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} };
		});
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(host);
		const runner = startOtherHost(host, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			expect(runner.config).toBeNull();
			repair(true);
			await vi.waitFor(() => expect(snapshot.connection).toBe("open"));
			expect(runner.config).toBe(config);
			expect(connectToHost).toHaveBeenCalledTimes(2);
		} finally { runner.stop(); }
	});

	it("hides a cached bearer until a returning host has passed identity verification", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const { getSessions, getNotifications } = await import("./api");
		let finishConnect!: (result: Awaited<ReturnType<typeof connectToHost>>) => void;
		vi.mocked(connectToHost).mockImplementation(() => new Promise((resolve) => { finishConnect = resolve; }));
		vi.mocked(getSessions).mockResolvedValue({ projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} });
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot: HostSnapshot = { ...emptyHostSnapshot(host), config, connection: "open" };
		const runner = startOtherHost(host, snapshot, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			const pending = runner.refresh();
			expect(snapshot.config).toBeNull();
			finishConnect({ ok: true, hostId: host.id, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config });
			await pending;
			expect(snapshot.connection).toBe("open");
		} finally { runner.stop(); }
	});

	it("moves a nonselected host from tunnel back to LAN without interrupting a working poll", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const { connectToHost } = await import("./connectRuntime");
		const { findHost } = await import("./hosts");
		const { getSessions, getNotifications } = await import("./api");
		const tunnel = { kind: "tunnel" as const, host: "host-b.tunnel.test", port: 443, secure: true };
		const lan = { kind: "lan" as const, host: "host-b.lan.test", port: 3011, secure: false };
		const paired = { ...host, endpoints: [lan, tunnel] };
		const tunnelConfig = { ...config, host: tunnel.host, httpPort: "443", secure: true, endpointKind: "tunnel" as const };
		const lanConfig = { ...config, host: lan.host, endpointKind: "lan" as const };
		vi.mocked(findHost).mockResolvedValue(paired);
		vi.mocked(connectToHost)
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: tunnel, config: tunnelConfig })
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: lan, config: lanConfig });
		const answer = { projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} };
		let finishOldPoll!: (value: typeof answer) => void;
		vi.mocked(getSessions)
			.mockResolvedValueOnce(answer)
			.mockImplementationOnce(() => new Promise((resolve) => { finishOldPoll = resolve; }))
			.mockResolvedValue(answer);
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(paired);
		const runner = startOtherHost(paired, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			expect(snapshot.config).toBe(tunnelConfig);
			await vi.advanceTimersByTimeAsync(60_001);
			expect(connectToHost).toHaveBeenCalledTimes(2);
			// A better verified route to a machine that is answering: it stays
			// connected rather than reading as connecting until the new route's poll.
			expect(snapshot.connection).toBe("open");
			expect(snapshot.loading).toBe(false);
			finishOldPoll(answer);
			await vi.advanceTimersByTimeAsync(1);
			expect(snapshot.config).toBe(lanConfig);
			expect(snapshot.connection).toBe("open");
			expect(getSessions).toHaveBeenCalledWith(lanConfig, "all");
		} finally { runner.stop(); }
	});

	it("acts on a late credential repair from an upgrade race that found the same connection", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const { connectToHost } = await import("./connectRuntime");
		const { findHost } = await import("./hosts");
		const { getSessions, getNotifications } = await import("./api");
		const tunnel = { kind: "tunnel" as const, host: "host-b.tunnel.test", port: 443, secure: true };
		const lan = { kind: "lan" as const, host: "host-b.lan.test", port: 3011, secure: false };
		const paired = { ...host, endpoints: [lan, tunnel] };
		const tunnelConfig = { ...config, host: tunnel.host, httpPort: "443", secure: true, endpointKind: "tunnel" as const };
		const repairedConfig = { ...tunnelConfig, password: "kept-password" };
		let repair!: (repaired: boolean) => void;
		vi.mocked(findHost).mockResolvedValue(paired);
		vi.mocked(connectToHost)
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: tunnel, config: tunnelConfig })
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: tunnel, config: { ...tunnelConfig }, credentialRepair: new Promise<boolean>((done) => { repair = done; }) })
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: tunnel, config: repairedConfig });
		vi.mocked(getSessions).mockResolvedValue({ projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} });
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(paired);
		const runner = startOtherHost(paired, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			await vi.advanceTimersByTimeAsync(60_001);
			expect(connectToHost).toHaveBeenCalledTimes(2);
			expect(runner.config).toBe(tunnelConfig);
			repair(true);
			await vi.advanceTimersByTimeAsync(1);
			expect(connectToHost).toHaveBeenCalledTimes(3);
			expect(runner.config).toBe(repairedConfig);
		} finally { runner.stop(); }
	});

	it("acts on a late credential repair from an upgrade race whose connection a refused poll dropped", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const { connectToHost } = await import("./connectRuntime");
		const { findHost } = await import("./hosts");
		const { ApiError, getSessions, getNotifications } = await import("./api");
		const tunnel = { kind: "tunnel" as const, host: "host-b.tunnel.test", port: 443, secure: true };
		const lan = { kind: "lan" as const, host: "host-b.lan.test", port: 3011, secure: false };
		const paired = { ...host, endpoints: [lan, tunnel] };
		const tunnelConfig = { ...config, host: tunnel.host, httpPort: "443", secure: true, endpointKind: "tunnel" as const };
		const repairedConfig = { ...tunnelConfig, password: "kept-password" };
		const answer = { projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} };
		let finishRace!: (result: unknown) => void;
		let repair!: (repaired: boolean) => void;
		vi.mocked(findHost).mockResolvedValue(paired);
		vi.mocked(connectToHost)
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: tunnel, config: tunnelConfig })
			.mockImplementationOnce(() => new Promise((resolve) => { finishRace = resolve as (result: unknown) => void; }))
			.mockResolvedValueOnce({ ok: true, hostId: host.id, endpoint: tunnel, config: repairedConfig });
		vi.mocked(getSessions).mockImplementation(async (c: ServerConfig) => {
			if (c === tunnelConfig && vi.mocked(connectToHost).mock.calls.length >= 2) throw new ApiError(401, "unauthorized");
			return answer;
		});
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		const { emptyHostSnapshot, startOtherHost } = await import("./otherHosts");
		let snapshot = emptyHostSnapshot(paired);
		const runner = startOtherHost(paired, undefined, (patch) => { snapshot = { ...snapshot, ...patch }; });
		try {
			await runner.refresh();
			await vi.advanceTimersByTimeAsync(60_001);
			expect(connectToHost).toHaveBeenCalledTimes(2);
			// The poll during the race is refused and drops the connection.
			await runner.refresh();
			expect(runner.config).toBeNull();
			finishRace({ ok: true, hostId: host.id, endpoint: tunnel, config: { ...tunnelConfig }, credentialRepair: new Promise<boolean>((done) => { repair = done; }) });
			await vi.advanceTimersByTimeAsync(1);
			repair(true);
			await vi.advanceTimersByTimeAsync(1);
			expect(connectToHost).toHaveBeenCalledTimes(3);
			expect(runner.config).toBe(repairedConfig);
		} finally { runner.stop(); }
	});

	it("adopts a verified open primary without racing its identity again", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const { getSessions, getNotifications } = await import("./api");
		const otherHosts = await import("./otherHosts") as typeof import("./otherHosts") & {
			startVerifiedOtherHost?: typeof import("./otherHosts")["startOtherHost"];
		};
		expect(otherHosts.startVerifiedOtherHost).toBeTypeOf("function");
		if (!otherHosts.startVerifiedOtherHost) return;

		vi.mocked(getSessions).mockResolvedValue({ projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} });
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
		let snapshot: HostSnapshot = { ...otherHosts.emptyHostSnapshot(host), config, connection: "open", loading: false };
		const runner = otherHosts.startVerifiedOtherHost(host, snapshot, (patch) => { snapshot = { ...snapshot, ...patch }; });
		expect(runner).not.toBeNull();
		try {
			await runner!.refresh();
			expect(connectToHost).not.toHaveBeenCalled();
			expect(getSessions).toHaveBeenCalledWith(config, "all");
			expect(snapshot.connection).toBe("open");
		} finally { runner?.stop(); }
	});

	it("refuses to adopt a verified snapshot whose config belongs to another host", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const otherHosts = await import("./otherHosts") as typeof import("./otherHosts") & {
			startVerifiedOtherHost?: typeof import("./otherHosts")["startOtherHost"];
		};
		expect(otherHosts.startVerifiedOtherHost).toBeTypeOf("function");
		if (!otherHosts.startVerifiedOtherHost) return;

		const wrong: HostSnapshot = {
			...otherHosts.emptyHostSnapshot(host),
			config: { ...config, hostId: "different-host" },
			connection: "open",
			loading: false,
		};
		expect(otherHosts.startVerifiedOtherHost(host, wrong, vi.fn())).toBeNull();
		expect(connectToHost).not.toHaveBeenCalled();
	});

	it("ignores a verified runner's in-flight result after ownership stops", async () => {
		const { getSessions } = await import("./api");
		const otherHosts = await import("./otherHosts") as typeof import("./otherHosts") & {
			startVerifiedOtherHost?: typeof import("./otherHosts")["startOtherHost"];
		};
		expect(otherHosts.startVerifiedOtherHost).toBeTypeOf("function");
		if (!otherHosts.startVerifiedOtherHost) return;

		let finish!: (value: Awaited<ReturnType<typeof getSessions>>) => void;
		vi.mocked(getSessions).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
		const publish = vi.fn();
		const runner = otherHosts.startVerifiedOtherHost(
			host,
			{ ...otherHosts.emptyHostSnapshot(host), config, connection: "open", loading: false },
			publish,
		)!;
		const pending = runner.refresh();
		runner.stop();
		finish({ projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} });
		await pending;
		expect(publish).not.toHaveBeenCalled();
	});
});

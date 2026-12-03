import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "./config";
import type { SavedBoard } from "./boardSnapshot";
import type { Host } from "./hosts";
import { connectedSpawnHosts } from "./hostRoute";
import { createConnectionWaiters } from "./machineConnection";
import { emptyHostSnapshot, useOtherHosts, type HostSnapshot, type VerifiedHostSnapshot } from "./otherHosts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("./api", () => ({
	ApiError: class ApiError extends Error { constructor(public status: number) { super(String(status)); } },
	getSessions: vi.fn(),
	getNotifications: vi.fn(),
}));
vi.mock("./connectRuntime", () => ({ connectToHost: vi.fn() }));
vi.mock("./hosts", () => ({ findHost: vi.fn() }));
vi.mock("./config", () => ({ isConfigured: (config: ServerConfig) => Boolean(config.host), hostMachineIdentity: (hostId: string) => `host.${hostId}` }));
vi.mock("./pollInterval", () => ({ pollIntervalFor: () => 60_000 }));

type HandoffResult = ReturnType<typeof useOtherHosts> & {
	claimPrimary?: (hostId: string) => VerifiedHostSnapshot | null;
	adoptPrimary?: (snapshot: HostSnapshot) => boolean;
};

const hostA = { id: "a", name: "A", platform: "darwin", endpoints: [], token: "a", lastConnected: 0 } satisfies Host;
const hostB = { id: "b", name: "B", platform: "linux", endpoints: [], token: "b", lastConnected: 0 } satisfies Host;
const hostC = { id: "c", name: "C", platform: "linux", endpoints: [], token: "c", lastConnected: 0 } satisfies Host;
const hosts = [hostA, hostB, hostC];
const configA = { hostId: "a", host: "a.test", httpPort: "3011", muxPort: "14801", password: "a" } satisfies ServerConfig;
const configB = { hostId: "b", host: "b.test", httpPort: "3011", muxPort: "14801", password: "b" } satisfies ServerConfig;
const configC = { hostId: "c", host: "c.test", httpPort: "3011", muxPort: "14801", password: "c" } satisfies ServerConfig;
const configs = { a: configA, b: configB, c: configC };

let current!: HandoffResult;

// The phone's saved boards, by machine: what the store hands useOtherHosts.
const savedBoards = new Map<string, SavedBoard>();
const boards = {
	load: vi.fn(async (machine: string) => savedBoards.get(machine) ?? null),
	save: vi.fn((board: Omit<SavedBoard, "v">) => { savedBoards.set(board.machine, { v: 1, ...board }); }),
};

// Actions waiting for a machine's route, shared with the selected machine's
// store so a wait follows its machine across a change of owner.
let sharedWaiters = createConnectionWaiters();
function Harness(props: { selectedHostId: string; appActive: boolean; hosts?: Host[] }) {
	current = useOtherHosts(props.hosts ?? hosts, props.selectedHostId, props.appActive, boards, sharedWaiters);
	return null;
}

function openSnapshot(host: Host, config: ServerConfig): VerifiedHostSnapshot {
	return { ...emptyHostSnapshot(host), config, connection: "open", loading: false };
}

function callsFor(mock: ReturnType<typeof vi.fn>, hostId: string): number {
	return mock.mock.calls.filter(([requested]) => requested === hostId).length;
}

async function renderHarness(selectedHostId = "a") {
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(<Harness selectedHostId={selectedHostId} appActive />);
		await Promise.resolve();
		await Promise.resolve();
	});
	return renderer;
}

describe("other host ownership handoff", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		savedBoards.clear();
		const { connectToHost } = await import("./connectRuntime");
		const { getSessions, getNotifications } = await import("./api");
		vi.mocked(connectToHost).mockImplementation(async (hostId) => {
			const config = configs[hostId as keyof typeof configs];
			return { ok: true, hostId, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config };
		});
		vi.mocked(getSessions).mockResolvedValue({ projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} });
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
	});

	afterEach(() => vi.useRealTimers());

	it.each(["endpoint", "token"] as const)("re-verifies only the secondary host whose %s changes", async (field) => {
		const { connectToHost } = await import("./connectRuntime");
		const renderer = await renderHarness();
		try {
			const updatedHost = field === "token" ? { ...hostB, token: "rotated" } : {
				...hostB, endpoints: [{ kind: "lan" as const, host: "new-b.test", port: 3011, secure: false }],
			};
			const updatedConfig = { ...configB, host: field === "endpoint" ? "new-b.test" : configB.host, password: updatedHost.token };
			vi.mocked(connectToHost).mockImplementation(async (hostId) => ({
				ok: true, hostId, endpoint: { kind: "lan", host: updatedConfig.host, port: 3011, secure: false },
				config: hostId === "b" ? updatedConfig : configC,
			}));
			await act(async () => { renderer.update(<Harness selectedHostId="a" appActive hosts={[hostA, updatedHost, hostC]} />); });
			expect(current.configForHost("b")).toEqual(updatedConfig);
			expect(current.snapshots.b.connection).toBe("open");
			expect(current.configForHost("c")).toBe(configC);
			expect(callsFor(vi.mocked(connectToHost), "b")).toBe(2);
			expect(callsFor(vi.mocked(connectToHost), "c")).toBe(1);
		} finally { act(() => renderer.unmount()); }
	});

	// A route verified by the identity race is usable before the machine's first
	// poll answers, as the selected machine's is: an action waits for no more.
	it("hands a waiting action the verified route before the first poll answers", async () => {
		const { getSessions } = await import("./api");
		vi.mocked(getSessions).mockImplementation((config) => config.hostId === "b" ? new Promise(() => {}) : Promise.resolve({ projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} }));
		const renderer = await renderHarness();
		try {
			expect(current.snapshots.b.config).toBe(configB);
			expect(current.snapshots.b.connection).not.toBe("open");
			let ready: ServerConfig | undefined;
			await act(async () => {
				void current.waitForConnection("b").then((config) => { ready = config; });
				await Promise.resolve();
			});
			expect(ready).toBe(configB);
		} finally {
			act(() => renderer.unmount());
		}
	});

	it("keeps verified runners when only a name, appearance, or recency changes", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const renderer = await renderHarness();
		try {
			const renamed = { ...hostB, name: "Studio", appearance: { symbol: "laptop" as const }, lastConnected: 100 };
			await act(async () => { renderer.update(<Harness selectedHostId="a" appActive hosts={[hostA, renamed, hostC]} />); });
			expect(current.snapshots.b.name).toBe("Studio");
			expect(current.configForHost("b")).toBe(configB);
			expect(callsFor(vi.mocked(connectToHost), "b")).toBe(1);
		} finally { act(() => renderer.unmount()); }
	});

	it("recovers an auth-stopped secondary runner when its saved token is corrected", async () => {
		const { getSessions, ApiError } = await import("./api");
		const { connectToHost } = await import("./connectRuntime");
		const renderer = await renderHarness();
		try {
			vi.mocked(getSessions).mockRejectedValueOnce(new ApiError(401, "Unauthorized"));
			await act(async () => { await current.refreshHost("b"); });
			expect(current.configForHost("b")).toBeNull();
			const corrected = { ...configB, password: "corrected" };
			vi.mocked(connectToHost).mockResolvedValueOnce({ ok: true, hostId: "b", endpoint: { kind: "lan", host: configB.host, port: 3011, secure: false }, config: corrected });
			await act(async () => { renderer.update(<Harness selectedHostId="a" appActive hosts={[hostA, { ...hostB, token: "corrected" }, hostC]} />); });
			expect(current.snapshots.b.connection).toBe("open");
			expect(current.configForHost("b")).toBe(corrected);
			expect(current.configForHost("c")).toBe(configC);
		} finally { act(() => renderer.unmount()); }
	});

	it("shares untouched worker rows across repeated polls and notification-only updates", async () => {
		const { getSessions, getNotifications } = await import("./api");
		const rows = ["First", "Second"].map((displayName, index) => ({
			id: String(index), displayName, projectId: "project", status: "idle", mode: "chat" as const,
			branch: null, issueId: null, issueTitle: null, userPrompt: null, summary: null,
			createdAt: "2026-10-09T00:00:00Z", lastActivityAt: "2026-10-09T00:00:00Z",
		}));
		vi.mocked(getSessions).mockImplementation(async () => ({ projects: [], sessions: structuredClone(rows), orchestrators: [], orchestratorId: null, stats: {} }));
		const renderer = await renderHarness();
		try {
			const first = current.snapshots.b.sessions;
			const otherHost = current.snapshots.c.sessions;
			vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 3, nextCursor: undefined });
			await act(async () => { await current.refreshHost("b"); });
			expect(current.snapshots.b.notificationsUnread).toBe(3);
			expect(current.snapshots.b.sessions).toBe(first);
			rows[1].displayName = "Changed";
			await act(async () => { await current.refreshHost("b"); });
			expect(current.snapshots.b.sessions[0]).toBe(first[0]);
			expect(current.snapshots.b.sessions[1].displayName).toBe("Changed");
			expect(current.snapshots.c.sessions).toBe(otherHost);
		} finally { act(() => renderer.unmount()); }
	});

	it("keeps A, B, and C open through an immediate A to B to A switch", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const renderer = await renderHarness();
		try {
			expect(current.claimPrimary).toBeTypeOf("function");
			expect(current.adoptPrimary).toBeTypeOf("function");
			if (!current.claimPrimary || !current.adoptPrimary) return;

			const claimed: { b: VerifiedHostSnapshot | null } = { b: null };
			await act(async () => {
				claimed.b = current.claimPrimary!("b");
				expect(current.adoptPrimary!(openSnapshot(hostA, configA))).toBe(true);
				renderer.update(<Harness selectedHostId="b" appActive />);
				await Promise.resolve();
			});
			expect(claimed.b?.config).toBe(configB);
			expect(current.snapshots.a.connection).toBe("open");
			expect(current.snapshots.b.connection).toBe("open");
			expect(current.snapshots.c.connection).toBe("open");

			await act(async () => {
				const incomingA = current.claimPrimary!("a");
				expect(incomingA?.config).toBe(configA);
				expect(current.adoptPrimary!(claimed.b!)).toBe(true);
				renderer.update(<Harness selectedHostId="a" appActive />);
				await Promise.resolve();
			});

			expect(current.snapshots.a.connection).toBe("open");
			expect(current.snapshots.b.connection).toBe("open");
			expect(current.snapshots.c.connection).toBe("open");
			expect(callsFor(vi.mocked(connectToHost), "a")).toBe(0);
			expect(callsFor(vi.mocked(connectToHost), "b")).toBe(1);
			expect(callsFor(vi.mocked(connectToHost), "c")).toBe(1);
		} finally {
			act(() => renderer.unmount());
		}
	});

	it("drops verified background credentials while inactive and re-verifies on resume", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const renderer = await renderHarness();
		try {
			expect(current.snapshots.b.config).toBe(configB);
			expect(current.snapshots.c.config).toBe(configC);

			await act(async () => {
				renderer.update(<Harness selectedHostId="a" appActive={false} />);
				await Promise.resolve();
			});
			// The credentials go; the machines stay connected (not loading, not
			// offline) until the check on return says otherwise, and retained rows
			// are marked suspended until the first post-resume poll answers.
			const suspended = { config: null, reach: { phase: "connected", attempting: false }, connection: "connecting", loading: false, rowsState: "suspended" };
			expect(current.snapshots.b).toMatchObject(suspended);
			expect(current.snapshots.c).toMatchObject(suspended);

			await act(async () => {
				renderer.update(<Harness selectedHostId="a" appActive />);
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(current.snapshots.b.connection).toBe("open");
			expect(current.snapshots.b.rowsState).toBe("live");
			expect(current.snapshots.c.connection).toBe("open");
			expect(current.snapshots.c.rowsState).toBe("live");
			expect(callsFor(vi.mocked(connectToHost), "b")).toBe(2);
			expect(callsFor(vi.mocked(connectToHost), "c")).toBe(2);
		} finally {
			act(() => renderer.unmount());
		}
	});

	it("removes only an adopted host that genuinely fails its poll", async () => {
		const { getSessions } = await import("./api");
		const renderer = await renderHarness();
		try {
			expect(current.claimPrimary).toBeTypeOf("function");
			expect(current.adoptPrimary).toBeTypeOf("function");
			if (!current.claimPrimary || !current.adoptPrimary) return;

			vi.mocked(getSessions).mockImplementation(async (candidate) => {
				if (candidate.hostId === "a") throw new Error("network lost");
				return { projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} };
			});
			await act(async () => {
				const incomingB = current.claimPrimary!("b");
				expect(incomingB?.config).toBe(configB);
				expect(current.adoptPrimary!(openSnapshot(hostA, configA))).toBe(true);
				renderer.update(<Harness selectedHostId="b" appActive />);
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(current.snapshots.a).toMatchObject({ connection: "closed", config: null });
			expect(current.snapshots.b.connection).toBe("open");
			expect(current.snapshots.c.connection).toBe("open");
			expect(connectedSpawnHosts(Object.values(current.snapshots)).map((item) => item.id)).toEqual(["b", "c"]);
		} finally {
			act(() => renderer.unmount());
		}
	});
});

function worker(id: string, displayName: string) {
	return {
		id, displayName, projectId: "project", status: "idle", mode: "chat" as const,
		branch: null, issueId: null, issueTitle: null, userPrompt: null, summary: null,
		createdAt: "2026-11-27T00:00:00Z", lastActivityAt: "2026-11-27T00:00:00Z",
	};
}

function savedBoard(hostId: string, savedAt: number, overrides: Partial<SavedBoard> = {}): SavedBoard {
	return {
		v: 1, machine: `host.${hostId}`, savedAt,
		sessions: [worker(`${hostId}-1`, `Saved on ${hostId}`)],
		orchestrators: [], projects: [{ id: "project", name: "Project" }], archive: null, stats: {}, notificationsUnread: 2,
		...overrides,
	};
}

describe("other machines' saved boards", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		savedBoards.clear();
		const { connectToHost } = await import("./connectRuntime");
		const { getSessions, getNotifications } = await import("./api");
		vi.mocked(connectToHost).mockImplementation(async (hostId) => {
			const config = configs[hostId as keyof typeof configs];
			return { ok: true, hostId, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config };
		});
		vi.mocked(getSessions).mockImplementation(async (config) => ({
			projects: [{ id: "project", name: "Project" }], sessions: [worker(`${config.hostId}-live`, `Live on ${config.hostId}`)], orchestrators: [], orchestratorId: null, stats: {},
		}));
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 1, nextCursor: undefined });
	});

	it("shows an unreachable machine's last board at launch, aged by when it was saved", async () => {
		const { connectToHost } = await import("./connectRuntime");
		vi.mocked(connectToHost).mockImplementation(async (hostId) => {
			if (hostId === "b") return { ok: false, reason: "none-reachable" };
			const config = configs[hostId as keyof typeof configs];
			return { ok: true, hostId, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config };
		});
		const savedAt = Date.now() - 10 * 60_000;
		savedBoards.set("host.b", savedBoard("b", savedAt));
		const renderer = await renderHarness();
		try {
			await act(async () => { await Promise.resolve(); });
			expect(current.snapshots.b).toMatchObject({
				connection: "closed",
				config: null,
				lastSyncAt: savedAt,
				rowsState: "saved",
				projects: [{ id: "project", name: "Project" }],
				projectsKnown: true,
				notificationsUnread: 2,
			});
			expect(current.snapshots.b.sessions.map((row) => row.id)).toEqual(["b-1"]);
			expect(boards.load).toHaveBeenCalledWith("host.b");
			// The selected machine's board is the store's to restore, not this hook's.
			expect(boards.load).not.toHaveBeenCalledWith("host.a");
		} finally { act(() => renderer.unmount()); }
	});

	it("never lays a saved board over a live one that answered first", async () => {
		let release!: () => void;
		boards.load.mockImplementationOnce(async (machine: string) => {
			await new Promise<void>((resolve) => { release = resolve; });
			return savedBoards.get(machine) ?? null;
		});
		savedBoards.set("host.b", savedBoard("b", Date.now() - 60_000));
		const renderer = await renderHarness();
		try {
			await act(async () => { await Promise.resolve(); });
			expect(current.snapshots.b.sessions.map((row) => row.id)).toEqual(["b-live"]);
			await act(async () => { release(); await Promise.resolve(); await Promise.resolve(); });
			expect(current.snapshots.b.sessions.map((row) => row.id)).toEqual(["b-live"]);
			expect(current.snapshots.b.connection).toBe("open");
		} finally { act(() => renderer.unmount()); }
	});

	it("saves each other machine's board after it answers, with its unread count", async () => {
		const renderer = await renderHarness();
		try {
			await act(async () => { await Promise.resolve(); });
			for (const hostId of ["b", "c"]) {
				expect(savedBoards.get(`host.${hostId}`)).toMatchObject({
					machine: `host.${hostId}`,
					sessions: [{ id: `${hostId}-live` }],
					projects: [{ id: "project", name: "Project" }],
					notificationsUnread: 1,
				});
				expect(savedBoards.get(`host.${hostId}`)?.savedAt).toBe(current.snapshots[hostId].lastSyncAt);
			}
			expect(savedBoards.has("host.a")).toBe(false);
		} finally { act(() => renderer.unmount()); }
	});

	it("keeps a restored project list when the first poll's /projects fails", async () => {
		const { getSessions } = await import("./api");
		vi.mocked(getSessions).mockImplementation(async (config) => ({
			projects: null, sessions: [worker(`${config.hostId}-live`, "Live")], orchestrators: [], orchestratorId: null, stats: {},
		}));
		let release!: () => void;
		const { connectToHost } = await import("./connectRuntime");
		vi.mocked(connectToHost).mockImplementation(async (hostId) => {
			// The saved board is read before the machine answers.
			if (hostId === "b") await new Promise<void>((resolve) => { release = resolve; });
			const config = configs[hostId as keyof typeof configs];
			return { ok: true, hostId, endpoint: { kind: "lan", host: config.host, port: 3011, secure: false }, config };
		});
		savedBoards.set("host.b", savedBoard("b", Date.now() - 60_000));
		const renderer = await renderHarness();
		try {
			await act(async () => { await Promise.resolve(); });
			expect(current.snapshots.b.sessions.map((row) => row.id)).toEqual(["b-1"]);
			await act(async () => { release(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
			expect(current.snapshots.b.sessions.map((row) => row.id)).toEqual(["b-live"]);
			expect(current.snapshots.b).toMatchObject({ projects: [{ id: "project", name: "Project" }], projectsKnown: true });
			expect(savedBoards.get("host.b")?.projects).toEqual([{ id: "project", name: "Project" }]);
		} finally { act(() => renderer.unmount()); }
	});

	it("keeps the saved project list when the board loads after a first poll whose /projects failed", async () => {
		const { getSessions } = await import("./api");
		let projects: Array<{ id: string; name: string }> | null = null;
		vi.mocked(getSessions).mockImplementation(async (config) => ({
			projects, sessions: [worker(`${config.hostId}-live`, "Live")], orchestrators: [], orchestratorId: null, stats: {},
		}));
		let release!: () => void;
		boards.load.mockImplementation(async (machine: string) => {
			const saved = savedBoards.get(machine) ?? null;
			if (machine === "host.b") await new Promise<void>((resolve) => { release = resolve; });
			return saved;
		});
		savedBoards.set("host.b", savedBoard("b", Date.now() - 60_000));
		const renderer = await renderHarness();
		try {
			await act(async () => { await Promise.resolve(); });
			// The live poll answered first, with no project list.
			expect(current.snapshots.b.sessions.map((row) => row.id)).toEqual(["b-live"]);
			expect(current.snapshots.b.projectsKnown).toBe(false);
			await act(async () => { release(); await Promise.resolve(); await Promise.resolve(); });
			// The live rows stay; only the list the poll could not send comes from the saved board.
			expect(current.snapshots.b.sessions.map((row) => row.id)).toEqual(["b-live"]);
			expect(current.snapshots.b).toMatchObject({ projects: [{ id: "project", name: "Project" }], projectsKnown: true });
			expect(savedBoards.get("host.b")).toMatchObject({ sessions: [{ id: "b-live" }], projects: [{ id: "project", name: "Project" }] });

			// A list the machine does send, even an empty one, is what it has.
			projects = [];
			await act(async () => { await current.refreshHost("b"); });
			expect(current.snapshots.b).toMatchObject({ projects: [], projectsKnown: true });
			expect(savedBoards.get("host.b")?.projects).toEqual([]);
		} finally {
			boards.load.mockImplementation(async (machine: string) => savedBoards.get(machine) ?? null);
			act(() => renderer.unmount());
		}
	});

	it("does not bring back a machine removed while its saved board was loading", async () => {
		let release!: () => void;
		boards.load.mockImplementationOnce(async (machine: string) => {
			await new Promise<void>((resolve) => { release = resolve; });
			return savedBoards.get(machine) ?? null;
		});
		const { connectToHost } = await import("./connectRuntime");
		vi.mocked(connectToHost).mockResolvedValue({ ok: false, reason: "none-reachable" });
		savedBoards.set("host.b", savedBoard("b", Date.now() - 60_000));
		const renderer = await renderHarness();
		try {
			await act(async () => {
				renderer.update(<Harness selectedHostId="a" appActive hosts={[hostA, hostC]} />);
				await Promise.resolve();
			});
			await act(async () => { release(); await Promise.resolve(); await Promise.resolve(); });
			expect(current.snapshots.b).toBeUndefined();
		} finally { act(() => renderer.unmount()); }
	});
});

// A wait belongs to its machine, not to whichever part of the app polls it:
// the selected machine's store and the other machines' runners share the
// waits, so one survives the machine changing owner, and only a machine
// that goes away (forgotten) fails it. Before, a wait stayed pending until
// its 60 s cap when its runner was stopped or its machine was promoted.
describe("a wait for a machine's route when the machine changes owner", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		sharedWaiters = createConnectionWaiters();
		const { getSessions, getNotifications } = await import("./api");
		vi.mocked(getSessions).mockResolvedValue({ projects: [], sessions: [], orchestrators: [], orchestratorId: null, stats: {} });
		vi.mocked(getNotifications).mockResolvedValue({ notifications: [], unreadCount: 0, nextCursor: undefined });
	});
	const settledState = (wait: Promise<unknown>) => {
		const state = { settled: "pending" as "pending" | "resolved" | "rejected", value: undefined as unknown };
		wait.then((value) => { state.settled = "resolved"; state.value = value; }, (error) => { state.settled = "rejected"; state.value = error; });
		return state;
	};

	it("fails a wait at once when its machine is forgotten", async () => {
		const { connectToHost } = await import("./connectRuntime");
		vi.mocked(connectToHost).mockImplementation(() => new Promise(() => {}));
		const renderer = await renderHarness();
		try {
			const wait = settledState(current.waitForConnection("b"));
			await act(async () => {
				renderer.update(<Harness selectedHostId="a" appActive hosts={[hostA, hostC]} />);
				await Promise.resolve();
			});
			expect(wait.settled).toBe("rejected");
		} finally { act(() => renderer.unmount()); }
	});

	it("keeps a wait when its machine becomes the selected one, for the selected machine's check to settle", async () => {
		const { connectToHost } = await import("./connectRuntime");
		vi.mocked(connectToHost).mockImplementation(() => new Promise(() => {}));
		const renderer = await renderHarness();
		try {
			const wait = settledState(current.waitForConnection("b"));
			await act(async () => {
				renderer.update(<Harness selectedHostId="b" appActive />);
				await Promise.resolve();
			});
			expect(wait.settled).toBe("pending");
			// The selected machine's check verifies the route.
			await act(async () => { sharedWaiters.resolve("b", configB); await Promise.resolve(); });
			expect(wait).toMatchObject({ settled: "resolved", value: configB });
		} finally { act(() => renderer.unmount()); }
	});

	it("lets the machine's own runner settle a wait made while it was the selected one", async () => {
		const { connectToHost } = await import("./connectRuntime");
		const connected = deferredConnect();
		vi.mocked(connectToHost).mockImplementation((hostId) => hostId === "a" ? connected.promise : new Promise(() => {}));
		const renderer = await renderHarness("a");
		try {
			// An action on A waits while A is the selected machine.
			const wait = settledState(sharedWaiters.wait("a", () => new Error("timed out")));
			// B is promoted; A gets a runner of its own.
			await act(async () => {
				renderer.update(<Harness selectedHostId="b" appActive />);
				await Promise.resolve();
			});
			expect(wait.settled).toBe("pending");
			await act(async () => {
				connected.resolve({ ok: true, hostId: "a", endpoint: { kind: "lan", host: configA.host, port: 3011, secure: false }, config: configA });
				for (let i = 0; i < 5; i++) await Promise.resolve();
			});
			expect(wait).toMatchObject({ settled: "resolved", value: configA });
		} finally { act(() => renderer.unmount()); }
	});
});

function deferredConnect() {
	let resolve!: (value: never) => void;
	const promise = new Promise<never>((done) => { resolve = done; });
	return { promise, resolve: resolve as (value: unknown) => void };
}

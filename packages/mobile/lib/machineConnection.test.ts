import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "./config";
import { createConnectionWaiters, MachineUnreachableError, nextReach, reachConnection, reachIsLoading, reachStatus, UNKNOWN_REACH, type MachineReach, type ReachEvent } from "./machineConnection";

const route = { hostId: "a", host: "192.168.1.20", httpPort: "3011", muxPort: "3011", password: "secret" } as ServerConfig;
const run = (events: ReachEvent[], from: MachineReach = UNKNOWN_REACH) => events.reduce(nextReach, from);

describe("a machine's reach", () => {
	it("is loading only until its first attempt settles", () => {
		expect(reachIsLoading(UNKNOWN_REACH)).toBe(true);
		expect(reachIsLoading(run(["attempt"]))).toBe(true);
		expect(reachIsLoading(run(["attempt", "routed"]))).toBe(true);
		expect(reachIsLoading(run(["attempt", "unanswered"]))).toBe(false);
		expect(reachIsLoading(run(["attempt", "routed", "answered"]))).toBe(false);
	});

	it("stays offline through every retry", () => {
		const offline = run(["attempt", "unanswered"]);
		const retrying = run(["attempt"], offline);
		expect(retrying).toEqual({ phase: "offline", attempting: true });
		expect(reachIsLoading(retrying)).toBe(false);
		expect(reachConnection(retrying, null)).toBe("closed");
		expect(run(["unanswered", "attempt", "unanswered", "attempt"], offline).phase).toBe("offline");
		expect(run(["routed", "answered"], retrying).phase).toBe("connected");
	});

	// Leaving the app drops the verified route (it is checked again on return),
	// but the machine is still the connected machine it was.
	it("stays connected through leaving the app and the check on return", () => {
		const connected = run(["attempt", "routed", "answered"]);
		const away = run(["suspend"], connected);
		expect(away.phase).toBe("connected");
		expect(reachConnection(away, null)).toBe("connecting");
		const checking = run(["attempt"], away);
		expect(reachIsLoading(checking)).toBe(false);
		expect(reachStatus({ reach: checking, connection: reachConnection(checking, null) })).toBe("open");
		expect(reachConnection(run(["routed"], checking), route)).toBe("open");
		expect(run(["unanswered"], checking).phase).toBe("offline");
	});

	it("knows nothing again for another machine or pairing", () => {
		expect(run(["attempt", "routed", "answered", "reset"])).toEqual(UNKNOWN_REACH);
	});

	it("keeps the same object when nothing changes, so renders keyed on it stay put", () => {
		const offline = run(["attempt", "unanswered"]);
		expect(nextReach(offline, "unanswered")).toBe(offline);
		expect(nextReach(offline, "suspend")).toBe(offline);
	});

	it("reads a host without a reach (Orchestrator Cloud) by its own connection", () => {
		expect(reachStatus({ connection: "open" })).toBe("open");
	});
});

describe("connection waiters", () => {
	afterEach(() => vi.useRealTimers());

	it("hands every waiter the verified route once it is found", async () => {
		const waiters = createConnectionWaiters();
		const first = waiters.wait("a", () => new Error("late"));
		const second = waiters.wait("a", () => new Error("late"));
		expect(waiters.has("a")).toBe(true);
		waiters.resolve("a", route);
		await expect(Promise.all([first, second])).resolves.toEqual([route, route]);
		expect(waiters.has("a")).toBe(false);
	});

	it("fails waiters when the attempt settles without a route, and leaves other machines' alone", async () => {
		const waiters = createConnectionWaiters();
		const a = waiters.wait("a", () => new Error("late"));
		const b = waiters.wait("b", () => new Error("late"));
		waiters.reject("a", new MachineUnreachableError("Mac mini"));
		await expect(a).rejects.toThrow("Couldn't reach Mac mini.");
		expect(waiters.has("b")).toBe(true);
		waiters.resolve("b", route);
		await expect(b).resolves.toBe(route);
	});

	it("never outlives its limit", async () => {
		vi.useFakeTimers();
		const waiters = createConnectionWaiters(1_000);
		const waiting = waiters.wait("a", () => new MachineUnreachableError());
		const failed = expect(waiting).rejects.toThrow("Couldn't reach your machine.");
		await vi.advanceTimersByTimeAsync(1_000);
		await failed;
		expect(waiters.has("a")).toBe(false);
	});
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { apiRequest, restoreSession } from "./api";
import { fetchAdvertisedEndpoints } from "./connectRuntime";
import { LANE_LIMIT } from "./requestLanes";
import { UnreachableError } from "./connectionError";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

// A send made right after returning to the app went out while the open chat
// fetched everything it shows at once (model lists for every agent, the
// workspace, accounts, the board: ~21 requests). React Native's native HTTP
// stack holds at most a few requests per host at a time (OkHttp's default is
// 5) and queues the rest, and the 12 s request timeout ran from the moment the
// request was made, queue included. On a slow link the message waited behind
// the whole burst and was cancelled before it reached the machine: "Couldn't
// reach your machine", although the machine was there.
// Each test has its own machine: the lanes are shared by the whole module.
let config: { host: string; httpPort: string; muxPort: string; password: string };
let machines = 0;
const ROUND_TRIP_MS = 2_500;
// The native stack the platform's lane cap is sized to (requestLaneLimit.ts is
// the iOS one under vitest; Android's OkHttp runs 5 and its cap is 5 too).
const NATIVE_PER_HOST = LANE_LIMIT;

let started: string[];
function nativeStackFetch() {
	const hosts = new Map<string, { active: number; waiting: Array<() => void> }>();
	const host = (url: string) => {
		const key = new URL(url).host;
		if (!hosts.has(key)) hosts.set(key, { active: 0, waiting: [] });
		return hosts.get(key)!;
	};
	const slot = (pool: { active: number; waiting: Array<() => void> }) => new Promise<void>((resolve) => {
		if (pool.active < NATIVE_PER_HOST) { pool.active++; resolve(); } else pool.waiting.push(() => { pool.active++; resolve(); });
	});
	return vi.fn(async (url: string, init?: RequestInit) => {
		const pool = host(url);
		const release = () => { pool.active--; pool.waiting.shift()?.(); };
		await slot(pool);
		started.push(`${init?.method ?? "GET"} ${new URL(url).pathname}${new URL(url).search}`);
		try {
			await new Promise<void>((resolve, reject) => {
				// A Setup runs on for minutes; everything else answers in a round trip.
				const timer = url.endsWith("/restore") ? undefined : setTimeout(resolve, ROUND_TRIP_MS);
				init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
			});
			return new Response(url.endsWith("/identity") ? JSON.stringify({ hostId: "h1" }) : "{}", { status: 200 });
		} finally {
			release();
		}
	});
}

const burst = [
	"/api/v1/sessions/s1/conversation", "/api/v1/sessions/s1/interface-transition", "/api/v1/agents", "/api/v1/settings",
	...["codex", "opencode", "droid", "pi", "kimi", "qwen"].map((agent) => `/api/v1/agents/${agent}/models`),
	"/api/v1/sessions/s1/workspace/manifest", "/api/v1/sessions/s1/fork-options", "/api/v1/sessions/s1/preview",
	"/api/v1/devices", "/api/v1/agents/accounts", "/api/v1/agents/accounts/sessions/s1", "/api/v1/sessions",
	"/api/v1/orchestrators", "/api/v1/projects", "/api/v1/notifications", "/api/v1/telemetry/identity",
];

beforeEach(() => {
	vi.useFakeTimers(); started = []; vi.stubGlobal("fetch", nativeStackFetch());
	config = { host: `ao${++machines}.test`, httpPort: "3011", muxPort: "3011", password: "secret" };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("sends a message ahead of the chat's background requests instead of timing out behind them", async () => {
	const reads = burst.map((path) => apiRequest(config, path).then(() => "ok", (error: unknown) => error));
	let sent: unknown;
	void apiRequest(config, "/api/v1/sessions/s1/conversation/messages", { method: "POST", body: "{}" })
		.then(() => { sent = "delivered"; }, (error: unknown) => { sent = error; });

	await vi.advanceTimersByTimeAsync(ROUND_TRIP_MS);
	// It went out at once, beside the reads already out, not after the burst.
	expect(sent).toBe("delivered");
	expect(started.indexOf("POST /api/v1/sessions/s1/conversation/messages")).toBeLessThan(NATIVE_PER_HOST);

	// The background reads all finish too: none of them times out in the queue.
	await vi.advanceTimersByTimeAsync(20_000);
	expect((await Promise.all(reads)).filter((result) => result instanceof UnreachableError)).toEqual([]);
});

it("does not start a queued request the caller has given up on", async () => {
	const reads = burst.slice(0, 8).map((path) => apiRequest(config, path).catch(() => undefined));
	const controller = new AbortController();
	let failure: unknown;
	void apiRequest(config, "/api/v1/sessions/s1/preview?late=1", { signal: controller.signal }).catch((error) => { failure = error; });
	await vi.advanceTimersByTimeAsync(10);
	controller.abort();
	await vi.advanceTimersByTimeAsync(20_000);
	await Promise.all(reads);
	expect(failure).toMatchObject({ name: "AbortError" });
	expect(started.some((line) => line.includes("late=1"))).toBe(false);
});

it("keeps requests to different machines apart", async () => {
	const other = { ...config, host: `other${machines}.test` };
	burst.forEach((path) => void apiRequest(config, path).catch(() => undefined));
	let answered = false;
	void apiRequest(other, "/api/v1/sessions").then(() => { answered = true; });
	await vi.advanceTimersByTimeAsync(ROUND_TRIP_MS);
	expect(answered).toBe(true);
	await vi.advanceTimersByTimeAsync(20_000);
});

// The chat's viewing heartbeat and the phone's device announcement are POSTs
// too, made as the chat opens; counted as actions, they took the slot kept for
// the message, and it waited a round trip behind them.
it("keeps the free slot from housekeeping posts", async () => {
	// The reads fill every slot but the one kept for an action.
	for (const path of burst.slice(0, LANE_LIMIT - 1)) void apiRequest(config, path).catch(() => undefined);
	void apiRequest(config, "/api/v1/sessions/s1/chat-view", { method: "POST", body: "{}" }, undefined, { priority: "background" }).catch(() => undefined);
	let sent = false;
	void apiRequest(config, "/api/v1/sessions/s1/conversation/messages", { method: "POST", body: "{}" }).then(() => { sent = true; });
	await vi.advanceTimersByTimeAsync(ROUND_TRIP_MS);
	expect(sent).toBe(true);
	expect(started.indexOf("POST /api/v1/sessions/s1/chat-view")).toBeGreaterThan(started.indexOf("POST /api/v1/sessions/s1/conversation/messages"));
	await vi.advanceTimersByTimeAsync(20_000);
});

// The reconnect's own requests (identity probes, the endpoint refresh, the
// device-token exchange) go to the native stack directly, beside the queue.
// Uncounted, they filled the connections the queue thought were free, and the
// message waited in the native queue again, a round trip behind.
it("counts the reconnect's own requests, so the send still goes out at once", async () => {
	const refreshes = [fetchAdvertisedEndpoints(config).catch(() => []), fetchAdvertisedEndpoints(config).catch(() => [])];
	for (const path of burst) void apiRequest(config, path).catch(() => undefined);
	let sent = false;
	void apiRequest(config, "/api/v1/sessions/s1/conversation/messages", { method: "POST", body: "{}" }).then(() => { sent = true; });
	await vi.advanceTimersByTimeAsync(ROUND_TRIP_MS);
	expect(sent).toBe(true);
	await vi.advanceTimersByTimeAsync(30_000);
	await Promise.all(refreshes);
});

// A Setup holds a native connection for its whole run, outside the queue. Not
// counted, the queue let its full limit out beside two of them, more than the
// native stack runs, and the message waited in the native queue again.
it("sends a message at once after a return while Setups are running", async () => {
	void restoreSession(config, "a").catch(() => undefined);
	void restoreSession(config, "b").catch(() => undefined);
	await vi.advanceTimersByTimeAsync(0);
	for (const path of burst) void apiRequest(config, path).catch(() => undefined);
	let sent = false;
	void apiRequest(config, "/api/v1/sessions/s1/conversation/messages", { method: "POST", body: "{}" }).then(() => { sent = true; });
	await vi.advanceTimersByTimeAsync(ROUND_TRIP_MS);
	expect(sent).toBe(true);
	await vi.advanceTimersByTimeAsync(30_000);
});

// As many Setups as the native stack runs, all at once: let out together they
// held every native connection, so reads, a message and the Setups' own
// liveness checks waited in the native queue with their deadlines running,
// and the checks' timeouts cancelled Setups whose machine was there all along.
// The lane lets out only so many long requests that one read and one action
// still get a connection; the rest wait, without a deadline running.
it("keeps a connection for reads and a message while as many Setups as the native stack runs are started", async () => {
	const setups = Array.from({ length: NATIVE_PER_HOST }, (_, i) => restoreSession(config, `s${i}`).then(() => "done", (error: unknown) => error));
	await vi.advanceTimersByTimeAsync(0);
	const reads = burst.slice(0, 4).map((path) => apiRequest(config, path).then(() => "ok", (error: unknown) => error));
	let sent: unknown;
	void apiRequest(config, "/api/v1/sessions/s1/conversation/messages", { method: "POST", body: "{}" })
		.then(() => { sent = "delivered"; }, (error: unknown) => { sent = error; });
	await vi.advanceTimersByTimeAsync(ROUND_TRIP_MS);
	expect(sent).toBe("delivered");
	await vi.advanceTimersByTimeAsync(60_000);
	expect((await Promise.all(reads)).every((result) => result === "ok")).toBe(true);
	// Their machine answered every check: no Setup was given up on.
	let settled = 0;
	for (const setup of setups) void setup.then(() => { settled++; });
	await vi.advanceTimersByTimeAsync(0);
	expect(settled).toBe(0);
});

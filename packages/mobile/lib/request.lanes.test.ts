import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LANE_LIMIT, laneKey, requestLanes } from "./requestLanes";
import { isTimeoutError, request, SendTooLateError } from "./request";

// request() is the one way the app reaches the network, and it is where the
// per-host lanes (requestLanes.ts) apply: a request waits for a slot in its
// host's lane before it goes out, its deadline runs from then, a user action
// keeps one slot to itself, and some requests go around the queue.
let host = 0;
let base: string;
let started: string[];
let answers: Map<string, () => void>;
const send = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
	const path = new URL(String(input)).pathname;
	started.push(`${init?.method ?? "GET"} ${path}`);
	return new Promise<Response>((resolve, reject) => {
		answers.set(path, () => resolve(new Response("{}")));
		init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
	});
});
const read = (path: string, options: Parameters<typeof request>[1] = {}) => request(`${base}${path}`, { fetch: send, ...options });

beforeEach(() => {
	vi.useFakeTimers();
	started = []; answers = new Map(); send.mockClear();
	base = `http://lanes${++host}.test:3011`;
});
afterEach(() => { vi.useRealTimers(); });

/** Fills every slot reads may take, leaving the one kept for an action. */
function fillReads(): Promise<unknown>[] {
	return Array.from({ length: LANE_LIMIT - 1 }, (_, i) => read(`/r${i}`).catch((error: unknown) => error));
}

it("reserves Send and lets each queued preview yield once to a newer read", async () => {
	const pending = fillReads();
	pending.push(read("/preview1", { lanePriority: "prefetch" }), read("/preview2", { lanePriority: "prefetch" }));
	pending.push(read("/conversation"), read("/page"), read("/send", { method: "POST" }));
	await vi.advanceTimersByTimeAsync(0);
	expect(started.at(-1)).toBe("POST /send");
	answers.get("/send")!();
	answers.get("/r0")!();
	await vi.advanceTimersByTimeAsync(0);
	for (const path of ["/conversation", "/preview1", "/page", "/preview2"]) {
		expect(started.at(-1)).toBe(`GET ${path}`);
		answers.get(path)!();
		await vi.advanceTimersByTimeAsync(0);
	}
	for (let i = 1; i < LANE_LIMIT - 1; i++) answers.get(`/r${i}`)!();
	await Promise.all(pending);
});

it("holds a read beyond the lane until a slot frees, and runs its deadline from then", async () => {
	const out = fillReads();
	let waited: unknown;
	void read("/queued", { timeoutMs: 1_000 }).then(() => { waited = "answered"; }, (error: unknown) => { waited = error; });
	await vi.advanceTimersByTimeAsync(5_000);
	// Longer than its own deadline, but it never went out: not timed out.
	expect(started).not.toContain("GET /queued");
	expect(waited).toBeUndefined();
	answers.get("/r0")!();
	await vi.advanceTimersByTimeAsync(0);
	expect(started).toContain("GET /queued");
	answers.get("/queued")!();
	await vi.advanceTimersByTimeAsync(0);
	expect(waited).toBe("answered");
	// A read that went out at once still has its own deadline, from then.
	await vi.advanceTimersByTimeAsync(15_000);
	expect(isTimeoutError(await out[1])).toBe(true);
});

it("sends a user action at once while reads fill the lane", async () => {
	fillReads();
	void read("/more-reads");
	void request(`${base}/messages`, { fetch: send, method: "POST", body: "{}" });
	await vi.advanceTimersByTimeAsync(0);
	expect(started).toContain("POST /messages");
	expect(started).not.toContain("GET /more-reads");
});

it("treats a background POST as a read, so it leaves the action's slot alone", async () => {
	fillReads();
	void request(`${base}/chat-view`, { fetch: send, method: "POST", body: "{}", lanePriority: "background" });
	await vi.advanceTimersByTimeAsync(0);
	expect(started).not.toContain("POST /chat-view");
});

it("never sends a request whose time to go out passed while it waited, and frees its slot", async () => {
	fillReads();
	const late = read("/late", { sendBy: Date.now() + 1_000 }).catch((error: unknown) => error);
	void read("/next");
	await vi.advanceTimersByTimeAsync(2_000);
	answers.get("/r0")!();
	await vi.advanceTimersByTimeAsync(0);
	expect(await late).toBeInstanceOf(SendTooLateError);
	expect(started).not.toContain("GET /late");
	expect(started).toContain("GET /next");
});

it("never sends a request whose caller gave up while it waited", async () => {
	fillReads();
	const controller = new AbortController();
	let failure: unknown;
	void read("/abandoned", { signal: controller.signal }).catch((error: unknown) => { failure = error; });
	controller.abort();
	await vi.advanceTimersByTimeAsync(0);
	expect(failure).toMatchObject({ name: "AbortError" });
	answers.get("/r0")!();
	await vi.advanceTimersByTimeAsync(0);
	expect(started).not.toContain("GET /abandoned");
});

it("sends an immediate request at once, counted in the lane", async () => {
	fillReads();
	void request(`${base}/identity`, { fetch: send, lanePriority: "immediate" });
	await vi.advanceTimersByTimeAsync(0);
	expect(started).toContain("GET /identity");
	// Counted: with it out, even an action now waits for a slot.
	void request(`${base}/messages`, { fetch: send, method: "POST", body: "{}" });
	await vi.advanceTimersByTimeAsync(0);
	expect(started).not.toContain("POST /messages");
});

it("leaves a stream outside the lanes", async () => {
	fillReads();
	void request(`${base}/events`, { fetch: send, lanes: false });
	// A stream stays out of them by default: it would hold a slot while it runs.
	void request(`${base}/stream`, { fetch: send, stream: true });
	await vi.advanceTimersByTimeAsync(0);
	expect(started).toContain("GET /events");
	expect(started).toContain("GET /stream");
});

it("tells its caller when the request goes out", async () => {
	fillReads();
	const dispatched = vi.fn();
	void read("/queued", { onDispatch: dispatched });
	await vi.advanceTimersByTimeAsync(0);
	expect(dispatched).not.toHaveBeenCalled();
	answers.get("/r0")!();
	await vi.advanceTimersByTimeAsync(0);
	expect(dispatched).toHaveBeenCalledOnce();
});

it("never sends a request whose caller gave up just as it got its slot", async () => {
	// The slot is handed over synchronously when another request ends; the
	// queued request only resumes a microtask later, so a cancel can land in
	// between, after the lane stopped listening and before the request did.
	const holds = Array.from({ length: LANE_LIMIT - 1 }, () => requestLanes.hold(laneKey(base)));
	const controller = new AbortController();
	let failure: unknown;
	void read("/granted-then-cancelled", { signal: controller.signal }).catch((error: unknown) => { failure = error; });
	await vi.advanceTimersByTimeAsync(0);
	holds[0]();
	controller.abort();
	await vi.advanceTimersByTimeAsync(0);
	expect(failure).toMatchObject({ name: "AbortError" });
	expect(started).not.toContain("GET /granted-then-cancelled");
	// Its slot went back: another read gets it.
	void read("/next");
	await vi.advanceTimersByTimeAsync(0);
	expect(started).toContain("GET /next");
	holds.slice(1).forEach((release) => release());
});

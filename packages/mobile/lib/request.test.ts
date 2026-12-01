import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isAbortError, request, requestBuffered, requestJson, TimeoutError, withDeadline } from "./request";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Settles only when its signal aborts, as a real fetch does. */
const unanswered = () => vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
	init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
}));

async function outcome<T>(promise: Promise<T>, advance: number) {
	let result: { value?: T; error?: unknown } | undefined;
	void promise.then((value) => { result = { value }; }, (error) => { result = { error }; });
	await vi.advanceTimersByTimeAsync(advance);
	return result;
}

it("gives up on a request that is never answered, by default after 15 s", async () => {
	vi.stubGlobal("fetch", unanswered());
	expect(await outcome(request("https://example.test/a"), 14_999)).toBeUndefined();
	const result = await outcome(request("https://example.test/a"), 15_000);
	expect(result?.error).toBeInstanceOf(TimeoutError);
});

it("releases the caller even when the native request ignores the abort", async () => {
	vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
	const result = await outcome(request("https://example.test/a", { timeoutMs: 1_000 }), 1_000);
	expect(result?.error).toBeInstanceOf(TimeoutError);
});

it("counts reading the answer against the same deadline", async () => {
	vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) })));
	const result = await outcome(requestJson("https://example.test/a", { timeoutMs: 2_000 }), 2_000);
	expect(result?.error).toBeInstanceOf(TimeoutError);
});

it("stops when its caller cancels, as a cancellation rather than a timeout", async () => {
	const fetch = unanswered();
	vi.stubGlobal("fetch", fetch);
	const controller = new AbortController();
	const pending = outcome(request("https://example.test/a", { signal: controller.signal }), 10);
	controller.abort();
	const result = await pending;
	expect(isAbortError(result?.error)).toBe(true);
	expect(result?.error).not.toBeInstanceOf(TimeoutError);
	expect((fetch.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(true);
});

it("refuses to start after its caller already cancelled", async () => {
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	const controller = new AbortController();
	controller.abort();
	await expect(request("https://example.test/a", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
	expect(fetch).not.toHaveBeenCalled();
});

it("passes the answer and the request's own init through", async () => {
	const fetch = vi.fn(async () => ({ ok: false, status: 400, text: async () => '{"error":"invalid_grant"}' }));
	vi.stubGlobal("fetch", fetch);
	await expect(requestJson("https://example.test/a", { method: "POST", body: "x" })).resolves.toEqual({ ok: false, status: 400, body: { error: "invalid_grant" } });
	expect(fetch).toHaveBeenCalledWith("https://example.test/a", expect.objectContaining({ method: "POST", body: "x", signal: expect.any(AbortSignal) }));
});

// The deadline covers reaching the server; a stream's body then runs as long as its caller wants it.
it("keeps a streamed answer tied to its caller after the headers arrive", async () => {
	const fetch = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200 }));
	const controller = new AbortController();
	await request("https://example.test/events", { signal: controller.signal, timeoutMs: 1_000, stream: true, fetch: fetch as unknown as typeof globalThis.fetch });
	const sent = (fetch.mock.calls[0]?.[1] as RequestInit).signal!;
	await vi.advanceTimersByTimeAsync(5_000);
	expect(sent.aborted).toBe(false);
	controller.abort();
	expect(sent.aborted).toBe(true);
});

it("lets a network failure through as itself", async () => {
	vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Network request failed"); }));
	await expect(request("https://example.test/a")).rejects.toThrow(TypeError);
});

it("bounds work that is not a request of ours", async () => {
	const result = await outcome(withDeadline(new Promise(() => {}), 5_000, "Push token"), 5_000);
	expect(result?.error).toBeInstanceOf(TimeoutError);
	expect((result?.error as Error).message).toBe("Push token timed out");
	await expect(withDeadline(Promise.resolve("token"), 5_000)).resolves.toBe("token");
});

// A fetch-shaped call (coding-agent sign-in) reads its answer later: buffered,
// the read is inside the deadline, and what comes back reads as a Response.
it("reads a buffered answer inside the deadline", async () => {
	vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, statusText: "OK", headers: new Headers(), text: () => new Promise(() => {}) })));
	const stalled = await outcome(requestBuffered("https://example.test/token", { timeoutMs: 2_000 }), 2_000);
	expect(stalled?.error).toBeInstanceOf(TimeoutError);
	vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 400, statusText: "Bad Request", headers: new Headers(), text: async () => '{"error":"invalid"}' })));
	const answer = await requestBuffered("https://example.test/token");
	expect(answer.status).toBe(400);
	await expect(answer.json()).resolves.toEqual({ error: "invalid" });
});

// A finite request lets go of its caller's signal once it is over: one signal
// reused for many reads (an artifact's pages) collects nothing.
it("lets go of its caller's signal once a finite request is over", async () => {
	const fetch = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => "{}" }));
	const controller = new AbortController();
	const remove = vi.spyOn(controller.signal, "removeEventListener");
	await requestJson("https://example.test/a", { signal: controller.signal, fetch: fetch as unknown as typeof globalThis.fetch });
	const sent = (fetch.mock.calls[0]?.[1] as RequestInit).signal!;
	expect(remove.mock.calls.filter(([type]) => type === "abort")).toHaveLength(2);
	controller.abort();
	expect(sent.aborted).toBe(false);
});

// The caller was released (deadline or cancel); an answer that comes after is
// not read, so nothing the read does (a refusal's plan sheet) happens late.
it("does not read an answer that comes after its caller was released", async () => {
	let answer!: (response: unknown) => void;
	const cancelBody = vi.fn(async () => {});
	vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => { answer = resolve; })));
	const read = vi.fn(async () => "read");
	const result = await outcome(request("https://example.test/a", { timeoutMs: 1_000 }, read), 1_000);
	expect(result?.error).toBeInstanceOf(TimeoutError);
	answer({ ok: false, status: 403, body: { cancel: cancelBody }, text: async () => "" });
	await vi.advanceTimersByTimeAsync(0);
	expect(read).not.toHaveBeenCalled();
	expect(cancelBody).toHaveBeenCalledOnce();
});

// Only an accepted stream keeps the tie: one that failed to open lets go.
it("lets go of its caller's signal when a stream fails to open", async () => {
	const controller = new AbortController();
	const remove = vi.spyOn(controller.signal, "removeEventListener");
	const fetch = vi.fn(async () => { throw new TypeError("Network request failed"); });
	await expect(request("https://example.test/events", { signal: controller.signal, stream: true, fetch: fetch as unknown as typeof globalThis.fetch })).rejects.toThrow(TypeError);
	expect(remove.mock.calls.filter(([type]) => type === "abort")).toHaveLength(2);
});

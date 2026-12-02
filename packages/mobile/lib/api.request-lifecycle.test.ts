import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, apiRequest, getSessions, restoreSession, SETUP_LIVENESS_INTERVAL_MS, SETUP_LIVENESS_MISSES } from "./api";
import { UnreachableError } from "./connectionError";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

const config = { host: "ao.test", httpPort: "3011", muxPort: "3011", password: "secret" };
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("fetch", vi.fn()); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function stalledResponse(status = 200) {
	return new Response(new ReadableStream({ start() {} }), { status });
}

it("bounds a successful response whose headers arrive but body stalls", async () => {
	vi.mocked(fetch).mockResolvedValue(stalledResponse());
	let failure: unknown;
	void apiRequest(config, "/api/v1/sessions", undefined, 100).catch((error) => { failure = error; });
	await vi.advanceTimersByTimeAsync(100);
	expect(failure).toBeInstanceOf(UnreachableError);
	expect(failure).toMatchObject({ reason: "timeout" });
});

it("retains a known auth status even when its error body stalls", async () => {
	vi.mocked(fetch).mockResolvedValue(stalledResponse(401));
	let failure: unknown;
	void apiRequest(config, "/api/v1/sessions", undefined, 100).catch((error) => { failure = error; });
	await vi.advanceTimersByTimeAsync(100);
	expect(failure).toBeInstanceOf(ApiError);
	expect(failure).toMatchObject({ status: 401 });
});

it("cancels a pending body read when the caller leaves the host", async () => {
	vi.mocked(fetch).mockResolvedValue(stalledResponse());
	const controller = new AbortController();
	let failure: unknown;
	void apiRequest(config, "/api/v1/sessions", { signal: controller.signal }).catch((error) => { failure = error; });
	await vi.advanceTimersByTimeAsync(1);
	controller.abort();
	await vi.advanceTimersByTimeAsync(1);
	expect(failure).toMatchObject({ name: "AbortError" });
});

it("does not send a request when the caller has already cancelled", async () => {
	const controller = new AbortController();
	controller.abort();
	vi.mocked(fetch).mockResolvedValue(new Response("{}"));
	await expect(apiRequest(config, "/api/v1/sessions", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
	expect(fetch).not.toHaveBeenCalled();
});

it("keeps the daemon error envelope and clears completed request timers", async () => {
	vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ message: "Denied", code: "unauthorized", requestId: "req-1" }), { status: 401 }));
	await expect(apiRequest(config, "/api/v1/sessions")).rejects.toMatchObject({ status: 401, detail: "Denied", code: "unauthorized", requestId: "req-1" });
	expect(vi.getTimerCount()).toBe(0);
});

it("keeps the daemon's error ID, and only a valid one", async () => {
	vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ message: "could not create the worktree", code: "WORKSPACE_CREATE_FAILED", requestId: "req-1", errorId: "1418000121" }), { status: 409 }));
	await expect(apiRequest(config, "/api/v1/sessions")).rejects.toMatchObject({ status: 409, code: "WORKSPACE_CREATE_FAILED", requestId: "req-1", errorId: "1418000121" });

	// An older daemon sends none; a value that is not an ID is dropped.
	for (const body of [{ message: "x", code: "X" }, { message: "x", code: "X", errorId: "not-an-id" }, { message: "x", code: "X", errorId: 1418000121 }]) {
		vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(body), { status: 409 }));
		const failure = await apiRequest(config, "/api/v1/sessions").catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ApiError);
		expect((failure as ApiError).errorId).toBeUndefined();
	}
});

it("does not fan out board requests after the sessions body is cancelled", async () => {
	vi.mocked(fetch).mockImplementation(async (_url, init) => {
		if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
		return stalledResponse();
	});
	const controller = new AbortController();
	let failure: unknown;
	// Third argument scopes every request in this board load to one lifecycle.
	void getSessions(config, "all", { signal: controller.signal }).catch((error) => { failure = error; });
	await vi.advanceTimersByTimeAsync(1);
	controller.abort();
	await vi.advanceTimersByTimeAsync(1);
	expect(failure).toMatchObject({ name: "AbortError" });
	expect(fetch).toHaveBeenCalledTimes(1);
});

// Setup requests wait as long as the daemon does, but only while the machine
// answers its liveness check: a Mac that went to sleep ends the request as
// unreachable within seconds, through the request layer's own cancel, and is
// reported as a timeout rather than as the caller leaving.
it("ends a Setup request as unreachable once the machine stops answering", async () => {
	vi.mocked(fetch).mockImplementation(((url: string, init?: RequestInit) => {
		if (String(url).endsWith("/api/v1/identity")) return Promise.reject(new TypeError("Network request failed"));
		return new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
		});
	}) as typeof fetch);
	let failure: unknown = "pending";
	void restoreSession({ ...config, hostId: "h1" }, "s1").catch((error) => { failure = error; });
	await vi.advanceTimersByTimeAsync(SETUP_LIVENESS_INTERVAL_MS * SETUP_LIVENESS_MISSES + 1_000);
	expect(failure).toBeInstanceOf(UnreachableError);
	expect(failure).toMatchObject({ reason: "timeout" });
});

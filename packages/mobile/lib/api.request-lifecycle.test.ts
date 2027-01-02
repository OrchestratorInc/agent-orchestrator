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

it("discards a late unchanged Worker page after a newer poll loses access", async () => {
	const cfg = { ...config };
	const headers = { ETag: '"workers"' };
	const page = { sessions: [{ id: "private" }], archived: { total: 2 } };
	const unchanged = () => new Response(null, { status: 304, headers });
	let release!: (response: Response) => void;
	const pending = new Promise<Response>((resolve) => { release = resolve; });
	const responses = [Response.json(page, { headers }), unchanged(), pending, new Response(null, { status: 403 }), Response.json({ ...page, sessions: [] })];
	const validators: (string | null)[] = [];
	vi.mocked(fetch).mockImplementation(async (url, init) => {
		if (!String(url).includes("/sessions?")) return Response.json({});
		validators.push(new Headers(init?.headers).get("If-None-Match"));
		return responses.shift()!;
	});
	await getSessions(cfg);
	expect(await getSessions(cfg)).toMatchObject({ sessions: [{ id: "private" }], archive: { total: 2 } });
	const older = getSessions(cfg);
	await vi.advanceTimersByTimeAsync(1);
	await expect(getSessions(cfg)).rejects.toMatchObject({ status: 403 });
	release(unchanged());
	await expect(older).rejects.toMatchObject({ name: "AbortError" });
	expect((await getSessions(cfg)).sessions).toEqual([]);
	expect(validators).toEqual([null, headers.ETag, headers.ETag, headers.ETag, null]);
});

it("rejects a board whose project list completes after the pairing changes", async () => {
	const cfg = { ...config };
	const started = Promise.withResolvers<void>();
	const projects = Promise.withResolvers<Response>();
	vi.mocked(fetch).mockImplementation(async (url) => {
		if (String(url).endsWith("/projects")) {
			started.resolve();
			return projects.promise;
		}
		if (String(url).endsWith("/orchestrators")) return Response.json({ sessions: [] });
		return Response.json({ sessions: [{ id: "previous" }], archived: { total: 0 } });
	});
	const board = getSessions(cfg);
	await started.promise;
	cfg.password = "replacement";
	projects.resolve(Response.json({ projects: [{ id: "previous", name: "Old project" }] }));
	await expect(board).rejects.toMatchObject({ name: "AbortError" });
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

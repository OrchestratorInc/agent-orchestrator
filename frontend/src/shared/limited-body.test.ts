// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithIdleTimeout, readLimitedBody } from "./limited-body";

afterEach(() => vi.useRealTimers());

describe("readLimitedBody", () => {
	it("reads a body within the limit", async () => {
		await expect(readLimitedBody(new Response(new Uint8Array([1, 2, 3])), 10)).resolves.toEqual(new Uint8Array([1, 2, 3]));
	});

	it("refuses a declared or streamed body past the limit", async () => {
		await expect(readLimitedBody(new Response(new Uint8Array(4), { headers: { "content-length": "99" } }), 10)).rejects.toThrow("too large");
		let pulled = 0;
		const endless = new ReadableStream<Uint8Array>({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(4)); } });
		await expect(readLimitedBody(new Response(endless), 10)).rejects.toThrow("too large");
		expect(pulled).toBeLessThan(10);
	});

	it("closes a body whose declared size is past the limit", async () => {
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({ cancel });
		await expect(readLimitedBody(new Response(body, { headers: { "content-length": "99" } }), 10)).rejects.toThrow("too large");
		expect(cancel).toHaveBeenCalled();
	});

		it("gives up on a body that stops arriving", async () => {
		vi.useFakeTimers();
		const cancel = vi.fn();
		const stuck = new ReadableStream<Uint8Array>({
			start(controller) { controller.enqueue(new Uint8Array([1])); },
			cancel,
		});
		const read = readLimitedBody(new Response(stuck), 10, { idleMs: 1000 });
		const settled = expect(read).rejects.toThrow("stopped downloading");
		await vi.advanceTimersByTimeAsync(1001);
		await settled;
		expect(cancel).toHaveBeenCalled();
	});
});

describe("fetchWithIdleTimeout", () => {
	it("passes a signal and returns the answer", async () => {
		const fetcher = vi.fn(async () => new Response("ok"));
		await expect((await fetchWithIdleTimeout(fetcher, "https://x.test/", { cache: "no-store" })).text()).resolves.toBe("ok");
		expect(fetcher).toHaveBeenCalledWith("https://x.test/", expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) }));
	});

	it("gives up when no answer starts in time", async () => {
		vi.useFakeTimers();
		const fetcher = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
			init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
		});
		const answer = fetchWithIdleTimeout(fetcher, "https://x.test/", {}, 1000);
		const settled = expect(answer).rejects.toThrow("stopped downloading");
		await vi.advanceTimersByTimeAsync(1001);
		await settled;
	});

	it("follows the caller's own abort", async () => {
		const outer = new AbortController();
		const fetcher = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
			init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
		});
		const answer = fetchWithIdleTimeout(fetcher, "https://x.test/", { signal: outer.signal });
		outer.abort();
		await expect(answer).rejects.toThrow("aborted");
	});
});

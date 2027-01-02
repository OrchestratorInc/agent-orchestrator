import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { evictArtifactFramesForArtifact, evictArtifactFramesForCloud, evictArtifactFramesForHost } from "./artifact-frame-cache";
import { invalidatePaints, readPaint, refreshPaint } from "./chat-artifact-paints";

const owner = { sessionId: "session", path: "report.html", cloud: true };
const bitmap = () => ({ width: 640, height: 512, close: vi.fn() });
const bytes = async () => new Uint8Array([1]);

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("createImageBitmap", vi.fn(async () => bitmap()));
});

afterEach(() => {
	invalidatePaints(() => true);
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("coalesces requests and keeps the last decoded frame until replacement succeeds", async () => {
	const load = vi.fn(bytes);
	await Promise.all([refreshPaint("a", owner, Infinity, load), refreshPaint("a", owner, Infinity, load)]);
	expect(load).toHaveBeenCalledTimes(1);
	const first = readPaint("a") as ImageBitmap;
	expect(first).toBeDefined();
	await refreshPaint("a", owner, Infinity, async () => null);
	expect(readPaint("a")).toBe(first);
	let finish!: (value: ReturnType<typeof bitmap>) => void;
	const decoding = new Promise<ReturnType<typeof bitmap>>((resolve) => { finish = resolve; });
	vi.stubGlobal("createImageBitmap", () => decoding);
	const pending = refreshPaint("a", owner, Infinity, bytes);
	await vi.advanceTimersByTimeAsync(0);
	expect(readPaint("a")).toBe(first);
	const next = bitmap();
	finish(next);
	await pending;
	expect(readPaint("a")).toBe(next);
	expect(first.close).toHaveBeenCalledOnce();
	await refreshPaint("a", owner, Infinity, async () => "denied");
	expect(readPaint("a")).toBe("denied");
	expect(next.close).toHaveBeenCalledOnce();
});

it("discards late results after deletion or sign-out without disturbing a different host", async () => {
	await refreshPaint("remote", { ...owner, cloud: false, hostId: "other" }, Infinity, bytes);
	const late = bitmap();
	let finish!: () => void;
	const decoding = new Promise<ReturnType<typeof bitmap>>((resolve) => { finish = () => resolve(late); });
	vi.mocked(createImageBitmap).mockReturnValueOnce(decoding as unknown as Promise<ImageBitmap>);
	const pending = refreshPaint("a", owner, Infinity, bytes);
	await vi.advanceTimersByTimeAsync(0);
	evictArtifactFramesForArtifact(owner.sessionId, owner.path);
	finish();
	await pending;
	expect(late.close).toHaveBeenCalledOnce();
	expect(readPaint("a")).toBeUndefined();
	await refreshPaint("a", owner, Infinity, bytes);
	evictArtifactFramesForCloud();
	expect(readPaint("a")).toBeUndefined();
	expect(readPaint("remote")).toBeDefined();
	evictArtifactFramesForHost("other");
	expect(readPaint("remote")).toBeUndefined();
});

it("closes evicted bitmaps and expires them no later than their grant", async () => {
	await refreshPaint("first", owner, Infinity, bytes);
	const first = readPaint("first") as ImageBitmap;
	for (let i = 0; i < 32; i++) await refreshPaint(String(i), owner, Date.now() + 100, bytes);
	expect(first.close).toHaveBeenCalledOnce();
	expect(readPaint("first")).toBeUndefined();
	expect(readPaint("0")).toBeDefined();
	vi.advanceTimersByTime(100);
	expect(readPaint("0")).toBeUndefined();
});

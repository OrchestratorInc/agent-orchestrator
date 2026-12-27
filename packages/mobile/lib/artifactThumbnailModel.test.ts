import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetFrames, frameKey, readFrame, refreshFrame, type Attempt } from "./artifactFrames";
import type { ArtifactsBackend } from "./artifactsBackend";
import { forgetCloudAccountCaches } from "./cloud/accountCaches";
import { cachedThumbnailText, THUMBNAIL_PAGE_WIDTH, thumbnailPageHtml, thumbnailScale } from "./artifactThumbnailModel";

describe("thumbnailScale", () => {
	it("fits the preview page width into the card", () => {
		expect(thumbnailScale(THUMBNAIL_PAGE_WIDTH / 2)).toBe(0.5);
		expect(thumbnailScale(0)).toBe(1);
	});
});

describe("thumbnailPageHtml", () => {
	const rule = "<style>html{overflow:hidden!important}</style>";

	it("hides the scrollbars from the head", () => {
		expect(thumbnailPageHtml("<!doctype html><html><head><title>x</title></head><body>b</body></html>"))
			.toBe(`<!doctype html><html><head>${rule}<title>x</title></head><body>b</body></html>`);
	});

	it("falls back to <html>, then to after the doctype, never before it", () => {
		expect(thumbnailPageHtml('<html lang="en"><body>b</body></html>')).toBe(`<html lang="en">${rule}<body>b</body></html>`);
		expect(thumbnailPageHtml("<!DOCTYPE html><p>b</p>")).toBe(`<!DOCTYPE html>${rule}<p>b</p>`);
		expect(thumbnailPageHtml("<p>b</p>")).toBe(`${rule}<p>b</p>`);
	});
});

describe("cachedThumbnailText", () => {
	it("reads a file version once, keeping a file with nothing to show", async () => {
		const read = vi.fn(async () => undefined);
		expect(await cachedThumbnailText("s|data.bin|t1", read)).toBeUndefined();
		expect(await cachedThumbnailText("s|data.bin|t1", read)).toBeUndefined();
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("reads again after a failed read", async () => {
		const failing = vi.fn(async (): Promise<string | undefined> => { throw new Error("offline"); });
		expect(await cachedThumbnailText("s|notes.md|t1", failing)).toBeUndefined();
		const read = vi.fn(async () => "# Notes");
		expect(await cachedThumbnailText("s|notes.md|t1", read)).toBe("# Notes");
		expect(read).toHaveBeenCalledTimes(1);
	});
});

describe("painted posters", () => {
	const backend = { key: "shared-host" } as ArtifactsBackend;
	const file = { backend, sessionId: "session", path: "report.html" };
	const artifact = { ...file, kind: "html" as const, size: 12, name: "report", updatedAt: "1" };
	const key = frameKey(backend, file.sessionId, artifact, "light 72");
	const image = { __expo_shared_object_id__: 1, bytes: 80000 };

	function start(id = key) {
		let attempt: Attempt | undefined;
		const leave = refreshFrame(id, file, (next) => { attempt = next; });
		return { leave, get current() { return attempt; } };
	}

	afterEach(() => forgetFrames());

	it("returns the old decoded frame synchronously until a live replacement succeeds", () => {
		start().current!.finish(image);
		const first = start();
		const duplicate = start();
		expect(duplicate.current).toBeUndefined();
		const late = first.current!;
		first.leave();
		expect(late.signal.aborted).toBe(true);
		late.finish({ ...image, __expo_shared_object_id__: 2 });
		expect(readFrame(key)).toBe(image);
		duplicate.current!.finish(undefined, { status: 503 });
		expect(readFrame(key)).toBe(image);
		const next = start();
		expect(readFrame(key)).toBe(image);
		next.current!.finish({ ...image, __expo_shared_object_id__: 3 });
		expect(readFrame(key)?.__expo_shared_object_id__).toBe(3);
	});

	it("isolates grants even with the same host key, as well as sessions, paths, versions and appearance", () => {
		start().current!.finish(image);
		for (const other of [
			frameKey({ ...backend }, file.sessionId, artifact, "light 72"),
			frameKey(backend, "other", artifact, "light 72"),
			frameKey(backend, file.sessionId, { ...artifact, path: "other" }, "light 72"),
			frameKey(backend, file.sessionId, { ...artifact, updatedAt: "2" }, "light 72"),
			frameKey(backend, file.sessionId, artifact, "dark 72"),
			frameKey(backend, file.sessionId, artifact, "light 120"),
		]) expect(readFrame(other)).toBeUndefined();
		const pending = start().current!;
		forgetCloudAccountCaches();
		pending.finish(image);
		expect(readFrame(key)).toBeUndefined();
	});

	it("drops refused and deleted frames, including a refusal nested in a Cloud error", () => {
		for (const cause of [{ status: 404 }, { cause: { status: 403 } }, { code: "CLOUD_ARTIFACT_GONE" }]) {
			start().current!.finish(image);
			start().current!.finish(undefined, cause);
			expect(readFrame(key)).toBeUndefined();
		}
	});

	it("limits concurrent work and evicts by decoded bytes and recency", () => {
		const jobs = ["a", "b", "c", "d"].map(start);
		expect(jobs[3].current).toBeUndefined();
		jobs[0].leave();
		expect(jobs[3].current).toBeDefined();
		jobs.forEach((job) => job.leave());
		for (let i = 0; i < 24; i++) start(String(i)).current!.finish(image);
		start("0").leave();
		start("24").current!.finish(image);
		expect(readFrame("1")).toBeUndefined();
		expect(readFrame("0")).toBe(image);
		for (let i = 0; i < 7; i++) start(String(i)).current!.finish({ ...image, bytes: 2 << 20 });
		expect(readFrame("0")).toBeUndefined();
		expect(readFrame("1")).toBeDefined();
	});
});

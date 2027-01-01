import { afterEach, describe, expect, it, vi } from "vitest";
import { beginFrameList, clearAccess, lastFrameKey, prepareFramePage, removeArtifact, retainFrameList, retryFrame, fallbackImageKey, forgetFrames, frameKey, galleryImage, galleryImageLoaded, galleryImageState, watchGalleryImage, readFrame, refreshFrame, trimFrames, type Attempt } from "./artifactFrames";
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

	function start(id = key, options?: Parameters<typeof refreshFrame>[3]) {
		let attempt: Attempt | undefined;
		const receive = (next?: Attempt) => { attempt = next; };
		const leave = refreshFrame(id, file, receive, options);
		return { leave, retry: () => retryFrame(id, receive), get current() { return attempt; } };
	}

	afterEach(() => forgetFrames());

	it("transfers an independent report only after the next gallery verifies its version and grant", () => {
		const grant = {};
		function open(galleryScope = grant) {
			const device = { ...backend, cloud: true, galleryScope };
			const release = retainFrameList(device, file.sessionId);
			const accept = (files = [artifact]) => beginFrameList(device, file.sessionId).accept(files);
			const id = frameKey(device, file.sessionId, artifact, "light");
			const close = () => {
				forgetFrames((entry) => entry.backend === device);
				release();
			};
			function capture() {
				let pending: Attempt | undefined;
				const leave = refreshFrame(id, { ...file, backend: device, galleryAppearance: "light" }, (attempt) => { pending = attempt; });
				return { attempt: pending!, leave };
			}
			return { device, id, accept, close, capture };
		}
		function save(linked = false) {
			const first = open();
			first.accept();
			const tile = first.capture();
			if (linked) tile.attempt.dependOn("icon.png", false);
			tile.attempt.finish(image);
			tile.leave();
			first.close();
			expect(readFrame(first.id)).toBeUndefined();
		}
		save();
		const next = open();
		expect(readFrame(next.id)).toBeUndefined();
		next.accept();
		expect(readFrame(next.id)).toBe(image);
		expect(readFrame(frameKey(next.device, file.sessionId, artifact, "dark"))).toBeUndefined();
		const visible = next.capture();
		const other = open();
		other.accept();
		expect(readFrame(other.id)).toBeUndefined();
		other.close();
		expect(visible.attempt.signal.aborted).toBe(false);
		next.close();
		expect(visible.attempt.signal.aborted).toBe(true);
		visible.leave();
		const renewed = open({});
		renewed.accept();
		expect(readFrame(renewed.id)).toBeUndefined();
		renewed.close();
		save(true);
		const linked = open();
		linked.accept();
		expect(readFrame(linked.id)).toBeUndefined();
		linked.close();
		for (const invalidate of [
			() => beginFrameList(backend, file.sessionId).accept([]),
			() => beginFrameList(backend, file.sessionId).accept([{ ...artifact, size: 20 }]),
			() => clearAccess(backend, file.sessionId),
			() => forgetCloudAccountCaches(),
			() => trimFrames(),
		]) {
			save();
			invalidate();
			const reopened = open();
			reopened.accept();
			expect(readFrame(reopened.id)).toBeUndefined();
			reopened.close();
		}
	});

	it("hands a nearby report to its visible card only while the listed version and access remain valid", async () => {
		vi.useFakeTimers();
		const reads: AbortSignal[] = [];
		const cloud = { ...backend, cloud: true, page: async (_session: string, _path: string, signal: AbortSignal) => {
			reads.push(signal);
			return "report " + reads.length;
		} };
		const id = frameKey(cloud, file.sessionId, artifact, "light 72");
		const release = retainFrameList(cloud, file.sessionId);
		const list = (entry = artifact) => beginFrameList(cloud, file.sessionId).accept([entry]);
		function approach() {
			const cancel = prepareFramePage(id, cloud, file.sessionId, artifact);
			vi.advanceTimersByTime(200);
			return cancel;
		}
		try {
			list();
			approach();
			list({ ...artifact, updatedAt: "2" });
			expect(reads[0].aborted).toBe(true);
			expect(approach()).toBeUndefined();
			list();
			const old = approach();
			clearAccess(cloud, file.sessionId, file.path);
			expect(reads[1].aborted).toBe(true);
			const cancel = approach();
			old?.();
			let current: Attempt | undefined;
			const leave = refreshFrame(id, { ...file, backend: cloud }, (attempt) => { current = attempt; });
			cancel?.();
			expect(await current?.preparedPage).toBe("report 3");
			expect(reads[2].aborted).toBe(false);
			leave();
			expect(reads[2].aborted).toBe(true);
			approach();
			forgetCloudAccountCaches();
			expect(reads[3].aborted).toBe(true);
		} finally {
			release();
			vi.useRealTimers();
		}
	});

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

	it("bridges a visible version change without publishing old pixels as the new version", () => {
		const first = start();
		first.current!.finish(image);
		first.leave();
		const next = frameKey(backend, file.sessionId, { ...artifact, updatedAt: "2", size: 20 }, "light 72");
		expect(readFrame(next, true, key)).toBe(image);
		expect(readFrame(next, false, key)).toBeUndefined();
		const second = start(next, { previous: key, deferWarm: true });
		expect(second.current!.hasPreview).toBe(true);
		second.current!.finish({ ...image, uniform: true });
		expect(readFrame(next, true)).toBe(image);
		expect(readFrame(next)).toBeUndefined();
		second.retry();
		const replacement = { ...image, __expo_shared_object_id__: 2 };
		second.current!.finish(replacement);
		expect(readFrame(next, true)).toBe(replacement);
		second.retry();
		second.current!.finish(undefined, { status: 403 });
		expect(readFrame(next, true, key)).toBeUndefined();
		expect(readFrame(key)).toBeUndefined();
	});

	it("keeps the successful source through consecutive pending versions", () => {
		const first = start();
		first.current!.finish(image);
		first.leave();
		const middle = frameKey(backend, file.sessionId, { ...artifact, updatedAt: "2" }, "light 72");
		const last = frameKey(backend, file.sessionId, { ...artifact, updatedAt: "3" }, "light 72");
		const second = start(middle, { previous: key });
		second.current!.finish(undefined, { status: 503 });
		expect(lastFrameKey(middle, key)).toBe(key);
		second.retry();
		const late = second.current!;
		const previous = lastFrameKey(middle, key);
		second.leave();
		const third = start(last, { previous });
		late.finish(image);
		expect(readFrame(middle)).toBeUndefined();
		expect(readFrame(last)).toBeUndefined();
		expect(readFrame(last, true)).toBe(image);
		third.current!.finish({ ...image, __expo_shared_object_id__: 3 });
		expect(lastFrameKey(last, previous)).toBe(last);
	});

	it.each(["eviction", "pressure"])("hands the visible frame across versions after %s without caching borrowed pixels", async (mode) => {
		const first = start();
		first.current!.dependOn("logo.png");
		first.current!.finish(image);
		first.leave();
		const middle = frameKey(backend, file.sessionId, { ...artifact, updatedAt: "2" }, "light 72");
		const last = frameKey(backend, file.sessionId, { ...artifact, updatedAt: "3" }, "light 72");
		const second = start(middle, { previous: key });
		second.current!.finish(undefined, { status: 503 });
		if (mode === "pressure") trimFrames();
		else for (let i = 0; i < 24; i++) {
			const other = start(String(i));
			other.current!.finish({ ...image, __expo_shared_object_id__: i + 10 });
			other.leave();
		}
		expect(readFrame(key)).toBeUndefined();
		const previous = lastFrameKey(middle, key);
		expect(readFrame(last, true, previous)).toBe(image);
		expect(readFrame(frameKey({ ...backend }, file.sessionId, artifact, "light 72"), true, previous)).toBeUndefined();
		second.leave();
		const third = start(last, { previous });
		const late = third.current!;
		await Promise.resolve();
		expect(lastFrameKey(middle)).toBeUndefined();
		expect(late.hasPreview).toBe(true);
		expect(readFrame(last, true)).toBe(image);
		expect(readFrame(last)).toBeUndefined();
		if (mode === "pressure") forgetCloudAccountCaches();
		else beginFrameList(backend, file.sessionId).accept([artifact]);
		expect(late.signal.aborted).toBe(true);
		late.finish(image);
		expect(readFrame(last, true)).toBeUndefined();
	});

	it("skips fleeting warm returns, coalesces settled ones and refreshes immediately on demand", () => {
		vi.useFakeTimers();
		try {
			const first = start();
			first.current!.finish(image);
			first.leave();
			const warm = () => start(key, { deferWarm: true });
			for (let i = 0; i < 10; i++) {
				const tile = warm();
				vi.advanceTimersByTime(100);
				expect(readFrame(key, true)).toBe(image);
				expect(tile.current).toBeUndefined();
				tile.leave();
			}
			const tile = warm();
			const sibling = warm();
			vi.advanceTimersByTime(180);
			expect(sibling.current).toBeUndefined();
			tile.current!.finish(image);
			tile.leave();
			sibling.leave();
			const explicit = warm();
			explicit.retry();
			explicit.current!.finish(image);
			vi.advanceTimersByTime(500);
			expect(explicit.current).toBeUndefined();
			explicit.leave();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("isolates grants even with the same host key, as well as sessions, paths, versions and appearance", () => {
		start().current!.finish(image);
		for (const other of [
			frameKey({ ...backend }, file.sessionId, artifact, "light 72"),
			frameKey(backend, "other", artifact, "light 72"),
			frameKey(backend, file.sessionId, { ...artifact, path: "other" }, "light 72"),
			frameKey(backend, file.sessionId, { ...artifact, kind: "file" }, "light 72"),
			frameKey(backend, file.sessionId, artifact, "dark 72"),
			frameKey(backend, file.sessionId, artifact, "light 120"),
		]) expect(readFrame(other, true, key)).toBeUndefined();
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

	it("keeps a visible frame through eviction and pressure only until the last view leaves", () => {
		const first = start();
		const second = start();
		first.current!.finish(image);
		for (let i = 0; i < 24; i++) {
			const other = start(String(i));
			other.current!.finish(image);
			other.leave();
		}
		expect(readFrame(key)).toBeUndefined();
		expect(readFrame(key, true)).toBe(image);
		first.leave();
		trimFrames();
		expect(readFrame(key, true)).toBe(image);
		expect(second.current).toBeUndefined();
		second.leave();
		expect(readFrame(key, true)).toBeUndefined();
	});

	it("does not promote uniform pages or refill a trimmed cache from work already running", () => {
		const first = start();
		const uniform = { ...image, uniform: true };
		first.current!.finish(uniform);
		expect(readFrame(key, true)).toBe(uniform);
		expect(readFrame(key)).toBeUndefined();
		const update = start();
		trimFrames();
		update.current!.finish(image);
		expect(readFrame(key, true)).toBe(image);
		expect(readFrame(key)).toBeUndefined();
		start().current!.finish(uniform);
		expect(readFrame(key, true)).toBe(image);
		forgetCloudAccountCaches();
		expect(readFrame(key, true)).toBeUndefined();
	});

	it("bounds active and retained work, admitting waiting mounts in order and reserving room for retry", () => {
		const tiles = Array.from({ length: 60 }, (_, i) => start(String(i)));
		expect(tiles.filter((tile) => tile.current)).toHaveLength(3);
		for (const tile of tiles.slice(0, 47)) {
			const attempt = tile.current!;
			attempt.painted();
			attempt.finish({ ...image, bytes: 3 << 20 });
			expect(tile.current).toBe(attempt);
		}
		expect(tiles.filter((tile) => tile.current)).toHaveLength(47);
		const first = tiles[0].current!;
		tiles[0].retry();
		expect(tiles[0].current).not.toBe(first);
		expect(first.signal.aborted).toBe(false);
		tiles[0].current!.finish(image);
		expect(first.signal.aborted).toBe(true);
		expect(tiles[47].current).toBeDefined();
		expect(tiles[48].current).toBeUndefined();
		tiles[48].leave();
		for (const tile of tiles.slice(47)) tile.current?.finish(image);
		expect(readFrame("59")).toBe(image);
		const live = tiles[1].current!;
		forgetCloudAccountCaches();
		expect(live.signal.aborted).toBe(true);
		expect(tiles[1].current).toBeUndefined();
		tiles[1].retry();
		expect(tiles[1].current).toBeUndefined();
	});

	it("keeps live pixels on a transient retry, clears on refusal and retries only on demand", () => {
		const tile = start();
		const live = tile.current!;
		live.keepLive();
		tile.retry();
		tile.current!.finish(undefined, { status: 503 });
		expect(tile.current).toBe(live);
		tile.retry();
		const denied = tile.current!;
		denied.finish(undefined, { status: 403 });
		expect(live.signal.aborted).toBe(true);
		expect(tile.current).toBeUndefined();
		denied.finish(image);
		expect(readFrame(key, true)).toBeUndefined();
		tile.retry();
		expect(tile.current!.id).toBeGreaterThan(denied.id);
		expect(readFrame(key, true)).toBeUndefined();
		tile.current!.finish(image);
		expect(readFrame(key)).toBe(image);
	});

	it("clears a viewer deletion before list refresh and rejects late captures", async () => {
		const release = retainFrameList(backend, file.sessionId);
		beginFrameList(backend, file.sessionId).accept([artifact]);
		const tile = start();
		tile.current!.finish(image);
		tile.retry();
		const late = tile.current!;
		await removeArtifact({ ...backend, remove: async () => {} }, file.sessionId, artifact);
		expect(late.signal.aborted).toBe(true);
		late.finish(image);
		expect(readFrame(key, true)).toBeUndefined();
		expect(readFrame(key)).toBeUndefined();
		expect(start().current).toBeUndefined();
		release();
	});

	it.each(["same", "switched"])("applies pending deletion only to the same access after reopening with %s account", async (account) => {
		const release = retainFrameList(backend, file.sessionId);
		beginFrameList(backend, file.sessionId).accept([artifact]);
		let confirm!: () => void;
		const deletion = removeArtifact({ ...backend, remove: () => new Promise<void>((resolve) => { confirm = resolve; }) }, file.sessionId, artifact);
		release();
		if (account === "switched") forgetCloudAccountCaches();
		const reopened = retainFrameList(backend, file.sessionId);
		beginFrameList(backend, file.sessionId).cancel();
		const tile = start();
		tile.current!.finish(image);
		tile.retry();
		const pending = tile.current!;
		confirm();
		await deletion;
		expect(pending.signal.aborted).toBe(account === "same");
		pending.finish(image);
		expect(readFrame(key, true)).toBe(account === "same" ? undefined : image);
		reopened();
	});

	it("drops borrowed pixels on a late deletion without cancelling the successor", async () => {
		const release = retainFrameList(backend, file.sessionId);
		beginFrameList(backend, file.sessionId).accept([artifact]);
		start().current!.finish(image);
		let confirm!: () => void;
		const deletion = removeArtifact({ ...backend, remove: () => new Promise<void>((resolve) => { confirm = resolve; }) }, file.sessionId, artifact);
		release();
		const reopened = retainFrameList(backend, file.sessionId);
		const replacement = { ...artifact, updatedAt: "2" };
		beginFrameList(backend, file.sessionId).accept([replacement]);
		const next = frameKey(backend, file.sessionId, replacement, "light 72");
		const tile = start(next, { previous: key });
		const pending = tile.current!;
		const ready = frameKey(backend, file.sessionId, replacement, "light 120");
		const fresh = { ...image, __expo_shared_object_id__: 3 };
		start(ready).current!.finish(fresh);
		expect(readFrame(next, true)).toBe(image);
		confirm();
		await deletion;
		expect(readFrame(ready)).toBe(fresh);
		expect(readFrame(key, true)).toBeUndefined();
		expect(readFrame(next, true)).toBeUndefined();
		expect(pending.signal.aborted).toBe(false);
		pending.finish({ ...image, __expo_shared_object_id__: 2 });
		expect(readFrame(next)?.__expo_shared_object_id__).toBe(2);
		reopened();
	});

	it("checks a late dependency against the latest list from another screen", () => {
		const release = retainFrameList(backend, file.sessionId);
		const attempt = start().current!;
		beginFrameList({ ...backend }, file.sessionId).accept([artifact]);
		expect(attempt.dependOn("chart.png")).toBe(false);
		expect(attempt.dependOn("unlisted.png", false)).toBe(true);
		beginFrameList(backend, file.sessionId).accept([artifact, { ...artifact, path: "chart.png" }]);
		expect(attempt.dependOn("chart.png")).toBe(true);
		release();
	});

	it("lets a live retry pass a waiting sibling at the work limit", () => {
		const sibling = start();
		sibling.current!.finish();
		const tile = start();
		const live = tile.current!;
		live.keepLive();
		for (let i = 0; i < 46; i++) start(String(i)).current!.keepLive();
		sibling.retry();
		expect(sibling.current).toBeUndefined();
		tile.retry();
		expect(tile.current!.id).toBeGreaterThan(live.id);
		tile.current!.finish(image);
		expect(readFrame(key)).toBe(image);
	});

	it("ignores a stale absence from another screen but honors a later deletion", () => {
		const older = beginFrameList({ ...backend }, file.sessionId);
		beginFrameList(backend, file.sessionId).accept([artifact]);
		const tile = start();
		tile.current!.finish(image);
		older.accept([]);
		expect(readFrame(key)).toBe(image);
		beginFrameList(backend, file.sessionId).accept([]);
		expect(readFrame(key, true)).toBeUndefined();
		expect(tile.current).toBeUndefined();
	});

	it("evicts flattened dependencies from reuse and visible rows and cancels stale captures", () => {
		const tile = start();
		tile.current!.dependOn("chart.png");
		tile.current!.finish(image);
		tile.leave();
		const visible = start();
		const pending = visible.current!;
		beginFrameList(backend, file.sessionId).accept([artifact]);
		expect(pending.signal.aborted).toBe(true);
		pending.finish(image);
		expect(readFrame(key, true)).toBeUndefined();
		expect(visible.current).toBeDefined();
		expect(visible.current!.dependOn("chart.png", false)).toBe(false);
		visible.current!.finish(image);
		beginFrameList(backend, file.sessionId).accept([artifact]);
		expect(readFrame(key)).toBe(image);
		expect(visible.current).toBeUndefined();
	});

	it("rotates the fallback native image key on deletion and logout", () => {
		const id = fallbackImageKey(key, file);
		expect(fallbackImageKey(key, file)).toBe(id);
		forgetFrames((entry) => entry.path === file.path);
		const replacement = fallbackImageKey(key, file);
		expect(replacement).not.toBe(id);
		forgetCloudAccountCaches();
		expect(fallbackImageKey(key, file)).not.toBe(replacement);
	});

	it("isolates gallery photos across credentials and evicts idle keys without losing a mounted picture", () => {
		const open = (path: string, request = "address", cachedOnly = false) =>
			galleryImage(backend, file.sessionId, { ...artifact, path }, request, cachedOnly);
		const current = open("photo.png")!;
		const view = Symbol();
		const leave = watchGalleryImage(current, view, () => {});
		galleryImageLoaded(current, 64, 32);
		expect(open("photo.png", "address", true)).toBe(current);
		expect(open("photo.png", "renewed", true)).toBeUndefined();
		expect(open("photo.png", "renewed")!.id).not.toBe(current.id);
		expect(galleryImage(backend, "other", { ...artifact, path: "photo.png" }, "address", true)).toBeUndefined();
		const old = open("old.png")!;
		galleryImageLoaded(old, 100, 100);
		for (let i = 0; i < 300; i++) open(i + ".png");
		expect(open("old.png", "address", true)).toBeUndefined();
		expect(open("photo.png", "address", true)).toBe(current);
		forgetCloudAccountCaches();
		expect(galleryImageState(current, view)).toBe("unavailable");
		expect(open("photo.png")!.id).not.toBe(current.id);
		leave();
	});

	it("only reuses a closed Cloud gallery's disk key after confirming the same authorized version", () => {
		const cloud = { ...backend, cloud: true };
		const photo = { ...artifact, path: "photo.png" };
		const open = (request = "signed") => galleryImage(cloud, file.sessionId, photo, request, false)!;
		const list = (files = [photo]) => beginFrameList(cloud, file.sessionId).accept(files);
		function visit() {
			const leave = retainFrameList(cloud, file.sessionId);
			list();
			const image = open();
			galleryImageLoaded(image, 90, 60);
			leave();
			expect(galleryImageState(image, Symbol())).toBe("unavailable");
			return image.id;
		}
		const first = visit();
		expect(galleryImage(cloud, file.sessionId, photo, "signed", true)).toBeUndefined();
		expect(visit()).toBe(first);
		expect(open("renewed").id).not.toBe(first);
		expect(open().id).not.toBe(first);
		const beforeRemoval = visit();
		const leave = retainFrameList(cloud, file.sessionId);
		list([]);
		leave();
		const restored = visit();
		expect(restored).not.toBe(beforeRemoval);
		forgetCloudAccountCaches();
		expect(visit()).not.toBe(restored);
	});

	it("rejects a removed or superseded gallery photo even on a late remount, and leaves direct links alone", () => {
		const leave = retainFrameList(backend, file.sessionId);
		const photo = { ...artifact, path: "photo.png" };
		const link = { ...photo, path: "link.png", size: 0 };
		const replacement = { ...photo, size: photo.size + 1 };
		const open = (entry: typeof photo) => galleryImage(backend, file.sessionId, entry, "address", false)!;
		const view = Symbol();
		beginFrameList(backend, file.sessionId).accept([photo]);
		const old = open(photo);
		const direct = open(link);
		galleryImageLoaded(direct, 20, 10);
		beginFrameList(backend, file.sessionId).accept([replacement]);
		galleryImageLoaded(old, 20, 10);
		expect(galleryImageState(old, view)).toBe("unavailable");
		expect(galleryImageState(open(photo), view)).toBe("unavailable");
		const next = open(replacement);
		galleryImageLoaded(next, 20, 10);
		expect(galleryImageState(next, view)).toBe("loaded");
		beginFrameList(backend, file.sessionId).accept([]);
		expect(galleryImageState(next, view)).toBe("unavailable");
		expect(galleryImageState(open(replacement), view)).toBe("unavailable");
		expect(galleryImageState(direct, view)).toBe("loaded");
		leave();
		expect(galleryImageState(direct, view)).toBe("unavailable");
	});

	it("limits concurrent work and evicts by decoded bytes and recency", () => {
		const jobs = ["a", "b", "c", "d"].map((id) => start(id));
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

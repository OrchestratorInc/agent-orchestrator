import { Image, type ImageRef } from "expo-image";
import { createElement, Fragment, useLayoutEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

vi.mock("./config", () => ({}));

vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("expo-image", () => ({
	Image: Object.assign((props: object) => createElement("Image", props), { getCachePathAsync: vi.fn(), loadAsync: vi.fn() }),
}));
vi.mock("react-native", () => ({
	Text: "Text", View: "View", Image: "PreviewImage", ActivityIndicator: "ActivityIndicator",
	Platform: { OS: "ios" },
	StyleSheet: { flatten: (value: unknown) => value, create: (value: unknown) => value },
	useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("./ArtifactThumbnail", () => ({ ArtifactThumbnail: () => null, hasContentThumbnail: () => false }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ theme: {} }), useThemedStyles: () => ({}) }));
vi.mock("./icons", () => ({ Feather: "Feather" }));

import { ArtifactGalleryImage } from "./ArtifactGalleryImage";
import { activeGallery, beginFrameList, clearAccess, forgetFrames, retainFrameList } from "./artifactFrames";
import { ArtifactPoster } from "./ArtifactPoster";
import type { SessionArtifact } from "./artifacts";
import type { ArtifactsBackend, ArtifactSource } from "./artifactsBackend";
import type { FilesBackend } from "./files/backend";
import { GalleryPreload } from "./GalleryPreload";
import { UnreachableError } from "./connectionError";
import { afterVerified, createLiveSlot, HELD_WAIT_MS, holdArtifactsBackend, holdFilesBackend, resolveWhenVerified, retryWhenVerified, sourceKey, useOpenWhenVerified, useRetryAfterVerified, useVerifiedFor, useVerifiedOnMount } from "./heldBackend";

// While the app reconnects, a machine's last address may answer as another
// device until the identity probe says otherwise. What is on screen stays, but
// nothing new may go out with the credential until the machine is verified.

const daemon = (host: string) => ({
	key: "machine-a",
	cloud: false,
	canChange: true,
	webSource: (sessionId: string, path: string) => ({ uri: `http://${host}/${sessionId}/${path}`, headers: { Authorization: "Bearer machine-password" } }),
	imageSource: (sessionId: string, path: string) => ({ uri: `http://${host}/${sessionId}/${path}`, headers: { Authorization: "Bearer machine-password" } }),
	streamSource: () => undefined,
	markdownImageSource: () => undefined,
}) as unknown as ArtifactsBackend;

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.useRealTimers();
});

describe("a held backend's verification", () => {
	it("says whether the connection is verified, and waits for it with no limit", async () => {
		vi.useFakeTimers();
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		expect(held.verified?.()).toBe(true);
		slot.set(null);
		expect(held.verified?.()).toBe(false);
		let verified = false;
		void held.whenVerified!().then(() => { verified = true; });
		// Not a request: it does not give up the way a held call does.
		await vi.advanceTimersByTimeAsync(HELD_WAIT_MS * 4);
		expect(verified).toBe(false);
		slot.set(daemon("tunnel"));
		await vi.advanceTimersByTimeAsync(0);
		expect(verified).toBe(true);
	});

	it("is on the Files backend too, and on another branch's", () => {
		const slot = createLiveSlot<FilesBackend>();
		const files = { key: "k", cloud: false, git: { at: () => files } } as unknown as FilesBackend;
		slot.set(files);
		const held = holdFilesBackend(slot, files, "machine-a");
		slot.set(null);
		expect(held.verified?.()).toBe(false);
		expect(held.git!.at({ branch: "main" }).verified?.()).toBe(false);
	});

	it("runs a retry at once when verified, else once verified, unless cancelled", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		const reload = vi.fn();
		afterVerified(held, reload);
		expect(reload).toHaveBeenCalledTimes(1);
		slot.set(null);
		afterVerified(held, reload);
		const cancel = new AbortController();
		const cancelled = vi.fn();
		afterVerified(held, cancelled, cancel.signal);
		cancel.abort();
		await Promise.resolve();
		expect(reload).toHaveBeenCalledTimes(1);
		slot.set(daemon("tunnel"));
		await Promise.resolve();
		await Promise.resolve();
		expect(reload).toHaveBeenCalledTimes(2);
		expect(cancelled).not.toHaveBeenCalled();
	});
});

describe("useVerifiedOnMount", () => {
	function Picture({ backend }: { backend: ArtifactsBackend }) {
		const verified = useVerifiedOnMount(backend);
		const source: ArtifactSource | undefined = verified ? backend.imageSource("s", "shot.png") : undefined;
		return source ? createElement("Image", { source }) : createElement("Placeholder");
	}
	const images = (root: ReactTestRenderer) => root.root.findAll((node) => (node.type as unknown) === "Image");

	it("keeps a picture already on screen through a reconnect", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		await act(async () => { renderer = create(createElement(Picture, { backend: held })); });
		const shown = images(renderer!)[0]!.props.source;
		slot.set(null);
		await act(async () => { renderer!.update(createElement(Picture, { backend: held })); });
		expect(images(renderer!)[0]!.props.source).toBe(shown);
	});

	it("mounts a picture fresh only once the machine is verified, never with the old address's credential", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		// Shown once (so the held builder would repeat it), then the app is backgrounded.
		held.imageSource("s", "shot.png");
		slot.set(null);
		await act(async () => { renderer = create(createElement(Picture, { backend: held })); });
		expect(images(renderer!)).toHaveLength(0);
		await act(async () => { slot.set(daemon("tunnel")); });
		await act(async () => {});
		expect(images(renderer!)[0]!.props.source.uri).toBe("http://tunnel/s/shot.png");
	});

	it("does not wait for a backend that needs no verification (Cloud's)", async () => {
		const cloud = { ...daemon("signed"), cloud: true } as ArtifactsBackend;
		await act(async () => { renderer = create(createElement(Picture, { backend: cloud })); });
		expect(images(renderer!)).toHaveLength(1);
	});

	// A view that mounted while the machine's connection was away, whose backend
	// then becomes Cloud's in place, must not stay on its placeholder.
	it("becomes ready when its backend changes in place to one with no verification", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		slot.set(null);
		await act(async () => { renderer = create(createElement(Picture, { backend: held })); });
		expect(images(renderer!)).toHaveLength(0);
		const cloud = { ...daemon("signed"), cloud: true } as ArtifactsBackend;
		await act(async () => { renderer!.update(createElement(Picture, { backend: cloud })); });
		expect(images(renderer!)[0]!.props.source.uri).toBe("http://signed/s/shot.png");
	});
});

describe("useVerifiedFor", () => {
	// A card's picture: mounted off screen, it loads only once it comes into view.
	function Card({ backend, visible }: { backend: ArtifactsBackend; visible: boolean }) {
		const wanted = visible ? backend.imageSource("s", "shot.png") : undefined;
		const source = useVerifiedFor(backend, sourceKey(wanted)) ? wanted : undefined;
		return source ? createElement("Image", { source }) : createElement("Placeholder");
	}
	const images = (root: ReactTestRenderer) => root.root.findAll((node) => (node.type as unknown) === "Image");

	it("hands a cancelled gallery load to the waiting page only after verifying the new route", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const backend = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		const artifact = { path: "frame.png", name: "frame.png", updatedAt: "1", kind: "file" as const, size: 900 };
		const picture = (key: string) => createElement(ArtifactGalleryImage, { key, backend, sessionId: "session", artifact, priority: "high" });
		await act(async () => { renderer = create(createElement(Fragment, null, picture("card"), picture("page"))); });
		expect(images(renderer!)).toHaveLength(1);
		const first = images(renderer!)[0]!.props;
		expect(first.source.uri).toContain("http://lan/");
		slot.set(null);
		await act(async () => { renderer!.update(createElement(Fragment, null, picture("page"))); });
		expect(images(renderer!)).toHaveLength(0);
		await act(async () => { slot.set(daemon("tunnel")); });
		const next = images(renderer!)[0]!.props;
		expect(next.source.uri).toContain("http://tunnel/");
		expect(next.source.cacheKey).not.toBe(first.source.cacheKey);
		expect(next.source.cacheKey).not.toContain("machine-password");
		await act(async () => { forgetFrames(); });
		expect(images(renderer!)).toHaveLength(0);
	});

	it("clears a revoked image across gallery views and gets a fresh cache key after access returns", async () => {
		const backend = daemon("paired");
		const artifact = { path: "private.png", name: "private.png", updatedAt: "2", kind: "file" as const, size: 450 };
		const view = (retries: number) => createElement(Fragment, null, ["card", "strip"].map((key) => createElement(ArtifactGalleryImage, {
			key, backend, sessionId: "session", artifact, priority: "high", retries,
		})));
		await act(async () => { renderer = create(view(0)); });
		const first = images(renderer!)[0]!.props;
		await act(async () => { first.onLoad({ source: { width: 64, height: 32 } }); });
		expect(images(renderer!).map((node) => node.props.source.cacheKey)).toEqual([first.source.cacheKey, first.source.cacheKey]);
		await act(async () => { clearAccess(backend, "session", artifact.path); });
		await act(async () => { first.onLoad({ source: { width: 64, height: 32 } }); });
		expect(images(renderer!)).toHaveLength(0);
		await act(async () => { renderer!.update(view(1)); });
		expect(images(renderer!)).toHaveLength(1);
		expect(images(renderer!)[0]!.props.source.cacheKey).not.toBe(first.source.cacheKey);
		await act(async () => { forgetFrames(); });
	});

	it("recovers mounted photos after a 404 only when a fresh listing confirms the same revision", async () => {
		const backend = { ...daemon("cloud"), cloud: true, galleryScope: {}, imageStatus: async () => 404 };
		const file = { path: "photo.png", name: "photo.png", kind: "file" as const, updatedAt: "1", size: 42000, sha256: "a".repeat(64) };
		const files = [file];
		const leave = retainFrameList(backend, "s");
		const tile = (key: string) => createElement(ArtifactGalleryImage, { key, backend, sessionId: "s", artifact: file, priority: "high" });
		try {
			beginFrameList(backend, "s").accept(files);
			await act(async () => { renderer = create(createElement(Fragment, null, tile("card"), tile("strip"))); });
			const stale = beginFrameList(backend, "s");
			const original = images(renderer!)[0].props;
			await act(async () => { original.onError(); });
			expect(images(renderer!)).toHaveLength(0);
			await act(async () => { stale.accept(files); });
			expect(images(renderer!)).toHaveLength(0);
			await act(async () => { beginFrameList(backend, "s").accept([{ ...file, sha256: "b".repeat(64) }]); });
			expect(images(renderer!)).toHaveLength(0);
			await act(async () => { beginFrameList(backend, "s").accept(files); });
			expect(images(renderer!)).toHaveLength(1);
			const current = images(renderer!)[0].props;
			expect(current.source.cacheKey).not.toBe(original.source.cacheKey);
			await act(async () => { original.onLoad({ source: { width: 1, height: 1 } }); });
			expect(images(renderer!)).toHaveLength(1);
			await act(async () => { current.onLoad({ source: { width: 64, height: 32 } }); });
			expect(images(renderer!).map((node) => node.props.source.cacheKey)).toEqual([current.source.cacheKey, current.source.cacheKey]);
		} finally {
			await act(async () => { leave(); });
		}
	});

	it("lets a full-screen photo retry manually after a transient failure exhausts the automatic retry", async () => {
		vi.useFakeTimers();
		const backend = { ...daemon("cloud"), cloud: true, imageStatus: vi.fn(async () => 503) };
		const page = (retries: number) => createElement(ArtifactGalleryImage, {
			backend, sessionId: "s", page: true, priority: "high", fallback: "Try again", retries,
			artifact: { path: "retry.png", name: "retry.png", kind: "file", updatedAt: "1", size: 400 },
		});
		await act(async () => { renderer = create(page(0)); });
		await act(async () => { images(renderer!)[0].props.onError(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(500); });
		await act(async () => { images(renderer!)[0].props.onError(); });
		expect(renderer!.toJSON()).toBe("Try again");
		expect(backend.imageStatus).toHaveBeenCalledTimes(2);
		await act(async () => { renderer!.update(page(1)); });
		expect(images(renderer!)).toHaveLength(1);
	});

	it("does not recover an old account's view when the next account lists the same photo", async () => {
		const backend = { ...daemon("first"), cloud: true, galleryScope: {} };
		const next = { ...daemon("second"), cloud: true, galleryScope: {} };
		const photo = { path: "private.png", name: "private.png", kind: "file" as const, size: 450, updatedAt: "2" };
		const leave = retainFrameList(backend, "s");
		let leaveNext: (() => void) | undefined;
		try {
			beginFrameList(backend, "s").accept([photo]);
			await act(async () => {
				renderer = create(createElement(ArtifactGalleryImage, { backend, sessionId: "s", priority: "high", artifact: photo }));
			});
			expect(images(renderer!)).toHaveLength(1);
			await act(async () => {
				forgetFrames();
				leaveNext = retainFrameList(next, "s");
				beginFrameList(next, "s").accept([photo]);
			});
			expect(images(renderer!)).toHaveLength(0);
		} finally {
			await act(async () => { leave(); leaveNext?.(); });
		}
	});

	it("matches batched previews by path and revision and discards a late response after leaving", async () => {
		const hint = { width: 800, height: 600, thumbnail: false };
		const files = ["one.png", "two.png", "changed.png", "deleted.png", "slow.png"].map((path, index) => ({
			path, name: path, kind: "file" as const, size: 41200, updatedAt: "1", sha256: "a".repeat(64),
			...(index === 0 ? { imagePreviewPending: true } : { imagePreview: hint }),
		}));
		const pending: Array<{ signal: AbortSignal; resolve(files: SessionArtifact[]): void; reject(error: unknown): void }> = [];
		const backend: ArtifactsBackend = {
			...daemon("batch"), cloud: true, galleryScope: {},
			readPreviews: (_, signal) => new Promise((resolve, reject) => pending.push({ signal, resolve, reject })),
		};
		const retained = retainFrameList(backend, "s");
		const preview = (index: number) => ({
			...files[index], imagePreviewPending: undefined, imagePreview: { ...hint, dataUri: `data:image/jpeg;base64,/9j/${index}A==` },
		});
		const view = (active: boolean) => createElement(Fragment, null,
			...files.map((artifact) => createElement(ArtifactGalleryImage, { key: artifact.path, backend, sessionId: "s", artifact, priority: "cached" })),
			active && createElement(GalleryPreload, { files, backend, sessionId: "s", retries: 0, first: 0, last: 4, direction: 1, width: 180, measured: () => {} }),
		);
		const displayed = () => renderer!.root.findAll((node) => (node.type as unknown) === "PreviewImage").map((node) => node.props.source.uri);
		try {
			beginFrameList(backend, "s").accept(files);
			await act(async () => { renderer = create(view(true)); });
			await act(async () => { pending[0].resolve([preview(1), { ...preview(2), sha256: "b".repeat(64) }, files[0], files[4]]); });
			expect(displayed()).toEqual(["data:image/jpeg;base64,/9j/1A=="]);
			await act(async () => { pending[1].resolve([preview(0)]); });
			expect(displayed()).toEqual(["data:image/jpeg;base64,/9j/0A==", "data:image/jpeg;base64,/9j/1A=="]);
			await act(async () => { renderer!.update(view(false)); });
			await act(async () => { renderer!.update(view(true)); });
			await act(async () => { renderer!.update(view(false)); });
			expect(pending[2].signal.aborted).toBe(true);
			await act(async () => { pending[2].resolve([preview(4)]); });
			expect(displayed()).toHaveLength(2);
			await act(async () => { renderer!.update(view(true)); });
			await act(async () => { pending[3].reject({ status: 503 }); });
			expect(displayed()).toHaveLength(2);
			await act(async () => { renderer!.update(view(false)); });
			await act(async () => { renderer!.update(view(true)); });
			await act(async () => { pending[4].reject({ status: 404 }); });
			expect(displayed()).toEqual([]);
		} finally {
			await act(async () => { retained(); });
		}
	});

	it("keeps a cached tile passive, shares its grid with the page and rejects both after denial", async () => {
		const previews = () => renderer!.root.findAll((node) => (node.type as unknown) === "PreviewImage");
		const backend = { ...daemon("cloud"), cloud: true, galleryScope: {}, thumbnailSource: () => ({ uri: "https://cloud/thumbnail" }) };
		const artifact = { path: "photo.jpg", name: "photo.jpg", updatedAt: "1", kind: "file" as const, size: 42000,
			sha256: "a".repeat(64), imagePreview: { width: 2400, height: 1600, dataUri: "data:image/jpeg;base64,/9j/AA==", thumbnail: true } };
		const leave = retainFrameList(backend, "s");
		const tile = (key: string, page = false, passive = key === "passive") => createElement(ArtifactGalleryImage, {
			key, backend, sessionId: "s", artifact, priority: passive ? "cached" : "high", page,
		});
		try {
			beginFrameList(backend, "s").accept([artifact]);
			expect(activeGallery({ ...backend }, "s")).toEqual([artifact]);
			expect(activeGallery({ ...backend, galleryScope: {} }, "s")).toBeUndefined();
			await act(async () => { renderer = create(tile("passive")); });
			expect(images(renderer!)).toHaveLength(0);
			expect(previews()[0].props.source.uri).toBe("data:image/jpeg;base64,/9j/AA==");
			await act(async () => { renderer!.update(createElement(Fragment, null, tile("passive"), tile("load"))); });
			const request = images(renderer!).find((node) => node.props.source.uri === "https://cloud/thumbnail")!.props;
			await act(async () => { renderer!.update(createElement(Fragment, null, tile("passive"), tile("load", false, true))); });
			expect(images(renderer!).map((item) => item.props.source.cacheKey)).toEqual([request.source.cacheKey]);
			await act(async () => { request.onLoad({ source: { width: 768, height: 512 } }); });
			expect(images(renderer!)[0].props.source.cacheKey).toBe(request.source.cacheKey);
			expect(previews()).toHaveLength(2);
			await act(async () => { request.onDisplay(); });
			expect(previews()).toHaveLength(1);
			await act(async () => { renderer!.update(createElement(Fragment, null, tile("passive"), tile("page", true))); });
			const page = images(renderer!)[2].props;
			expect(page.source.cacheKey).not.toBe(request.source.cacheKey);
			expect(images(renderer!)[1].props.source.cacheKey).toBe(request.source.cacheKey);
			await act(async () => { page.onDisplay(); });
			expect(images(renderer!).map((node) => node.props.source.cacheKey)).toEqual([request.source.cacheKey, page.source.cacheKey]);
			const pending = beginFrameList(backend, "s");
			await act(async () => { clearAccess(backend, "s"); });
			expect(previews()).toHaveLength(0);
			expect(activeGallery(backend, "s")).toBeUndefined();
			await act(async () => { pending.accept([artifact]); page.onLoad({ source: { width: 2400, height: 1600 } }); });
			expect(images(renderer!)).toHaveLength(0);
			await act(async () => { renderer!.update(tile("late")); });
			expect(images(renderer!)).toHaveLength(0);
			beginFrameList(backend, "s").accept([{ ...artifact, sha256: "b".repeat(64) }]);
			await act(async () => { renderer!.update(tile("old")); });
			expect(images(renderer!)).toHaveLength(0);
			expect(previews()).toHaveLength(0);
		} finally {
			await act(async () => { leave(); });
		}
	});

	it("discards a late zoom decode after the original photo loses access", async () => {
		const backend = daemon("paired");
		const page = (path: string, zoomed: boolean) => createElement(ArtifactGalleryImage, {
			backend, sessionId: "session", priority: "high", page: true, zoomed,
			artifact: { path, name: path, updatedAt: "2", kind: "file", size: 450 },
		});
		let resolve!: (value: ImageRef) => void;
		vi.mocked(Image.getCachePathAsync).mockResolvedValueOnce("/cache/local");
		vi.mocked(Image.loadAsync).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
		await act(async () => { renderer = create(page("private.png", false)); });
		await act(async () => { images(renderer!)[0]!.props.onLoad({ source: { width: 900, height: 600 } }); });
		await act(async () => { renderer!.update(page("private.png", true)); });
		expect(Image.loadAsync).toHaveBeenCalledWith(expect.objectContaining({ uri: "file:///cache/local" }), expect.anything());
		await act(async () => { clearAccess(backend, "session", "private.png"); });
		expect(images(renderer!)).toHaveLength(0);
		await act(async () => { renderer!.update(page("other.png", false)); });
		const release = vi.fn();
		await act(async () => { resolve({ width: 1800, height: 1200, scale: 1, release } as unknown as ImageRef); });
		expect(release).toHaveBeenCalledOnce();
		expect(images(renderer!)[0]!.props.source.uri).toBe("http://paired/session/other.png");
		await act(async () => { forgetFrames(); });
	});

	it("does not treat the newly listed version as missing while committing an updated gallery", async () => {
		const backend = daemon("paired");
		const release = retainFrameList(backend, "session");
		const unavailable = vi.fn();
		function Gallery({ size }: { size: number }) {
			const artifact = { path: "new.png", name: "new.png", updatedAt: "2", kind: "file" as const, size };
			useLayoutEffect(() => { beginFrameList(backend, "session").accept([artifact]); });
			return createElement(ArtifactGalleryImage, { key: size, backend, sessionId: "session", priority: "high", artifact, onFailed: unavailable });
		}
		try {
			await act(async () => { renderer = create(createElement(Gallery, { size: 100 })); });
			const old = images(renderer!)[0]!.props;
			await act(async () => { renderer!.update(createElement(Gallery, { size: 200 })); });
			expect(images(renderer!)[0]!.props.source.cacheKey).not.toBe(old.source.cacheKey);
			expect(unavailable).not.toHaveBeenCalled();
		} finally {
			await act(async () => { release(); });
		}
	});

	it("ignores a late missing-file response when a replacement has already painted", async () => {
		let finish!: (status: number) => void;
		const backend = { ...daemon("paired"), imageStatus: () => new Promise<number>((resolve) => { finish = resolve; }) };
		const card = (size: number) => createElement(ArtifactGalleryImage, {
			backend, sessionId: "session", priority: "high",
			artifact: { path: "change.png", name: "change.png", updatedAt: "1", kind: "file", size },
		});
		await act(async () => { renderer = create(card(100)); });
		const old = images(renderer!)[0]!.props;
		await act(async () => { old.onError(); });
		await act(async () => { renderer!.update(card(200)); });
		const next = images(renderer!)[0]!.props;
		expect(next.source.cacheKey).not.toBe(old.source.cacheKey);
		await act(async () => { next.onLoad({ source: { width: 80, height: 40 } }); });
		await act(async () => { finish(404); });
		expect(images(renderer!)[0]!.props.source.cacheKey).toBe(next.source.cacheKey);
		await act(async () => { forgetFrames(); });
	});

	it("keeps a legacy poster memory-only and verifies again on retry before handing out a credential", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const backend = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		const card = (retries: number) => createElement(ArtifactPoster, {
			backend, sessionId: "s", visible: true, versionOf: () => undefined, retries,
			artifact: { path: "shot.png", name: "shot.png", updatedAt: "1", kind: "file", size: 800 },
		});
		await act(async () => { renderer = create(card(0)); });
		const first = images(renderer!)[0]!.props;
		expect(first.cachePolicy).toBe("memory");
		expect(first.source.cacheKey).not.toContain("machine-password");
		await act(async () => { await first.onError(); });
		slot.set(null);
		await act(async () => { renderer!.update(card(1)); });
		expect(images(renderer!)).toHaveLength(0);
		await act(async () => { slot.set(daemon("tunnel")); });
		const next = images(renderer!)[0]!.props;
		expect(next.source.uri).toBe("http://tunnel/s/shot.png");
		await act(async () => { await next.onDisplay(); });
		expect(images(renderer!)).toHaveLength(1);
	});

	it("rechecks a native poster retry while its painted LAN image is still mounted", async () => {
		vi.useFakeTimers();
		vi.resetModules();
		vi.doMock("expo", () => ({ requireOptionalNativeModule: () => ({}), requireNativeView: () => "Frame" }));
		vi.doMock("react-native", async () => ({
			Text: "Text", View: "View", Platform: { OS: "ios" }, AppState: { addEventListener: vi.fn() },
			StyleSheet: { flatten: (value: unknown) => value, create: (value: unknown) => value },
			useWindowDimensions: () => ({ width: 390, height: 844 }),
		}));
		try {
			const { ArtifactPoster: NativePoster } = await import("./ArtifactPoster");
			const slot = createLiveSlot<ArtifactsBackend>();
			slot.set(daemon("lan"));
			const backend = holdArtifactsBackend(slot, slot.get()!, "machine-a");
			const card = (retries: number) => createElement(NativePoster, {
				backend, sessionId: "s", visible: true, versionOf: () => undefined, retries,
				artifact: { path: "shot.png", name: "shot.png", updatedAt: "1", kind: "file", size: 800 },
			});
			const capture = vi.fn().mockResolvedValue(null);
			await act(async () => {
				renderer = create(card(0), { createNodeMock: () => ({ capture }) });
			});
			const original = images(renderer!)[0];
			expect(original.props.cachePolicy).toBe("none");
			await act(async () => {
				void original.props.onDisplay();
				await vi.advanceTimersByTimeAsync(1300);
			});
			expect(capture).toHaveBeenCalledTimes(3);
			slot.set(null);
			await act(async () => { renderer!.update(card(1)); });
			expect(images(renderer!)).toEqual([original]);
			await act(async () => { slot.set(daemon("tunnel")); });
			const replacement = images(renderer!).filter((image) => image !== original);
			expect(replacement).toHaveLength(1);
			expect(replacement[0].props.source.uri).toBe("http://tunnel/s/shot.png");
			capture.mockResolvedValue({ __expo_shared_object_id__: 7, bytes: 42 });
			await act(async () => {
				void replacement[0].props.onDisplay();
				await vi.advanceTimersByTimeAsync(110);
			});
			expect(images(renderer!)).toHaveLength(0);
			expect(renderer!.root.findByProps({ poster: 7 })).toBeDefined();
			await act(async () => { renderer!.unmount(); });
			for (let i = 0; i < 5; i++) {
				await act(async () => { renderer = create(card(1)); });
				await act(async () => { await vi.advanceTimersByTimeAsync(100); });
				expect(renderer!.root.findByProps({ poster: 7 })).toBeDefined();
				expect(images(renderer!)).toHaveLength(0);
				await act(async () => { renderer!.unmount(); });
			}
			await act(async () => { renderer = create(card(1)); });
			await act(async () => { renderer!.update(card(2)); });
			expect(images(renderer!)).toHaveLength(1);
		} finally {
			vi.doUnmock("expo");
			vi.doUnmock("react-native");
			vi.resetModules();
		}
	});

	it("checks when the picture first loads, not when the card mounted", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		// Mounted off screen while connected; the builder has answered once, so it would repeat the LAN address.
		await act(async () => { renderer = create(createElement(Card, { backend: held, visible: false })); });
		held.imageSource("s", "shot.png");
		slot.set(null);
		await act(async () => { renderer!.update(createElement(Card, { backend: held, visible: true })); });
		expect(images(renderer!)).toHaveLength(0);
		await act(async () => { slot.set(daemon("tunnel")); });
		await act(async () => {});
		expect(images(renderer!)[0]!.props.source.uri).toBe("http://tunnel/s/shot.png");
	});

	it("keeps what it loaded through a reconnect, and waits for anything else", async () => {
		function File({ backend, path }: { backend: ArtifactsBackend; path: string }) {
			const wanted = backend.webSource("s", path);
			return useVerifiedFor(backend, sourceKey(wanted)) && wanted ? createElement("Web", { source: wanted }) : createElement("Placeholder");
		}
		const pages = (root: ReactTestRenderer) => root.root.findAll((node) => (node.type as unknown) === "Web");
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		held.webSource("s", "b.html");
		await act(async () => { renderer = create(createElement(File, { backend: held, path: "a.html" })); });
		const shown = pages(renderer!)[0]!.props.source;
		slot.set(null);
		await act(async () => { renderer!.update(createElement(File, { backend: held, path: "a.html" })); });
		expect(pages(renderer!)[0]!.props.source).toBe(shown);
		// Another file, whose LAN address the builder still remembers, is a new load: it waits.
		await act(async () => { renderer!.update(createElement(File, { backend: held, path: "b.html" })); });
		expect(pages(renderer!)).toHaveLength(0);
		await act(async () => { slot.set(daemon("tunnel")); });
		await act(async () => {});
		expect(pages(renderer!)[0]!.props.source.uri).toBe("http://tunnel/s/b.html");
	});

	it("keeps the source still on screen through a re-render while unverified", async () => {
		function File({ backend, path }: { backend: ArtifactsBackend; path: string }) {
			const wanted = backend.webSource("s", path);
			return useVerifiedFor(backend, sourceKey(wanted)) && wanted ? createElement("Web", { source: wanted }) : createElement("Placeholder");
		}
		const pages = (root: ReactTestRenderer) => root.root.findAll((node) => (node.type as unknown) === "Web");
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		await act(async () => { renderer = create(createElement(File, { backend: held, path: "a.html" })); });
		const shown = pages(renderer!)[0]!.props.source;
		slot.set(null);
		for (let i = 0; i < 3; i++) {
			await act(async () => { renderer!.update(createElement(File, { backend: held, path: "a.html" })); });
			expect(pages(renderer!)[0]!.props.source).toBe(shown);
		}
	});

	// A -> B -> A while unverified: A left the screen, so showing it again is a
	// new load with the old address's credential, and must wait.
	it("waits for a source shown earlier once another replaced it (A -> B -> A)", async () => {
		function File({ backend, path }: { backend: ArtifactsBackend; path: string }) {
			const wanted = backend.webSource("s", path);
			return useVerifiedFor(backend, sourceKey(wanted)) && wanted ? createElement("Web", { source: wanted }) : createElement("Placeholder");
		}
		const pages = (root: ReactTestRenderer) => root.root.findAll((node) => (node.type as unknown) === "Web");
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		// B's LAN address is remembered by the builder too.
		held.webSource("s", "b.html");
		await act(async () => { renderer = create(createElement(File, { backend: held, path: "a.html" })); });
		expect(pages(renderer!)[0]!.props.source.uri).toBe("http://lan/s/a.html");
		slot.set(null);
		await act(async () => { renderer!.update(createElement(File, { backend: held, path: "b.html" })); });
		expect(pages(renderer!)).toHaveLength(0);
		await act(async () => { renderer!.update(createElement(File, { backend: held, path: "a.html" })); });
		expect(pages(renderer!)).toHaveLength(0);
		await act(async () => { slot.set(daemon("tunnel")); });
		await act(async () => {});
		expect(pages(renderer!)[0]!.props.source.uri).toBe("http://tunnel/s/a.html");
	});

	it("waits again once the source left the screen, even for the same key (A -> nothing -> A)", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		await act(async () => { renderer = create(createElement(Card, { backend: held, visible: true })); });
		expect(images(renderer!)).toHaveLength(1);
		slot.set(null);
		await act(async () => { renderer!.update(createElement(Card, { backend: held, visible: false })); });
		await act(async () => { renderer!.update(createElement(Card, { backend: held, visible: true })); });
		expect(images(renderer!)).toHaveLength(0);
	});

	it("waits when another backend takes over the same key", async () => {
		const first = createLiveSlot<ArtifactsBackend>();
		first.set(daemon("lan"));
		const a = holdArtifactsBackend(first, first.get()!, "machine-a");
		const second = createLiveSlot<ArtifactsBackend>();
		second.set(daemon("lan"));
		const b = holdArtifactsBackend(second, second.get()!, "machine-b");
		await act(async () => { renderer = create(createElement(Card, { backend: a, visible: true })); });
		b.imageSource("s", "shot.png");
		first.set(null);
		second.set(null);
		await act(async () => { renderer!.update(createElement(Card, { backend: b, visible: true })); });
		expect(images(renderer!)).toHaveLength(0);
	});

	it("loads nothing for a null key, and does not wait for Cloud's", async () => {
		const cloud = { ...daemon("signed"), cloud: true } as ArtifactsBackend;
		await act(async () => { renderer = create(createElement(Card, { backend: cloud, visible: false })); });
		expect(images(renderer!)).toHaveLength(0);
		await act(async () => { renderer!.update(createElement(Card, { backend: cloud, visible: true })); });
		expect(images(renderer!)).toHaveLength(1);
	});
});

describe("retryWhenVerified", () => {
	const files = (host: string, present = true) => ({
		key: "machine-a",
		cloud: false,
		imageSource: async (_sessionId: string, path: string) => present ? { uri: `http://${host}/${path}` } : undefined,
	}) as unknown as FilesBackend;

	it("reads an image side again once verified when it timed out waiting for the connection", async () => {
		vi.useFakeTimers();
		const slot = createLiveSlot<FilesBackend>();
		slot.set(files("lan"));
		const held = holdFilesBackend(slot, slot.get()!, "machine-a");
		slot.set(null);
		let result: unknown = "pending";
		void retryWhenVerified(held, (signal) => held.imageSource("s", "a.png", "after", "v1", {}, signal)).then((value) => { result = value; });
		// The held call gives up as unreachable; that is not a missing image.
		await vi.advanceTimersByTimeAsync(HELD_WAIT_MS + 1);
		expect(result).toBe("pending");
		slot.set(files("tunnel"));
		await vi.advanceTimersByTimeAsync(0);
		expect(result).toEqual({ uri: "http://tunnel/a.png" });
	});

	it("keeps a genuine absence as it is, without waiting", async () => {
		const slot = createLiveSlot<FilesBackend>();
		slot.set(files("lan", false));
		const held = holdFilesBackend(slot, slot.get()!, "machine-a");
		expect(await retryWhenVerified(held, (signal) => held.imageSource("s", "a.png", "before", "v1", {}, signal))).toBeUndefined();
	});

	it("rejects other failures, and one from an attempt made while verified, at once", async () => {
		const slot = createLiveSlot<FilesBackend>();
		slot.set(files("lan"));
		const held = holdFilesBackend(slot, slot.get()!, "machine-a");
		const load = vi.fn(async () => { throw new UnreachableError("timeout"); });
		await expect(retryWhenVerified(held, load)).rejects.toBeInstanceOf(UnreachableError);
		expect(load).toHaveBeenCalledTimes(1);
		slot.set(null);
		const broken = vi.fn(async () => { throw new Error("bad image"); });
		await expect(retryWhenVerified(held, broken)).rejects.toThrow("bad image");
		expect(broken).toHaveBeenCalledTimes(1);
	});

	it("stops waiting once cancelled", async () => {
		const slot = createLiveSlot<FilesBackend>();
		slot.set(files("lan"));
		const held = holdFilesBackend(slot, slot.get()!, "machine-a");
		slot.set(null);
		const cancel = new AbortController();
		const load = vi.fn(async () => { throw new UnreachableError("offline"); });
		const pending = retryWhenVerified(held, load, cancel.signal);
		await Promise.resolve();
		cancel.abort();
		await expect(pending).rejects.toThrow();
		slot.set(files("tunnel"));
		await Promise.resolve();
		expect(load).toHaveBeenCalledTimes(1);
	});
});

describe("resolveWhenVerified", () => {
	const files = (host: string) => ({
		key: "machine-a",
		cloud: false,
		imageSource: async (_sessionId: string, path: string) => ({ uri: `http://${host}/${path}`, headers: { Authorization: "Bearer machine-password" } }),
	}) as unknown as FilesBackend;

	it("resolves through the connection verified now, never the address the pane was drawn from", async () => {
		const slot = createLiveSlot<FilesBackend>();
		slot.set(files("lan"));
		const held = holdFilesBackend(slot, slot.get()!, "machine-a");
		slot.set(null);
		const opened = resolveWhenVerified(held, (signal) => held.imageSource("s", "a.png", "after", "v1", {}, signal));
		await Promise.resolve();
		slot.set(files("tunnel"));
		expect(await opened).toEqual({ uri: "http://tunnel/a.png", headers: { Authorization: "Bearer machine-password" } });
	});

	it("resolves nothing once cancelled, and sends nothing for it", async () => {
		const slot = createLiveSlot<FilesBackend>();
		slot.set(files("lan"));
		const held = holdFilesBackend(slot, slot.get()!, "machine-a");
		slot.set(null);
		const resolve = vi.fn(async () => ({ uri: "x" }));
		const cancel = new AbortController();
		const opened = resolveWhenVerified(held, resolve, cancel.signal);
		cancel.abort();
		slot.set(files("tunnel"));
		expect(await opened).toBeUndefined();
		expect(resolve).not.toHaveBeenCalled();
	});

	it("resolves at once with a verified connection or one with no verification", async () => {
		const resolve = vi.fn(async () => ({ uri: "data:image/png;base64,AA" }));
		expect(await resolveWhenVerified({}, resolve)).toEqual({ uri: "data:image/png;base64,AA" });
		expect(resolve).toHaveBeenCalledTimes(1);
	});
});

describe("useRetryAfterVerified", () => {
	let retry: (fn: () => void) => void = () => {};
	function RetryButton({ backend, target }: { backend: ArtifactsBackend; target: string }) {
		retry = useRetryAfterVerified(backend, target);
		return null;
	}
	const machineAway = () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		slot.set(null);
		return { slot, held };
	};
	const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

	it("runs at once with a verified connection", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		await act(async () => { renderer = create(createElement(RetryButton, { backend: held, target: "s\na.html" })); });
		const reload = vi.fn();
		retry(reload);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("waits for the connection, then runs for the file it was pressed for", async () => {
		const { slot, held } = machineAway();
		await act(async () => { renderer = create(createElement(RetryButton, { backend: held, target: "s\na.html" })); });
		const reload = vi.fn();
		retry(reload);
		await settle();
		expect(reload).not.toHaveBeenCalled();
		await act(async () => { slot.set(daemon("tunnel")); });
		await settle();
		expect(reload).toHaveBeenCalledTimes(1);
	});

	// Following a link from unlisted file A to B reuses the same view: A's
	// Retry must not reload B's page once the connection comes back.
	it("drops a waiting retry when the view moves to another file or machine", async () => {
		const { slot, held } = machineAway();
		await act(async () => { renderer = create(createElement(RetryButton, { backend: held, target: "s\na.html" })); });
		const forA = vi.fn();
		retry(forA);
		await act(async () => { renderer!.update(createElement(RetryButton, { backend: held, target: "s\nb.html" })); });
		const other = machineAway();
		const forB = vi.fn();
		retry(forB);
		await act(async () => { renderer!.update(createElement(RetryButton, { backend: other.held, target: "s\nb.html" })); });
		await act(async () => { slot.set(daemon("tunnel")); other.slot.set(daemon("tunnel")); });
		await settle();
		expect(forA).not.toHaveBeenCalled();
		expect(forB).not.toHaveBeenCalled();
	});

	it("keeps only the latest press, and drops it on unmount", async () => {
		const { slot, held } = machineAway();
		await act(async () => { renderer = create(createElement(RetryButton, { backend: held, target: "s\na.html" })); });
		const first = vi.fn();
		const second = vi.fn();
		retry(first);
		retry(second);
		await act(async () => { slot.set(daemon("tunnel")); });
		await settle();
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledTimes(1);
		slot.set(null);
		const afterUnmount = vi.fn();
		retry(afterUnmount);
		act(() => renderer!.unmount());
		renderer = undefined;
		slot.set(daemon("lan"));
		await settle();
		expect(afterUnmount).not.toHaveBeenCalled();
	});
});

describe("useOpenWhenVerified", () => {
	type Opener = ReturnType<typeof useOpenWhenVerified<ArtifactSource>>;
	let opener: Opener;
	function Viewer({ backend }: { backend: ArtifactsBackend }) {
		opener = useOpenWhenVerified<ArtifactSource>(backend);
		return null;
	}
	const machineAway = () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		slot.set(null);
		return { slot, held };
	};
	const fresh = { uri: "http://tunnel/s/shot.png", headers: { Authorization: "Bearer machine-password" } };

	it("shows the open as pending while it waits for the connection, then opens the fresh source", async () => {
		vi.useFakeTimers();
		const { slot, held } = machineAway();
		await act(async () => { renderer = create(createElement(Viewer, { backend: held })); });
		const show = vi.fn();
		await act(async () => { opener.open("after", async () => fresh, show); });
		expect(opener.pending).toBe("after");
		expect(opener.failed).toBeUndefined();
		await act(async () => { slot.set(daemon("tunnel")); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(show).toHaveBeenCalledWith(fresh);
		expect(opener.pending).toBeUndefined();
		expect(opener.failed).toBeUndefined();
	});

	// A sustained outage: the tap must not do nothing for as long as it lasts.
	it("fails once the connection stays away too long, and a second tap tries again", async () => {
		vi.useFakeTimers();
		const { slot, held } = machineAway();
		await act(async () => { renderer = create(createElement(Viewer, { backend: held })); });
		const show = vi.fn();
		await act(async () => { opener.open("after", async () => fresh, show); });
		await act(async () => { await vi.advanceTimersByTimeAsync(HELD_WAIT_MS); });
		expect(opener.pending).toBeUndefined();
		expect(opener.failed).toBe("after");
		expect(show).not.toHaveBeenCalled();
		await act(async () => { opener.open("after", async () => fresh, show); });
		expect(opener.failed).toBeUndefined();
		expect(opener.pending).toBe("after");
		await act(async () => { slot.set(daemon("tunnel")); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(show).toHaveBeenCalledTimes(1);
	});

	it("fails when the verified connection cannot resolve the source", async () => {
		const slot = createLiveSlot<ArtifactsBackend>();
		slot.set(daemon("lan"));
		const held = holdArtifactsBackend(slot, slot.get()!, "machine-a");
		await act(async () => { renderer = create(createElement(Viewer, { backend: held })); });
		const show = vi.fn();
		await act(async () => { opener.open("before", async () => undefined, show); });
		expect(opener.failed).toBe("before");
		await act(async () => { opener.open("before", async () => { throw new Error("gone"); }, show); });
		expect(opener.failed).toBe("before");
		expect(show).not.toHaveBeenCalled();
	});

	it("drops an open replaced by another, or by leaving the screen, without a word", async () => {
		vi.useFakeTimers();
		const { slot, held } = machineAway();
		await act(async () => { renderer = create(createElement(Viewer, { backend: held })); });
		const first = vi.fn();
		const second = vi.fn();
		await act(async () => { opener.open("before", async () => fresh, first); });
		await act(async () => { opener.open("after", async () => fresh, second); });
		expect(opener.pending).toBe("after");
		await act(async () => { slot.set(daemon("tunnel")); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledTimes(1);
		expect(opener.failed).toBeUndefined();
		slot.set(null);
		const left = vi.fn();
		await act(async () => { opener.open("after", async () => fresh, left); });
		act(() => renderer!.unmount());
		renderer = undefined;
		await vi.advanceTimersByTimeAsync(HELD_WAIT_MS * 2);
		expect(left).not.toHaveBeenCalled();
	});
});

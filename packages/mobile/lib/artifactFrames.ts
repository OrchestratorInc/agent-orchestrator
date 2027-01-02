import type { SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { forgetOnCloudAccountChange } from "./cloud/accountCaches";

export type PosterFrame = { readonly __expo_shared_object_id__: number; readonly bytes: number; readonly uniform?: boolean };
type File = { backend: ArtifactsBackend; sessionId: string; path: string; galleryAppearance?: string };
type Dependencies = Set<string>;
type Cached = File & { image: PosterFrame; dependencies: Dependencies; closedVersion?: string };
type Start = (attempt: Attempt | undefined, previous?: Attempt) => void;
export type Attempt = {
	id: number;
	signal: AbortSignal;
	hasPreview: boolean;
	preparedPage?: Promise<string>;
	dependOn(path: string, listed?: boolean): boolean;
	painted(): void;
	keepLive(): void;
	finish(image?: PosterFrame, error?: unknown): void;
};
type Display = File & {
	image?: PosterFrame;
	borrowed?: boolean;
	dependencies: Dependencies;
	excluded?: Dependencies;
	mounted: Map<Start, boolean>;
	live: Map<Start, { controller: AbortController; attempt: Attempt }>;
	owner?: Start;
	delay?: ReturnType<typeof setTimeout>;
	cancel?(): void;
};

const frames = new Map<string, Cached>();
const pendingPages = new Map<string, File & { listedVersion: string; cancel(): void; take(signal: AbortSignal): Promise<string> | undefined }>();
const displays = new Map<string, Display>();
const runtime = Date.now();
const fallbackImages = new Map<string, File & { id: string }>();
export type GalleryImage = File & {
	id: string;
	listedVersion: string | undefined;
	revoked: boolean;
	ratio?: number;
	dataUri?: string;
	views: Map<symbol, () => void>;
	waiting: Set<() => void>;
};
const MAX_GALLERY_IMAGES = 256;
const galleryImages = new Map<string, GalleryImage>();
let pressure = 0;
const listeners = new Set<() => void>();
const scopes = new WeakMap<ArtifactsBackend, number>();
let nextScope = 0;
let bytes = 0;
const MAX_WORK = 48;
const MAX_LINKS = 128;
const MAX_PATH_LENGTH = 4096;
let retained = 0;
let running = 0;
let nextAttempt = 0;

function version(file: SessionArtifact) {
	return JSON.stringify([file.updatedAt, file.size, file.sha256]);
}

export function frameKey(backend: ArtifactsBackend, sessionId: string, file: SessionArtifact, appearance: string): string {
	if (!scopes.has(backend)) scopes.set(backend, ++nextScope);
	const identity = JSON.stringify([scopes.get(backend), sessionId, file.path, file.kind, appearance]);
	return identity + "\n" + version(file);
}

export function subscribeFrames(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

function paintedFrame(key: string) {
	const cached = frames.get(key);
	if (cached) return cached;
	const display = displays.get(key);
	return display?.image && !display.image.uniform ? display : undefined;
}

export function lastFrameKey(key: string | null, previous?: string) {
	if (!key) return;
	if (frames.has(key)) return key;
	const current = paintedFrame(key);
	if (previous && key.includes("\n") && previous.split("\n")[0] === key.split("\n")[0]) {
		const fallback = paintedFrame(previous);
		if (fallback && (!current || current.image === fallback.image)) return previous;
	}
	return current ? key : undefined;
}

function cachedFrame(key: string, previous?: string) {
	const source = lastFrameKey(key, previous);
	return source ? paintedFrame(source) : undefined;
}

export function readFrame(key: string, visible = false, previous?: string) {
	if (!visible) return frames.get(key)?.image;
	const display = displays.get(key);
	if (display && !display.mounted.size) return frames.get(key)?.image;
	return display ? display.image : cachedFrame(key, previous)?.image;
}

export function prepareFramePage(key: string, backend: ArtifactsBackend, sessionId: string, file: SessionArtifact) {
	const { path } = file;
	const listedVersion = version(file);
	if (pendingPages.has(key) || frames.has(key) || displays.has(key) || lists.get(listKey(backend, sessionId))?.paths?.get(path) !== listedVersion) return;
	const controller = new AbortController();
	let page: Promise<string> | undefined;
	let timer = setTimeout(() => {
		timer = setTimeout(cancel, 5000);
		page = backend.page(sessionId, path, controller.signal);
		void page.catch((error) => {
			if (pendingPages.get(key)?.cancel !== cancel) return;
			cancel();
			const lost = accessLost(error);
			if (lost) clearAccess(backend, sessionId, lost === "file" ? path : undefined);
		});
	}, 160);
	function cancel() {
		if (pendingPages.get(key)?.cancel !== cancel) return;
		pendingPages.delete(key);
		clearTimeout(timer);
		controller.abort();
	}
	pendingPages.set(key, {
		backend, sessionId, path, listedVersion, cancel,
		take(signal) {
			if (!page) {
				cancel();
				return;
			}
			pendingPages.delete(key);
			clearTimeout(timer);
			signal.addEventListener("abort", () => controller.abort(), { once: true });
			return page;
		},
	});
	return cancel;
}

export function fallbackImageKey(key: string, file: File) {
	const entry = fallbackImages.get(key) ?? { ...file, id: `poster-${runtime}-${++nextScope}` };
	fallbackImages.delete(key);
	fallbackImages.set(key, entry);
	if (fallbackImages.size > 24) fallbackImages.delete(fallbackImages.keys().next().value!);
	return entry.id;
}

function trimGallery(keep?: GalleryImage) {
	if (galleryImages.size <= MAX_GALLERY_IMAGES) return;
	for (const [key, image] of galleryImages) {
		if (image !== keep && !image.views.size && !image.waiting.size) galleryImages.delete(key);
		if (galleryImages.size <= MAX_GALLERY_IMAGES) return;
	}
}

export function galleryImage(backend: ArtifactsBackend, sessionId: string, file: SessionArtifact, request: string, cachedOnly: boolean) {
	const key = JSON.stringify([backend.key, sessionId, file.path, request]) + "\n" + version(file);
	const previous = galleryImages.get(key);
	if (cachedOnly && (!previous?.ratio || previous.revoked)) return;
	const restore = previous?.revoked && file.updatedAt && previous.listedVersion && previous.listedVersion === lists.get(listKey(backend, sessionId))?.paths?.get(file.path);
	const image: GalleryImage = previous && !previous.revoked ? previous : {
		backend, sessionId, path: file.path, id: restore ? previous.id : `gallery-${runtime}-${++nextScope}`,
		listedVersion: file.size > 0 ? version(file) : undefined, revoked: false, views: new Map(), waiting: new Set(),
	};
	galleryImages.delete(key);
	galleryImages.set(key, image);
	trimGallery(image);
	return image;
}

function denied(list: ActiveList | undefined, path: string) {
	return list?.denied === "all" || list?.denied?.has(path);
}

export function galleryAccessDenied(backend: ArtifactsBackend, sessionId: string, path: string) {
	return denied(lists.get(listKey(backend, sessionId)), path);
}

export function galleryImageState(image: GalleryImage | undefined, view?: symbol) {
	if (!image || image.revoked) return "unavailable";
	const list = lists.get(listKey(image.backend, image.sessionId));
	if (denied(list, image.path)) return "unavailable";
	const paths = list?.paths;
	const listed = paths?.get(image.path);
	if (listed === null || (paths && image.listedVersion && listed !== image.listedVersion)) return "unavailable";
	if (image.ratio) return "loaded";
	if (view && image.views.keys().next().value === view) return image.dataUri ? "ready-preview" : "ready";
	return image.dataUri ? "preview" : "waiting";
}

export function whenGalleryImageRelisted(image: GalleryImage, retry: () => void) {
	if (!image.backend.cloud || !image.listedVersion) return;
	const list = lists.get(listKey(image.backend, image.sessionId));
	if (!list || (image.revoked && !list.revokedImages?.has(image))) return;
	const waiting = list.waitingForRelist ??= new Set();
	const check = () => {
		if (denied(list, image.path) || list.paths?.get(image.path) !== image.listedVersion) return;
		waiting.delete(check);
		retry();
	};
	waiting.add(check);
	check();
	return () => { waiting.delete(check); };
}

export function watchGalleryImage(image: GalleryImage, view: symbol, notify: () => void, passive = false) {
	if (passive) {
		image.waiting.add(notify);
		return () => {
			image.waiting.delete(notify);
			trimGallery();
		};
	}
	image.views.set(view, notify);
	return () => {
		image.views.delete(view);
		if (!image.ratio) image.views.values().next().value?.();
		trimGallery();
	};
}

export function galleryImageLoaded(image: GalleryImage, width: number, height: number) {
	if (image.revoked || image.ratio) return;
	image.ratio = width > 0 && height > 0 ? width / height : 1;
	notifyGalleryImage(image);
}

export function galleryPreviewLoaded(image: GalleryImage, dataUri: string) {
	if (image.revoked || image.dataUri) return;
	image.dataUri = dataUri;
	notifyGalleryImage(image);
}

function notifyGalleryImage(image: GalleryImage) {
	image.views.forEach((notify) => notify());
	image.waiting.forEach((notify) => notify());
}

function revokeGalleryImage(key: string, image: GalleryImage, keepKey = false) {
	if (!keepKey) galleryImages.delete(key);
	const list = lists.get(listKey(image.backend, image.sessionId));
	if (list && image.backend.cloud) (list.revokedImages ??= new WeakSet()).add(image);
	image.revoked = true;
	image.dataUri = undefined;
	notifyGalleryImage(image);
}

export function trimFrames() {
	pressure++;
	pendingPages.forEach((page) => page.cancel());
	fallbackImages.clear();
	frames.clear();
	bytes = 0;
	listeners.forEach((notify) => notify());
}

function remove(key: string) {
	const cached = frames.get(key);
	if (cached) bytes -= cached.image.bytes;
	frames.delete(key);
}

function publish(key: string, file: Display, image: PosterFrame, standalone: boolean) {
	remove(key);
	const { backend, sessionId, path } = file;
	frames.set(key, { backend, sessionId, path, image, dependencies: new Set(file.dependencies), galleryAppearance: standalone ? file.galleryAppearance : undefined });
	bytes += image.bytes;
	while (frames.size > 24 || bytes > 12 << 20) remove(frames.keys().next().value!);
}

export function accessLost(error: unknown): "file" | "session" | undefined {
	for (let depth = 0; depth < 5 && error && typeof error === "object"; depth++) {
		const { status, code, cause } = error as { status?: number; code?: string; cause?: unknown };
		if (status === 404 || status === 410 || code === "CLOUD_ARTIFACT_GONE") return "file";
		if (status === 401 || status === 403 || code === "CLOUD_ARTIFACT_REFUSED") return "session";
		error = cause;
	}
}

function dropLive(display: Display, start: Start) {
	const live = display.live.get(start);
	if (!live) return;
	live.controller.abort();
	display.live.delete(start);
	retained--;
}

function invalidate(matches: (file: File, dependencies: Dependencies | undefined, key: string) => boolean, mode: "remove" | "clear" | ((path: string) => boolean)) {
	let changed = false;
	for (const [key, page] of pendingPages) if (matches(page, undefined, key)) page.cancel();
	for (const [key, file] of galleryImages) {
		if (!matches(file, undefined, key)) continue;
		if (mode === "remove" && lists.has(listKey(file.backend, file.sessionId))) continue;
		revokeGalleryImage(key, file);
	}
	for (const [key, file] of fallbackImages) if (matches(file, undefined, key)) fallbackImages.delete(key);
	for (const [key, file] of [...frames]) {
		if (!matches(file, file.dependencies, key)) continue;
		const listed = mode === "remove" && file.galleryAppearance && !file.closedVersion
			&& lists.get(listKey(file.backend, file.sessionId))?.paths?.get(file.path);
		if (listed && key.endsWith("\n" + listed)) {
			frames.delete(key);
			frames.set("closed:" + key, { ...file, closedVersion: listed });
		} else {
			remove(key);
		}
		changed = true;
	}
	for (const [key, display] of displays) {
		if (!matches(display, display.dependencies, key)) continue;
		if (mode === "remove") displays.delete(key);
		clearTimeout(display.delay);
		display.delay = undefined;
		display.cancel?.();
		display.image = undefined;
		display.excluded = typeof mode === "function" ? new Set([...display.dependencies].filter(mode)) : undefined;
		display.dependencies = new Set();
		display.mounted.forEach((_, start) => {
			dropLive(display, start);
			display.mounted.set(start, typeof mode === "function");
			start(undefined);
		});
		changed = true;
	}
	if (changed) listeners.forEach((notify) => notify());
	pump();
}

export function forgetFrames(matches?: (file: File) => boolean) {
	if (!matches) {
		lists.clear();
		pendingLists.forEach((requests) => requests.clear());
		pendingLists.clear();
	}
	invalidate(matches ?? (() => true), "remove");
}
forgetOnCloudAccountChange(() => forgetFrames());

export function clearAccess(backend: ArtifactsBackend, sessionId: string, path?: string) {
	const key = listKey(backend, sessionId);
	const list = lists.get(key);
	if (list) list.pairedFiles = undefined;
	if (list && backend.cloud) {
		list.gallery = undefined;
		if (!path) list.denied = "all";
		else if (list.denied !== "all") list.denied = (list.denied ?? new Set<string>()).add(path);
		pendingLists.get(key)?.clear();
	}
	const scoped = (file: File) => file.backend.key === backend.key && file.sessionId === sessionId;
	invalidate((file) => scoped(file) && (!path || file.path === path), "clear");
	if (path) invalidate((file, dependencies) => scoped(file) && !!dependencies?.has(path), (dependency) => dependency === path);
}

const pendingLists = new Map<string, Set<symbol>>();

type ActiveList = {
	users: number;
	galleryUsers: number;
	paths?: Map<string, string | null>;
	pairedFiles?: SessionArtifact[];
	denied?: Set<string> | "all";
	revokedImages?: WeakSet<GalleryImage>;
	waitingForRelist?: Set<() => void>;
	gallery?: { scope: object; files: SessionArtifact[]; current: boolean };
};
const lists = new Map<string, ActiveList>();

function listKey(backend: ArtifactsBackend, sessionId: string) {
	return JSON.stringify([backend.key, sessionId]);
}

export function activeGallery(backend: ArtifactsBackend, sessionId: string) {
	const gallery = lists.get(listKey(backend, sessionId))?.gallery;
	if (gallery && gallery.scope === backend.galleryScope) return gallery.files;
}

export function retainFrameList(backend: ArtifactsBackend, sessionId: string) {
	const key = listKey(backend, sessionId);
	const list: ActiveList = lists.get(key) ?? { users: 0, galleryUsers: 0 };
	list.users++;
	if (backend.galleryScope) list.galleryUsers++;
	lists.set(key, list);
	return () => {
		list.users--;
		if (backend.galleryScope) {
			list.galleryUsers--;
			if (list.galleryUsers === 0) list.gallery = undefined;
		}
		if (!list.users && lists.get(key) === list) {
			lists.delete(key);
			for (const [id, image] of galleryImages) {
				if (image.backend.key !== backend.key || image.sessionId !== sessionId) continue;
				const reusable = backend.cloud && !!image.ratio && !!image.listedVersion && list.paths?.get(image.path) === image.listedVersion;
				revokeGalleryImage(id, image, reusable);
			}
		}
	};
}

export async function removeArtifact(backend: ArtifactsBackend, sessionId: string, artifact: SessionArtifact) {
	const scope = listKey(backend, sessionId);
	const release = retainFrameList(backend, sessionId);
	const list = lists.get(scope)!;
	const before = list.paths;
	try {
		await backend.remove(sessionId, artifact.path);
		if (lists.get(scope) !== list) return;
		applyDeletion(backend, sessionId, artifact, list.paths, list.paths !== before);
	} finally {
		release();
	}
}

function applyDeletion(backend: ArtifactsBackend, sessionId: string, artifact: SessionArtifact, paths: Map<string, string | null> | undefined, refreshed: boolean) {
	const current = refreshed ? paths?.get(artifact.path) : undefined;
	const successor = current && current !== version(artifact) ? current : undefined;
	if (!successor) {
		paths?.set(artifact.path, null);
		clearAccess(backend, sessionId, artifact.path);
		return;
	}
	const scoped = (file: File) => file.backend.key === backend.key && file.sessionId === sessionId;
	for (const [key, display] of displays) {
		if (scoped(display) && display.path === artifact.path && display.borrowed && key.endsWith("\n" + successor)) {
			display.image = undefined;
			display.borrowed = false;
			if (!display.owner) display.mounted.forEach((_, start) => display.mounted.set(start, true));
			listeners.forEach((notify) => notify());
		}
	}
	invalidate((file, _, key) => scoped(file) && file.path === artifact.path && !key.endsWith("\n" + successor), "clear");
	invalidate((file, dependencies) => scoped(file) && !!dependencies?.has(artifact.path), () => false);
}

export function beginFrameList(backend: ArtifactsBackend, sessionId: string) {
	const key = listKey(backend, sessionId);
	const owner = lists.get(key);
	const requests = pendingLists.get(key) ?? new Set<symbol>();
	const token = Symbol();
	requests.add(token);
	pendingLists.set(key, requests);
	function cancel() {
		requests.delete(token);
		if (!requests.size && pendingLists.get(key) === requests) pendingLists.delete(key);
	}
	return {
		cancel,
		current: () => requests.has(token),
		overtaken: () => !requests.has(token) && !!owner?.paths && !owner.denied && lists.get(key) === owner,
		currentFiles() {
			if (!backend.cloud) return owner?.pairedFiles?.map(({ shareUrl, shareAccess, ...file }) => file);
			const gallery = owner?.gallery;
			if (gallery?.current && gallery.scope === backend.galleryScope) return gallery.files;
		},
		accept(files: SessionArtifact[]) {
			if (!requests.has(token)) return;
			for (const older of requests) {
				if (older === token) break;
				requests.delete(older);
			}
			cancel();
			const paths = new Map(files.map((file) => [file.path, version(file)]));
			const list = lists.get(key);
			if (list) {
				list.paths = paths;
				list.denied = undefined;
				if (!backend.cloud) list.pairedFiles = files;
				if (backend.galleryScope && list.galleryUsers) list.gallery = { scope: backend.galleryScope, files, current: true };
				else if (list.gallery?.files.some((file) => paths.get(file.path) !== version(file))) list.gallery = undefined;
				else if (list.gallery) list.gallery.current = false;
			}
			const scoped = (file: File) => file.backend.key === backend.key && file.sessionId === sessionId;
			invalidate((file) => {
				if (!scoped(file)) return false;
				if ("closedVersion" in file && file.closedVersion) return paths.get(file.path) !== file.closedVersion;
				if ("listedVersion" in file) return !!file.listedVersion && paths.get(file.path) !== file.listedVersion;
				return !paths.has(file.path);
			}, "clear");
			invalidate((file, dependencies) => scoped(file) && !!dependencies && [...dependencies].some((path) => !paths.has(path)), (path) => !paths.has(path));
			list?.waitingForRelist?.forEach((check) => check());
			if (!list || !backend.galleryScope) return;
			for (const [id, cached] of frames) {
				if (!cached.closedVersion || !cached.galleryAppearance || !scoped(cached)) continue;
				const entry = files.find((file) => file.path === cached.path);
				if (!entry || cached.backend.galleryScope !== backend.galleryScope
					|| id !== "closed:" + frameKey(cached.backend, sessionId, entry, cached.galleryAppearance)) {
					remove(id);
					continue;
				}
				const next = frameKey(backend, sessionId, entry, cached.galleryAppearance);
				if (frames.has(next) || displays.has(next)) {
					remove(id);
					continue;
				}
				frames.delete(id);
				frames.set(next, { ...cached, backend, closedVersion: undefined });
			}
		},
	};
}

function pump() {
	for (const [key, display] of displays) {
		if (running >= 3 || retained + running >= MAX_WORK) break;
		if (display.owner || display.delay) continue;
		const scope = listKey(display.backend, display.sessionId);
		if (lists.get(scope)?.paths?.get(display.path) === null) continue;
		const owner = [...display.mounted].find(([start, requested]) =>
			requested && (retained + running < MAX_WORK - 1 || display.live.has(start)))?.[0];
		if (!owner) continue;
		const dependencies = new Set<string>();
		const controller = new AbortController();
		const generation = pressure;
		let painted = false;
		let standalone = true;
		display.owner = owner;
		running++;

		function release() {
			clearTimeout(timer);
			running--;
			display.owner = undefined;
			display.cancel = undefined;
		}

		const attempt: Attempt = {
			id: ++nextAttempt,
			signal: controller.signal,
			hasPreview: !!display.image || display.live.has(owner),
			preparedPage: pendingPages.get(key)?.take(controller.signal),
			dependOn(path, listed = true) {
				standalone = false;
				if (controller.signal.aborted || display.excluded?.has(path)) return false;
				const paths = lists.get(scope)?.paths;
				if (paths && (paths.get(path) === null || (listed && !paths.has(path)))) return false;
				if (!listed) return true;
				if (path.length > MAX_PATH_LENGTH || (display.dependencies.size >= MAX_LINKS && !display.dependencies.has(path))) return false;
				dependencies.add(path);
				display.dependencies.add(path);
				return true;
			},
			painted() { painted = true; },
			keepLive() {
				if (controller.signal.aborted || display.owner !== owner || display.live.get(owner)?.attempt === attempt) return;
				if (display.image) return attempt.finish();
				release();
				display.mounted.set(owner, false);
				dropLive(display, owner);
				display.live.set(owner, { controller, attempt });
				retained++;
				owner(attempt);
				pump();
			},
			finish(image, error) {
				if (controller.signal.aborted) return;
				const lost = accessLost(error);
				if (lost) {
					clearAccess(display.backend, display.sessionId, lost === "file" ? display.path : undefined);
					return;
				}
				if (display.live.get(owner)?.attempt === attempt) {
					if (!image && !display.owner) {
						dropLive(display, owner);
						owner(undefined);
						pump();
					}
					return;
				}
				if (image && !(image.bytes > 0 && image.bytes <= 2 << 20)) return attempt.keepLive();
				display.cancel?.();
				if (image && (!image.uniform || (!display.image && !display.live.size))) {
					display.image = image;
					display.borrowed = false;
					display.dependencies = dependencies;
					if (!image.uniform && generation === pressure) publish(key, display, image, standalone);
					display.live.forEach((_, start) => { dropLive(display, start); start(undefined); });
					listeners.forEach((notify) => notify());
				}
				display.mounted.forEach((requested, start) => {
					if (!requested) return;
					display.mounted.set(start, false);
					start(display.live.get(start)?.attempt);
				});
				pump();
			},
		};
		const timer = setTimeout(() => painted ? attempt.keepLive() : attempt.finish(), 30000);
		display.cancel = () => { controller.abort(); release(); };
		owner(attempt, display.live.get(owner)?.attempt);
	}
}

export function retryFrame(key: string, start: Start) {
	const display = displays.get(key);
	if (!display?.mounted.has(start) || display.owner || (display.mounted.get(start) && !display.delay)) return;
	clearTimeout(display.delay);
	display.delay = undefined;
	display.excluded = undefined;
	display.mounted.set(start, true);
	displays.delete(key);
	displays.set(key, display);
	pump();
}

export function refreshFrame(key: string, file: File, start: Start, options?: { previous?: string; deferWarm?: boolean }) {
	const cached = frames.get(key);
	if (cached) {
		frames.delete(key);
		frames.set(key, cached);
	}
	let display = displays.get(key);
	if (!display) {
		const source = cachedFrame(key, options?.previous);
		display = { ...file, image: source?.image, borrowed: !!source && !cached, dependencies: new Set(source?.dependencies), mounted: new Map(), live: new Map() };
		displays.set(key, display);
		if (cached && options?.deferWarm) {
			const pending = display;
			pending.delay = setTimeout(() => {
				pending.delay = undefined;
				pump();
			}, 180);
		}
	}
	display.mounted.set(start, true);
	pump();
	return () => {
		if (displays.get(key) !== display) return;
		display.mounted.delete(start);
		dropLive(display, start);
		if (!display.mounted.size) {
			clearTimeout(display.delay);
			display.delay = undefined;
			if (display.image && !display.image.uniform && !frames.has(key)) {
				// Keep the visible frame through the next keyed layout effect in this commit.
				queueMicrotask(() => {
					if (!display.mounted.size && displays.get(key) === display) displays.delete(key);
				});
			} else {
				displays.delete(key);
			}
		}
		if (display.owner === start) display.cancel?.();
		pump();
	};
}

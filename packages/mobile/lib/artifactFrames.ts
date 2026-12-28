import type { SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { forgetOnCloudAccountChange } from "./cloud/accountCaches";

export type PosterFrame = { readonly __expo_shared_object_id__: number; readonly bytes: number; readonly uniform?: boolean };
type File = { backend: ArtifactsBackend; sessionId: string; path: string };
type Dependencies = Set<string>;
type Cached = File & { image: PosterFrame; dependencies: Dependencies };
type Start = (attempt: Attempt | undefined, previous?: Attempt) => void;
export type Attempt = {
	id: number;
	signal: AbortSignal;
	hasPreview: boolean;
	dependOn(path: string, listed?: boolean): boolean;
	painted(): void;
	keepLive(): void;
	finish(image?: PosterFrame, error?: unknown): void;
};
type Display = File & {
	image?: PosterFrame;
	dependencies: Dependencies;
	excluded?: Dependencies;
	mounted: Map<Start, boolean>;
	live: Map<Start, { controller: AbortController; attempt: Attempt }>;
	owner?: Start;
	delay?: ReturnType<typeof setTimeout>;
	cancel?(): void;
};

const frames = new Map<string, Cached>();
const displays = new Map<string, Display>();
const runtime = Date.now();
const fallbackImages = new Map<string, File & { id: string }>();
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

export function frameKey(backend: ArtifactsBackend, sessionId: string, file: SessionArtifact, appearance: string): string {
	if (!scopes.has(backend)) scopes.set(backend, ++nextScope);
	const identity = JSON.stringify([scopes.get(backend), sessionId, file.path, file.kind, appearance]);
	return identity + "\n" + JSON.stringify([file.updatedAt, file.size]);
}

export function subscribeFrames(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

function cachedFrame(key: string, previous?: string) {
	const exact = frames.get(key);
	if (exact || !previous || !key.includes("\n") || previous.split("\n")[0] !== key.split("\n")[0]) return exact;
	return frames.get(previous);
}

export function readFrame(key: string, visible = false, previous?: string) {
	const display = visible && displays.get(key);
	return display ? display.image : cachedFrame(key, visible ? previous : undefined)?.image;
}

export function fallbackImageKey(key: string, file: File) {
	const entry = fallbackImages.get(key) ?? { ...file, id: `poster-${runtime}-${++nextScope}` };
	fallbackImages.delete(key);
	fallbackImages.set(key, entry);
	if (fallbackImages.size > 24) fallbackImages.delete(fallbackImages.keys().next().value!);
	return entry.id;
}

export function trimFrames() {
	pressure++;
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

function publish(key: string, file: Display, image: PosterFrame) {
	remove(key);
	frames.set(key, { backend: file.backend, sessionId: file.sessionId, path: file.path, image, dependencies: new Set(file.dependencies) });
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

function invalidate(matches: (file: File, dependencies?: Dependencies) => boolean, mode: "remove" | "clear" | ((path: string) => boolean)) {
	let changed = false;
	for (const [key, file] of fallbackImages) if (matches(file)) fallbackImages.delete(key);
	for (const [key, file] of frames) {
		if (!matches(file, file.dependencies)) continue;
		remove(key);
		changed = true;
	}
	for (const [key, display] of displays) {
		if (!matches(display, display.dependencies)) continue;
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

export function forgetFrames(matches: (file: File) => boolean = () => true) {
	invalidate(matches, "remove");
}
forgetOnCloudAccountChange(() => forgetFrames());

export function clearAccess(backend: ArtifactsBackend, sessionId: string, path?: string) {
	const scoped = (file: File) => file.backend.key === backend.key && file.sessionId === sessionId;
	invalidate((file) => scoped(file) && (!path || file.path === path), "clear");
	if (path) invalidate((file, dependencies) => scoped(file) && !!dependencies?.has(path), (dependency) => dependency === path);
}

const pendingLists = new Map<string, Set<symbol>>();

export function beginFrameList(backend: ArtifactsBackend, sessionId: string) {
	const key = JSON.stringify([backend.key, sessionId]);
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
		accept(files: SessionArtifact[]) {
			if (!requests.has(token)) return;
			for (const older of requests) {
				if (older === token) break;
				requests.delete(older);
			}
			cancel();
			const paths = new Set(files.map((file) => file.path));
			const scoped = (file: File) => file.backend.key === backend.key && file.sessionId === sessionId;
			invalidate((file) => scoped(file) && !paths.has(file.path), "clear");
			invalidate((file, dependencies) => scoped(file) && !!dependencies && [...dependencies].some((path) => !paths.has(path)), (path) => !paths.has(path));
		},
	};
}

function pump() {
	for (const [key, display] of displays) {
		if (running >= 3) break;
		if (display.owner || display.delay) continue;
		const owner = [...display.mounted].find(([, requested]) => requested)?.[0];
		if (!owner) continue;
		const retryReserve = display.live.has(owner) ? 0 : 1;
		if (retained + running >= MAX_WORK - retryReserve) continue;
		const dependencies = new Set<string>();
		const controller = new AbortController();
		const generation = pressure;
		let painted = false;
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
			dependOn(path, listed = true) {
				if (controller.signal.aborted || display.excluded?.has(path)) return false;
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
					display.dependencies = dependencies;
					if (!image.uniform && generation === pressure) publish(key, display, image);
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
		display = { ...file, image: source?.image, dependencies: new Set(source?.dependencies), mounted: new Map(), live: new Map() };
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
			displays.delete(key);
		}
		if (display.owner === start) display.cancel?.();
		pump();
	};
}

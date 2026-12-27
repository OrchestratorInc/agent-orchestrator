import type { SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { forgetOnCloudAccountChange } from "./cloud/accountCaches";

export type PosterFrame = { readonly __expo_shared_object_id__: number; readonly bytes: number; readonly uniform?: boolean };
type File = { backend: ArtifactsBackend; sessionId: string; path: string };
type Cached = File & { image: PosterFrame };
type Start = (attempt: Attempt | undefined) => void;
export type Attempt = {
	id: number;
	signal: AbortSignal;
	painted(): void;
	keepLive(): void;
	finish(image?: PosterFrame, error?: unknown): void;
};
type Display = File & {
	image?: PosterFrame;
	mounted: Set<Start>;
	waiting: Set<Start>;
	live: Map<Start, AbortController>;
	owner?: Start;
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
let running = 0;
let nextAttempt = 0;

export function frameKey(backend: ArtifactsBackend, sessionId: string, file: SessionArtifact, appearance: string): string {
	if (!scopes.has(backend)) scopes.set(backend, ++nextScope);
	return JSON.stringify([scopes.get(backend), sessionId, file.path, file.kind, file.updatedAt, file.size, appearance]);
}

export function subscribeFrames(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

export function readFrame(key: string, visible = false) {
	return (visible ? displays.get(key)?.image : undefined) ?? frames.get(key)?.image;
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

function publish(key: string, file: File, image: PosterFrame) {
	remove(key);
	frames.set(key, { backend: file.backend, sessionId: file.sessionId, path: file.path, image });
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

export function forgetFrames(matches: (file: File) => boolean = () => true) {
	let changed = false;
	for (const [key, file] of fallbackImages) if (matches(file)) fallbackImages.delete(key);
	for (const [key, file] of frames) {
		if (!matches(file)) continue;
		remove(key);
		changed = true;
	}
	for (const [key, display] of displays) {
		if (!matches(display)) continue;
		displays.delete(key);
		display.cancel?.();
		display.live.forEach((controller) => controller.abort());
		display.mounted.forEach((start) => start(undefined));
		changed = true;
	}
	if (changed) listeners.forEach((notify) => notify());
	pump();
}
forgetOnCloudAccountChange(() => forgetFrames());

function pump() {
	for (const [key, display] of displays) {
		if (running >= 3) break;
		if (display.owner) continue;
		const owner = display.waiting.values().next().value;
		if (!owner) continue;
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
			painted() { painted = true; },
			keepLive() {
				if (controller.signal.aborted || display.owner !== owner) return;
				if (display.image) return attempt.finish();
				release();
				display.waiting.delete(owner);
				display.live.set(owner, controller);
				pump();
			},
			finish(image, error) {
				if (controller.signal.aborted) return;
				const lost = accessLost(error);
				if (lost) {
					forgetFrames((file) => file.backend.key === display.backend.key && file.sessionId === display.sessionId && (lost === "session" || file.path === display.path));
					return;
				}
				if (display.owner !== owner) {
					if (!image && display.live.delete(owner)) {
						controller.abort();
						owner(undefined);
					}
					return;
				}
				if (image && !(image.bytes > 0 && image.bytes <= 2 << 20)) return attempt.keepLive();
				display.cancel?.();
				if (image && (!image.uniform || !display.image)) {
					display.image = image;
					if (!image.uniform && generation === pressure) publish(key, display, image);
					display.live.forEach((live, start) => { live.abort(); start(undefined); });
					display.live.clear();
					listeners.forEach((notify) => notify());
				}
				display.waiting.forEach((start) => start(undefined));
				display.waiting.clear();
				pump();
			},
		};
		const timer = setTimeout(() => painted ? attempt.keepLive() : attempt.finish(), 30000);
		display.cancel = () => { controller.abort(); release(); };
		owner(attempt);
	}
}

export function retryFrame(key: string, start: Start) {
	const display = displays.get(key);
	if (!display?.mounted.has(start) || display.owner || display.live.size) return;
	display.waiting.add(start);
	pump();
}

export function refreshFrame(key: string, file: File, start: Start) {
	const cached = frames.get(key);
	if (cached) {
		frames.delete(key);
		frames.set(key, cached);
	}
	let display = displays.get(key);
	if (!display) {
		display = { ...file, image: cached?.image, mounted: new Set(), waiting: new Set(), live: new Map() };
		displays.set(key, display);
	}
	display.mounted.add(start);
	display.waiting.add(start);
	pump();
	return () => {
		if (displays.get(key) !== display) return;
		display.mounted.delete(start);
		display.waiting.delete(start);
		display.live.get(start)?.abort();
		display.live.delete(start);
		if (!display.mounted.size) displays.delete(key);
		if (display.owner === start) display.cancel?.();
		pump();
	};
}

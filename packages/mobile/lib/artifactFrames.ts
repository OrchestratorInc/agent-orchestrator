import type { SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { forgetOnCloudAccountChange } from "./cloud/accountCaches";

export type PosterFrame = { readonly __expo_shared_object_id__: number; readonly bytes: number };
type File = { backend: ArtifactsBackend; sessionId: string; path: string };
type Cached = File & { image: PosterFrame };
type Start = (attempt: Attempt | undefined) => void;
export type Attempt = {
	id: number;
	signal: AbortSignal;
	finish(image?: PosterFrame, error?: unknown): void;
};
type Job = File & { waiting: Set<Start>; owner?: Start; cancel?(): void };

const frames = new Map<string, Cached>();
const jobs = new Map<string, Job>();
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

export function readFrame(key: string) {
	return frames.get(key)?.image;
}

function remove(key: string) {
	const cached = frames.get(key);
	if (cached) bytes -= cached.image.bytes;
	frames.delete(key);
}

function publish(key: string, file: File, image: PosterFrame) {
	if (!(image.bytes > 0 && image.bytes <= 2 << 20)) return;
	remove(key);
	frames.set(key, { backend: file.backend, sessionId: file.sessionId, path: file.path, image });
	bytes += image.bytes;
	while (frames.size > 24 || bytes > 12 << 20) remove(frames.keys().next().value!);
	listeners.forEach((notify) => notify());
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
	const count = frames.size;
	for (const [key, file] of frames) if (matches(file)) remove(key);
	for (const [key, job] of jobs) {
		if (!matches(job)) continue;
		jobs.delete(key);
		job.cancel?.();
		job.waiting.forEach((start) => start(undefined));
	}
	if (count !== frames.size) listeners.forEach((notify) => notify());
	pump();
}
forgetOnCloudAccountChange(() => forgetFrames());

function pump() {
	for (const [key, job] of jobs) {
		if (running >= 3) break;
		if (job.owner) continue;
		const owner = job.waiting.values().next().value;
		if (!owner) continue;
		const controller = new AbortController();
		job.owner = owner;
		running++;
		const attempt: Attempt = {
			id: ++nextAttempt,
			signal: controller.signal,
			finish(image, error) {
				if (controller.signal.aborted) return;
				const lost = accessLost(error);
				if (lost) {
					forgetFrames((file) => file.backend.key === job.backend.key && file.sessionId === job.sessionId && (lost === "session" || file.path === job.path));
					return;
				}
				jobs.delete(key);
				job.cancel?.();
				if (image) publish(key, job, image);
				job.waiting.forEach((start) => start(undefined));
				pump();
			},
		};
		const timer = setTimeout(() => attempt.finish(), 30000);
		job.cancel = () => {
			clearTimeout(timer);
			controller.abort();
			running--;
			job.owner = undefined;
			job.cancel = undefined;
		};
		owner(attempt);
	}
}

export function refreshFrame(key: string, file: File, start: Start) {
	const cached = frames.get(key);
	if (cached) {
		frames.delete(key);
		frames.set(key, cached);
	}
	let job = jobs.get(key);
	if (!job) {
		if (jobs.size >= 48) return () => {};
		job = { ...file, waiting: new Set() };
		jobs.set(key, job);
	}
	job.waiting.add(start);
	pump();
	return () => {
		if (jobs.get(key) !== job) return;
		job.waiting.delete(start);
		if (!job.waiting.size) jobs.delete(key);
		if (job.owner === start) job.cancel?.();
		pump();
	};
}

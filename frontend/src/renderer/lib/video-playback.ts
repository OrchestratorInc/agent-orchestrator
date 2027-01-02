import { baseUrlForHost, connectedHosts } from "./host-clients";

/** One frame at 30 fps: what , and . step by when the file's frame rate is unknown. */
export const FRAME_STEP_SECONDS = 1 / 30;

/** Where `amount` sits on a 0–`max` track, as a CSS percentage. */
export function trackPercent(amount: number, max: number): string {
	return `${max > 0 ? Math.min(Math.max(amount / max, 0), 1) * 100 : 0}%`;
}

const SCRUB_IDLE_MS = 80;
const queuedSeek = new WeakMap<HTMLVideoElement, { target: number; timer: number }>();

function onSeeked(this: HTMLVideoElement): void {
	const next = queuedSeek.get(this)?.target;
	dropQueuedSeek(this);
	if (next !== undefined && Math.abs(this.currentTime - next) > 0.001) seekVideo(this, next);
}

export function seekVideo(video: HTMLVideoElement, to: number): void {
	if (!video.seeking) {
		dropQueuedSeek(video);
		video.currentTime = to;
		return;
	}
	const queued = queuedSeek.get(video);
	if (queued) window.clearTimeout(queued.timer);
	video.addEventListener("seeked", onSeeked);

	// After scrubbing stops, a buffered frame needn't wait for a distant download.
	const timer = window.setTimeout(() => {
		if (!video.seeking) return;
		const ranges = bufferedRanges(video);
		const buffered = (time: number) => ranges.some(([start, end]) => start <= time && time < end);
		if (!buffered(to) || buffered(video.currentTime)) return;
		dropQueuedSeek(video);
		video.currentTime = to;
	}, SCRUB_IDLE_MS);
	queuedSeek.set(video, { target: to, timer });
}

/** Shows the playhead at `to` without loading its frame, until seekVideo does. */
export function holdSeek(video: HTMLVideoElement, to: number): void {
	dropQueuedSeek(video);
	queuedSeek.set(video, { target: to, timer: 0 });
}

const HOST_ARTIFACT_ORIGIN = /^http:\/\/ao-preview-[0-9a-f]{32}\.localhost[:/]/;

/** Whether a video is read from another computer, over a connection slower than this one's disk. */
export function isDistantVideo(src: string): boolean {
	return HOST_ARTIFACT_ORIGIN.test(src) || connectedHosts().some((host) => src.startsWith(`${baseUrlForHost(host)}/`));
}

/** Where a daemon answers an artifact video with the copy that plays best. */
export function playbackUrl(src: string): string {
	if (src.includes("artifactVersion=")) return src;
	return `${src}${src.includes("?") ? "&" : "?"}playback=1`;
}

const reloadedAt = new WeakMap<HTMLVideoElement, number>();

/**
 * After a load error: gets the address again, reloads once and carries on from
 * the same moment. Answers false when that moment has failed before.
 */
export async function reloadVideo(video: HTMLVideoElement, getAddress: () => Promise<string | undefined>): Promise<boolean> {
	const last = reloadedAt.get(video);
	// A reload that failed too is still at 0, not at the moment it was for.
	const at = last !== undefined && video.readyState === 0 ? last : seekTarget(video);
	const playing = !video.paused;
	if (last !== undefined && Math.abs(last - at) < 1) return false;
	reloadedAt.set(video, at);
	const address = await getAddress().catch(() => undefined);
	if (!video.isConnected) return true;
	if (!address) return false;
	if (at > 0) video.addEventListener("loadedmetadata", () => { video.currentTime = at; }, { once: true });
	video.src = address;
	if (playing) void Promise.resolve(video.play()).catch(() => {});
	return true;
}

export function dropQueuedSeek(video: HTMLVideoElement): void {
	const queued = queuedSeek.get(video);
	if (!queued) return;
	window.clearTimeout(queued.timer);
	video.removeEventListener("seeked", onSeeked);
	queuedSeek.delete(video);
}

/** Where a seek in flight will land, or the playhead. */
export function seekTarget(video: HTMLVideoElement): number {
	return queuedSeek.get(video)?.target ?? video.currentTime;
}

export type BufferedRange = readonly [start: number, end: number];

/** Every stretch of the file loaded so far, in seconds. */
export function bufferedRanges(video: HTMLVideoElement): BufferedRange[] {
	const ranges = video.buffered;
	const out: BufferedRange[] = [];
	if (!ranges) return out;
	for (let index = 0; index < ranges.length; index++) out.push([ranges.start(index), ranges.end(index)]);
	return out;
}

export function sameRanges(a: readonly BufferedRange[], b: readonly BufferedRange[]): boolean {
	if (a.length !== b.length) return false;
	// A quarter second is below what a track a few hundred pixels long can show.
	return a.every((range, index) => Math.abs(range[0] - b[index]![0]) < 0.25 && Math.abs(range[1] - b[index]![1]) < 0.25);
}

/**
 * Hidden panes, and a whole session's view kept in a hidden React <Activity>,
 * stay mounted with `display: none`. Chromium can drop a paused video's last
 * frame from the compositor while it is hidden, so it shows black when it comes
 * back until something seeks or plays. A seek to where it already is paints it
 * again; it only runs for an element that has a frame to show.
 */
export function repaintPausedFrame(video: HTMLVideoElement): void {
	if (!video.paused || video.seeking || video.readyState < 2) return;
	const at = video.currentTime;
	video.currentTime = at;
}

/** Stops a video's download now and lets its decoder go. */
export function releaseVideo(video: HTMLVideoElement): void {
	// Never loaded (or a test DOM without a media pipeline): nothing to release.
	if (video.networkState === HTMLMediaElement.NETWORK_EMPTY) return;
	video.removeAttribute("src");
	video.load();
}

/**
 * A <video> taken out of the page keeps downloading until it is garbage
 * collected. The daemon speaks HTTP/1.1, where the renderer gets six
 * connections to it, shared with every API request: a few players left behind
 * by switching sessions or files starve the next one, which then stalls. Call
 * this when a player's element goes away; one that is only hidden (still in
 * the document, as a hidden <Activity> keeps it) is left alone.
 */
export function releaseDetachedVideo(video: HTMLVideoElement): void {
	window.setTimeout(() => {
		if (!video.isConnected) releaseVideo(video);
	}, 0);
}

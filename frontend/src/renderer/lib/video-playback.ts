/** One frame at 30 fps: what , and . step by when the file's frame rate is unknown. */
export const FRAME_STEP_SECONDS = 1 / 30;

/** Where `amount` sits on a 0–`max` track, as a CSS percentage. */
export function trackPercent(amount: number, max: number): string {
	return `${max > 0 ? Math.min(Math.max(amount / max, 0), 1) * 100 : 0}%`;
}

const queuedSeek = new WeakMap<HTMLVideoElement, number>();

/**
 * Moves the playhead. A scrub sends a seek per pointer move, and each one asks
 * the decoder for a new frame; setting currentTime for all of them queues
 * decodes behind each other, which is what made scrubbing stall. While the
 * element is still seeking, only the latest target is kept, and it is applied
 * when the current seek lands.
 */
export function seekVideo(video: HTMLVideoElement, to: number): void {
	if (!video.seeking) {
		queuedSeek.delete(video);
		video.currentTime = to;
		return;
	}
	if (!queuedSeek.has(video)) {
		video.addEventListener("seeked", () => {
			const next = queuedSeek.get(video);
			queuedSeek.delete(video);
			if (next !== undefined && Math.abs(video.currentTime - next) > 0.001) seekVideo(video, next);
		}, { once: true });
	}
	queuedSeek.set(video, to);
}

/** Forgets a queued seek: a reload aborts the seek it waited behind, and a direct jump supersedes it. */
export function dropQueuedSeek(video: HTMLVideoElement): void {
	queuedSeek.delete(video);
}

/** Where a seek in flight will land, or the playhead. */
export function seekTarget(video: HTMLVideoElement): number {
	return queuedSeek.get(video) ?? video.currentTime;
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

import { afterEach, describe, expect, it, vi } from "vitest";
import { bufferedRanges, dropQueuedSeek, sameRanges, seekTarget, seekVideo } from "./video-playback";

/** A video element whose seeks land only when the test says so. */
function seekableVideo(bufferedUntil = 0) {
	const video = document.createElement("video");
	if (bufferedUntil) Object.defineProperty(video, "buffered", { value: { length: 1, start: () => 0, end: () => bufferedUntil } });
	let seeking = false;
	let time = 0;
	const sets: number[] = [];
	Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking });
	Object.defineProperty(video, "currentTime", {
		configurable: true,
		get: () => time,
		set: (value: number) => {
			time = value;
			seeking = true;
			sets.push(value);
		},
	});
	const land = () => {
		seeking = false;
		video.dispatchEvent(new Event("seeked"));
	};
	return { video, sets, land };
}

describe("seekVideo", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps only the latest of a burst of seeks while one is decoding", () => {
		const { video, sets, land } = seekableVideo();
		seekVideo(video, 1);
		// A scrub: three more moves before the first frame decodes.
		seekVideo(video, 2);
		seekVideo(video, 3);
		seekVideo(video, 4);
		expect(sets).toEqual([1]);
		expect(seekTarget(video)).toBe(4);
		land();
		expect(sets).toEqual([1, 4]);
		land();
		expect(sets).toEqual([1, 4]);
		expect(seekTarget(video)).toBe(4);
	});

	it("returns to the latest buffered frame after a scrub without waiting for a stalled seek", () => {
		vi.useFakeTimers();
		const { video, sets, land } = seekableVideo(10);
		seekVideo(video, 70);
		for (let i = 0; i < 20; i++) {
			seekVideo(video, i % 2 ? 80 : 2);
			vi.advanceTimersByTime(10);
		}
		vi.advanceTimersByTime(200);
		expect(sets).toEqual([70]);
		seekVideo(video, 3);
		vi.advanceTimersByTime(50);
		seekVideo(video, 4);
		vi.advanceTimersByTime(50);
		expect(seekTarget(video)).toBe(4);
		expect(sets).toEqual([70]);
		vi.advanceTimersByTime(100);
		expect(sets).toEqual([70, 4]);
		seekVideo(video, 4.5);
		video.dispatchEvent(new Event("seeked"));
		expect(seekTarget(video)).toBe(4.5);
		seekVideo(video, 5);
		vi.advanceTimersByTime(200);
		expect(sets).toEqual([70, 4]);
		land();
		expect(sets).toEqual([70, 4, 5]);
	});

	it("seeks at once when nothing is decoding, dropping a stale queued target", () => {
		const { video, sets, land } = seekableVideo();
		seekVideo(video, 1);
		seekVideo(video, 2);
		// The source changed under the queued seek: the next seek starts fresh.
		Object.defineProperty(video, "seeking", { configurable: true, get: () => false });
		seekVideo(video, 7);
		expect(sets).toEqual([1, 7]);
		land();
		expect(sets).toEqual([1, 7]);
	});

	it("drops a queued seek, so a reload or a direct jump isn't followed by an older target", () => {
		vi.useFakeTimers();
		const { video, sets, land } = seekableVideo(1);
		seekVideo(video, 1);
		seekVideo(video, 0);
		dropQueuedSeek(video);
		vi.advanceTimersByTime(200);
		expect(seekTarget(video)).toBe(1);
		land();
		expect(sets).toEqual([1]);
	});
});

describe("bufferedRanges", () => {
	it("reads every loaded stretch, and compares them loosely", () => {
		const video = document.createElement("video");
		const ranges = [[0, 4], [10, 12.5]] as const;
		Object.defineProperty(video, "buffered", {
			configurable: true,
			value: { length: ranges.length, start: (index: number) => ranges[index]![0], end: (index: number) => ranges[index]![1] },
		});
		const read = bufferedRanges(video);
		expect(read).toEqual([[0, 4], [10, 12.5]]);
		expect(sameRanges(read, [[0, 4.1], [10, 12.5]])).toBe(true);
		expect(sameRanges(read, [[0, 4]])).toBe(false);
		expect(sameRanges(read, [[0, 6], [10, 12.5]])).toBe(false);
	});
});

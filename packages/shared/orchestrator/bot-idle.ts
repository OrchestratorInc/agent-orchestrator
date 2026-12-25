import { type Pose, rest, turnFrames } from "./bot-figure";

/** What a face does on its own, on the desktop and the phone: how long it holds each pose. */
export type Frame = [duration: number, pose: Pose];
const blink: Frame[] = [
	[50, { eyes: "half" }],
	[100, { eyes: "blink" }],
	[50, { eyes: "half" }],
];
function phrase(interval: number): Frame[] {
	return Array.from({ length: 47 }, (_, i): Frame => [interval, { play: (i + 1) / 48 }]);
}
/** One phrase on its instrument. */
export const play = phrase(37.5);
export const hop: Frame[] = [
	[110, { hop: 0 }],
	[210, { hop: 1 }],
	[60, { hop: 2 }],
];
const spin: Frame[] = [
	[300, { spin: 0 }],
	[1200, { spin: 1 }],
	[1400, { spin: 2 }],
	[500, { spin: 3 }],
];
function standby(duration: number): Frame[] {
	return [[480, rest], [140, { eyes: "blink" }], [duration - 620, rest]];
}
/** The new-orchestrator preview: every move in turn, with a quiet stretch between. */
export const previewFrames: Frame[] = [
	...standby(1800),
	[220, rest],
	...phrase(50),
	[330, rest],
	...standby(2400),
	[500, rest],
	[500, { dx: -1, dy: 0.2 }],
	[500, { dx: 0.2, dy: -1 }],
	[500, { dx: 1, dy: 0.1 }],
	[500, rest],
	...standby(2200),
	...hop,
	[620, rest],
	...standby(2200),
	[400, rest],
	[1060, { eyes: "smile" }],
	[140, rest],
	...standby(2200),
	...spin,
	...standby(2200),
	[400, rest],
	[1060, { eyes: "squint" }],
	[140, rest],
	...standby(2000),
];
/** The longer loop: blinks, phrases on its instrument, glances, a hop, a smile, a squint and full turns. */
export const idleFrames: Frame[] = [
	[480, rest],
	...blink,
	[940, rest],
	...play,
	[520, rest],
	[500, { dx: -1 }],
	[500, { dy: -1 }],
	[500, { dx: 1 }],
	[960, rest],
	...hop,
	[620, rest],
	[1060, { eyes: "smile" }],
	[660, rest],
	...blink,
	[960, rest],
	[1060, { eyes: "squint" }],
	[540, rest],
	...turnFrames.map<Frame>((turn) => [140, { turn }]),
	[560, rest],
	...spin,
	[560, rest],
	...play,
	[440, rest],
];

/**
 * Where a loop of `frames` stands at `now`. Every loop runs on the wall clock,
 * not from when its mascot mounted, so a face that mounts again (switching to or
 * back to a session, a reload, the same chat in another pane, scrolling back into
 * view) carries on mid-loop instead of starting over, and two faces of one bot agree.
 */
export function loopPosition(frames: readonly Frame[], now: number): { index: number; left: number } {
	const total = frames.reduce((sum, [duration]) => sum + duration, 0);
	let at = ((now % total) + total) % total;
	for (let index = 0; index < frames.length; index++) {
		const duration = frames[index][0];
		if (at < duration) return { index, left: duration - at };
		at -= duration;
	}
	return { index: 0, left: frames[0][0] };
}

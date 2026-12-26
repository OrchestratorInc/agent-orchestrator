import { aimSprings, createSprings, figureFrame, figureTargets, rest, stepSprings, type Figure, type FigureFrame, type Kick, type Pose, type Springs } from "../../../shared/orchestrator/bot-figure";
import { type Frame, idleFrames, loopPosition } from "../../../shared/orchestrator/bot-idle";

/** How far a drag as wide as the face turns it: half way round, so its back comes to the front. */
const TURN_PER_WIDTH = Math.PI;
/** The push a pick gives the figure: enough to show its side, and the springs bring it back. */
const NUDGE = 9;
/** The fastest a let-go drag may leave the figure spinning, in radians a second. */
const MAX_SPIN = 14;
/**
 * How often a working face is drawn. It moves for as long as the turn runs, and
 * each frame redraws the screen on Android, so it is drawn at half the usual
 * rate; its slow drift looks the same. Just under 1/30 s, so a 60 or 120 Hz
 * screen lands on a whole number of its own frames.
 */
const THINK_FRAME_MS = 1000 / 30 - 4;
const thinkingPose: Pose = { think: true };
/** A frame that came late moves the figure no further than this. */
const MAX_STEP = 0.05;

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

/**
 * A figure that moves, on the desktop's springs (packages/shared/orchestrator):
 * it plays the desktop's idle loop, thinks while its orchestrator works, turns
 * under a finger, and swings when it is nudged. It asks for animation frames only while something is moving, and
 * hands each one drawn to `onFrame`.
 */
export type LiveFigure = {
	/** Starts the idle loop, or holds the figure at rest facing front. */
	setIdle(idle: boolean): void;
	/** Thinks, as the desktop's working face does, until told to stop; then it settles facing front. */
	setThinking(thinking: boolean): void;
	/** A finger `dx`, `dy` points from where it began to drag, across a face `size` points wide. */
	drag(dx: number, dy: number, size: number): void;
	/** The finger let go, moving at `velocity` points a second across. */
	release(velocity: number, size: number): void;
	/** Swings it to one side and back. */
	nudge(): void;
	/** Plays `frames` once, then rests facing front. */
	play(frames: readonly Frame[]): void;
	stop(): void;
};

export function stillSprings(figure: Figure): Springs {
	const springs = createSprings();
	aimSprings(springs, figureTargets(figure, rest, () => {}, { value: 0 }, 0), true);
	return springs;
}

/** The loop it plays while idle, and when that began: 0 keeps every face on one clock, as the desktop's are. */
export type IdleLoop = { frames: readonly Frame[]; startedAt: number };

export function createLiveFigure(figure: Figure, onFrame: (frame: FigureFrame) => void, loop: IdleLoop = { frames: idleFrames, startedAt: 0 }): LiveFigure {
	const springs = stillSprings(figure);
	const buzz = { value: 0 };
	let beat = -1;
	let request: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let last = 0;
	let idling = false;
	let thinking = false;
	/** Where the turn stood when the finger took hold; undefined while nothing holds it. */
	let held: number | undefined;

	let drew = false;
	const draw = () => {
		drew = true;
		onFrame(figureFrame(figure, springs, buzz.value, Date.now()));
	};
	const step = (time: number) => {
		if (thinking && last && time - last < THINK_FRAME_MS) {
			request = requestAnimationFrame(step);
			return;
		}
		if (thinking) aimAt(thinkingPose);
		const seconds = last ? Math.min(MAX_STEP, (time - last) / 1000) : 1 / 60;
		last = time;
		const still = stepSprings(springs, seconds) && !thinking;
		request = still ? undefined : requestAnimationFrame(step);
		if (still) last = 0;
		draw();
	};
	const wake = () => {
		if (request === undefined) request = requestAnimationFrame(step);
	};
	const aimAt = (pose: Pose, snap = false) => {
		let played = false;
		const kick: Kick = (at, push) => {
			played = true;
			if (beat === at) return;
			beat = at;
			push(springs);
		};
		const targets = figureTargets(figure, pose, kick, buzz, Date.now());
		if (!played) beat = -1;
		aimSprings(springs, targets, snap);
	};
	const aim = (pose: Pose) => {
		aimAt(pose);
		wake();
	};
	const halt = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};
	const idle = () => {
		halt();
		const at = loopPosition(loop.frames, Date.now() - loop.startedAt);
		let index = at.index;
		// Always aimed at once: a finger may have left the springs aimed elsewhere.
		const next = (left?: number) => {
			aim(loop.frames[index][1]);
			const [duration] = loop.frames[index];
			index = (index + 1) % loop.frames.length;
			timer = setTimeout(next, left ?? duration);
		};
		next(at.left);
	};
	const resume = () => {
		if (thinking) wake();
		else if (idling) idle();
		else aim(rest);
	};

	return {
		setIdle(next) {
			if (next === idling) return;
			idling = next;
			if (held !== undefined) return;
			if (!next) halt();
			resume();
		},
		setThinking(next) {
			if (next === thinking) return;
			thinking = next;
			halt();
			// A face that comes already at work is drawn mid-thought, not springing into it.
			if (next && !drew) {
				aimAt(thinkingPose, true);
				draw();
			}
			resume();
		},
		drag(dx, dy, size) {
			if (held === undefined) {
				halt();
				aim(rest);
				held = springs.yaw.x;
			}
			// The body is under the finger, so it turns with it; the rest follows on springs.
			springs.yaw.x = held + (dx / size) * TURN_PER_WIDTH;
			springs.yaw.t = springs.yaw.x;
			springs.yaw.v = 0;
			springs.pitch.t = clamp((dy / size) * 1.5, 1);
			springs.gx.t = clamp((dx / size) * 2, 1);
			springs.gy.t = clamp((dy / size) * 2, 1);
			wake();
		},
		release(velocity, size) {
			if (held === undefined) return;
			held = undefined;
			resume();
			springs.yaw.v = clamp((velocity / size) * TURN_PER_WIDTH, MAX_SPIN);
			wake();
		},
		nudge() {
			if (held !== undefined) return;
			springs.yaw.v += NUDGE;
			springs.sy.v -= 1.2;
			wake();
		},
		play(frames) {
			if (held !== undefined) return;
			halt();
			let index = 0;
			const next = () => {
				const frame = frames[index++];
				if (!frame) {
					resume();
					return;
				}
				aim(frame[1]);
				timer = setTimeout(next, frame[0]);
			};
			next();
		},
		stop() {
			halt();
			idling = false;
			thinking = false;
			held = undefined;
			if (request !== undefined) cancelAnimationFrame(request);
			request = undefined;
			last = 0;
		},
	};
}

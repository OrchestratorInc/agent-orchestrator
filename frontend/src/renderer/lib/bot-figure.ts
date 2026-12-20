import type { BotCharacter } from "./bot-palette";

/**
 * The band, drawn as simple shapes on springs: one squircle body pushed back
 * into a shallow solid and seen a little from above, two black eyes, floating
 * mitten hands, two feet, and each character's instrument. `useMascotPose`
 * says where a face should be (a turn, a glance, a blink, a beat of its
 * instrument); springs carry it there, so every move overshoots a little and
 * settles instead of snapping.
 *
 * Coordinates: x runs 0–100 across the figure with the body's centre at 50;
 * the front face spans (19,30)–(81,80); z points toward the viewer, and the
 * front face sits at z = 16.
 */

/** Where a face is asked to be. */
export type Pose = {
	/** 0–11 steps a full turn (30° each); 12 and 13 lean toward a pointer on the right and left. */
	turn?: number;
	pitch?: number;
	eyes?: "blink" | "half" | "smile" | "squint";
	dx?: number;
	dy?: number;
	/** How far through its instrument's phrase, 0–1. */
	play?: number;
	/** Thinking: a long, smooth drift on the wall clock instead of one move on repeat. */
	think?: true;
	/** A jump, by its stage: crouch, up in the air, land. */
	hop?: 0 | 1 | 2;
	/** A fast full turn, by its stage: front, half way round, all the way round, held. */
	spin?: 0 | 1 | 2 | 3;
};
export const rest: Pose = {};
/** One full turn, as steps of `Pose.turn`, holding a beat on the side and back views. */
export const turnFrames = [0, 1, 2, 3, 3, 4, 5, 6, 6, 7, 8, 9, 9, 10, 11, 0];

/** Fixed colours; B, C, D and T come from the bot's own colour. */
export type Paint = "E" | "M" | "m" | "V" | "W" | "K" | "A" | "R" | "G" | "g" | "S" | "P" | "L" | "C" | "D";
export const FIGURE_PAINTS: Record<Exclude<Paint, "C" | "D">, string> = {
	E: "#0a0a0a",
	M: "#c9ced6",
	m: "#8d939c",
	V: "#c0703a",
	W: "#f2efe6",
	K: "#23272e",
	A: "#e2574c",
	R: "#9e3a33",
	G: "#e9b44c",
	g: "#b9852b",
	S: "#b07b52",
	P: "#f3efe4",
	L: "#8d939c",
};

export type Shape =
	| { rect: [x: number, y: number, width: number, height: number, radius?: number]; fill: Paint; rotate?: [degrees: number, cx: number, cy: number] }
	| { ellipse: [cx: number, cy: number, rx: number, ry: number]; fill: Paint }
	| { circle: [cx: number, cy: number, r: number]; fill: Paint }
	| { path: string; fill?: Paint; stroke?: Paint; width?: number; cap?: "butt"; ring?: true };

type Point = [x: number, y: number, z: number];
type Hand = [x: number, y: number, z: number, angle: number];

/** A part of the instrument fixed to the body (a drum, a keyboard) or to its sides (headphone cups). */
export type Piece = {
	at: Point;
	/** Drawn flat on the front, so it narrows as the body turns. */
	flat?: true;
	/** Turns with the figure's `tool` spring (a trumpet tilting, a mic stand swaying). */
	tool?: true;
	/** Sits on the body's side; headphone cups hold up the band between them. */
	side?: true;
	shapes: Shape[];
};

export type Targets = {
	sx: number;
	sy: number;
	lean: number;
	yaw: number;
	pitch: number;
	gx: number;
	gy: number;
	open: number;
	happy: number;
	squint: number;
	mouth: number;
	tool: number;
	/** Afloat, 0–1: the feet hang and swing below a body that stays put. */
	float: number;
	/** Turned about the body's middle, in degrees, while it floats. */
	roll: number;
	/** How far the body is lifted off its feet by a jump; up is negative. */
	by: number;
	/** The yaw is a fast turn's goal, taken the long way round instead of the short one. */
	spin: boolean;
	l: Hand;
	r: Hand;
};

export type Kick = (beat: number, push: (springs: Springs) => void) => void;

export type Figure = {
	pieces: Piece[];
	/** What each hand holds, drawn under the mitten, around the hand's own origin. */
	l?: Shape[];
	r?: Shape[];
	/** Headphones: a band over the head between the two side pieces. */
	band?: true;
	/** Rests with its eyes half shut. */
	half?: true;
	/** Opens its mouth as it sings. */
	mouth?: true;
	rest: (targets: Targets) => void;
	play: (phase: number, targets: Targets, kick: Kick, buzz: { value: number }) => void;
};

const STICK: Shape[] = [{ path: "M0 0 L0 -19", stroke: "S", width: 3 }];
const CYMBAL: Shape[] = [
	{ ellipse: [0, -6, 12, 3.4], fill: "G" },
	{ ellipse: [0, -4.6, 10, 2], fill: "g" },
	{ ellipse: [0, -8.2, 2.6, 1.8], fill: "g" },
];
const hands = (targets: Targets, l: Hand = [15, 62, 0, 0], r: Hand = [85, 62, 0, 0]) => {
	targets.l = l;
	targets.r = r;
};
const beatOf = (phase: number, beats: number) => Math.floor(phase * beats) % beats;

export const PLAIN_FIGURE: Figure = { pieces: [], rest: (t) => hands(t), play: () => {} };

export const FIGURES: Record<BotCharacter, Figure> = {
	// The bandleader is known by its baton alone.
	conductor: {
		pieces: [],
		r: [{ path: "M0 0 L0 -24", stroke: "W", width: 2.6 }],
		rest: (t) => hands(t, [15, 62, 0, 0], [85, 60, 0, 0.5]),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 4);
			t.r = ([[86, 70, 8, 0.9], [68, 56, 16, -0.35], [93, 54, 4, 1.25], [84, 38, 6, 0.25]] as Hand[])[i];
			t.l = [15, 58 + (i % 2) * 6, 0, 0];
			t.lean = [-2, 3, -3, 1][i];
			kick(i, (s) => {
				s.sy.v -= 1.2;
			});
		},
	},
	drummer: {
		pieces: [
			{
				at: [50, 70, 34],
				flat: true,
				shapes: [
					{ rect: [29, 64, 42, 15, 3], fill: "A" },
					{ rect: [29, 75, 42, 4, 2], fill: "R" },
					{ ellipse: [50, 64.5, 21, 4.5], fill: "P" },
				],
			},
		],
		l: STICK,
		r: STICK,
		rest: (t) => hands(t, [16, 62, 0, -0.45], [84, 62, 0, 0.45]),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 8);
			const left = i % 2 === 0;
			t.l = left ? [37, 57, 30, 2.25] : [30, 47, 24, 1.35];
			t.r = left ? [70, 47, 24, -1.35] : [63, 57, 30, -2.25];
			t.lean = left ? -1.5 : 1.5;
			kick(i, (s) => {
				s.sy.v -= 0.8;
			});
		},
	},
	trumpeter: {
		pieces: [
			{
				at: [50, 62, 33],
				flat: true,
				tool: true,
				shapes: [
					{ rect: [48, 59, 32, 5, 2.5], fill: "G" },
					{ path: "M78 61.5 L92 51 Q94 61.5 92 72 Z", fill: "G", stroke: "G", width: 2 },
					{ rect: [57, 53, 3.4, 7, 1.2], fill: "g" },
					{ rect: [63, 53, 3.4, 7, 1.2], fill: "g" },
					{ rect: [69, 53, 3.4, 7, 1.2], fill: "g" },
					{ circle: [48, 61.5, 3], fill: "g" },
				],
			},
		],
		rest: (t) => hands(t, [15, 62, 0, 0], [64, 66, 35, 0]),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 8);
			t.tool = -0.16 - (i % 2 ? 0 : 0.08);
			t.r = [64, i % 2 ? 63.5 : 60.5, 35, 0];
			t.l = [15, i < 4 ? 59 : 64, 0, 0];
			t.sx = 1.03;
			t.lean = -2;
			kick(i, (s) => {
				s.sx.v += 0.6;
			});
		},
	},
	listener: {
		band: true,
		half: true,
		pieces: [
			{ side: true, at: [18, 46, 0], shapes: [{ rect: [13, 36, 10, 20, 5], fill: "A" }] },
			{ side: true, at: [82, 46, 0], shapes: [{ rect: [77, 36, 10, 20, 5], fill: "A" }] },
		],
		rest: (t) => hands(t, [15, 64, 0, 0], [85, 64, 0, 0]),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 4);
			t.l = [11, 47, 0, 0];
			t.r = [89, 47, 0, 0];
			t.lean = i % 2 ? 5 : -5;
			t.happy = 1;
			kick(i, (s) => {
				s.sy.v -= 1;
			});
		},
	},
	arranger: {
		pieces: [
			{
				at: [50, 69, 34],
				flat: true,
				shapes: [
					{ rect: [34, 57, 32, 24, 2.5], fill: "P" },
					{ path: "M39 63 H61 M39 68 H61 M39 73 H53", stroke: "L", width: 1.8 },
				],
			},
		],
		r: [{ path: "M0 0 L-6 9", stroke: "K", width: 3 }],
		rest: (t) => hands(t, [15, 62, 0, 0], [68, 62, 36, 0]),
		play: (phase, t, kick) => {
			const row = Math.min(2, Math.floor(phase * 3));
			const across = (phase * 3) % 1;
			t.r = [66 - 20 * across, 54 + row * 5 + Math.sin(phase * 120) * 0.8, 36, 0];
			t.gy = 0.9;
			t.pitch = 0.6;
			kick(row, (s) => {
				s.sy.v -= 0.5;
			});
		},
	},
	singer: {
		mouth: true,
		pieces: [
			{
				at: [50, 88, 32],
				flat: true,
				tool: true,
				shapes: [
					{ path: "M50 88 V79", stroke: "K", width: 2.6 },
					{ path: "M43 88.5 H57", stroke: "K", width: 3 },
					{ rect: [45, 67, 10, 12, 4], fill: "M" },
					{ rect: [45, 73, 10, 2.4], fill: "m" },
				],
			},
		],
		rest: (t) => hands(t),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 8);
			const sway = Math.sin(phase * Math.PI * 4);
			t.mouth = [1, 0.35, 0.85, 0.2, 1, 0.5, 0.9, 0.3][i];
			t.tool = sway * 0.14;
			t.lean = sway * 3;
			t.r = [57, 71, 36, 0];
			t.l = phase < 0.5 ? [9, 46, 0, 0] : [15, 62, 0, 0];
			if (phase > 0.2 && phase < 0.7) t.happy = 1;
			kick(i >> 1, (s) => {
				s.sy.v -= 0.7;
			});
		},
	},
	pianist: {
		pieces: [
			{
				at: [50, 69, 36],
				flat: true,
				shapes: [
					{ rect: [7, 64, 86, 10, 2.5], fill: "P" },
					{ path: "M15 64 v5.5 M22 64 v5.5 M36 64 v5.5 M43 64 v5.5 M50 64 v5.5 M64 64 v5.5 M71 64 v5.5 M85 64 v5.5", stroke: "K", width: 3.2, cap: "butt" },
					{ rect: [7, 73, 86, 4, 2], fill: "K" },
				],
			},
		],
		rest: (t) => hands(t, [33, 61, 38, 0], [67, 61, 38, 0]),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 8);
			const l = [[22, 61], [30, 56], [38, 61], [28, 56], [18, 61], [32, 56], [40, 61], [26, 56]][i];
			const r = [[70, 56], [62, 61], [78, 56], [68, 61], [82, 56], [66, 61], [74, 56], [64, 61]][i];
			t.l = [l[0], l[1], 38, 0];
			t.r = [r[0], r[1], 38, 0];
			t.lean = ((i % 4) - 1.5) * 1.2;
			kick(i, (s) => {
				s.sy.v -= 0.6;
			});
		},
	},
	guitarist: {
		pieces: [
			{
				at: [58, 70, 34],
				flat: true,
				tool: true,
				shapes: [
					{ path: "M50 68 L13 58", stroke: "S", width: 5 },
					{ rect: [5, 52.5, 10, 7, 2], fill: "K", rotate: [15, 10, 56] },
					{ circle: [53, 68.5, 8.5], fill: "V" },
					{ circle: [64, 72, 11], fill: "V" },
					{ circle: [57, 70, 3.2], fill: "K" },
				],
			},
		],
		rest: (t) => hands(t, [24, 60.5, 36, 0], [66, 68, 38, 0]),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 8);
			t.r = [66, i % 2 ? 76 : 63, 38, 0];
			t.l = [i < 4 ? 24 : 32, i < 4 ? 60.5 : 62.5, 36, 0];
			t.tool = i % 2 ? 0.03 : -0.03;
			t.lean = i < 4 ? -2 : 2;
			kick(i >> 1, (s) => {
				s.sy.v -= 0.9;
			});
		},
	},
	tuner: {
		pieces: [],
		r: [
			{ path: "M0 -1 V-10 M-4 -23 V-13 Q-4 -9.5 0 -9.5 Q4 -9.5 4 -13 V-23", stroke: "W", width: 2.6 },
			{ path: "M9 -25 q4 4 0 8 M13 -28 q7 7 0 14", stroke: "W", width: 1.8, ring: true },
		],
		rest: (t) => hands(t, [15, 62, 0, 0], [85, 60, 0, 0.15]),
		play: (phase, t, kick, buzz) => {
			const up = phase > 0.1 && phase < 0.88;
			const ringing = phase > 0.25 && phase < 0.85 ? Math.exp(-(phase - 0.25) * 2.5) : 0;
			if (up) {
				t.r = [84, 36, 4, 0.2];
				t.gx = 0.9;
				t.gy = -0.6;
				t.lean = 3;
			}
			buzz.value = ringing;
			if (ringing > 0.45) t.happy = 1;
			kick(up ? 1 : 0, (s) => {
				s.sy.v -= 0.8;
			});
		},
	},
	crash: {
		half: true,
		pieces: [],
		l: CYMBAL,
		r: CYMBAL,
		rest: (t) => hands(t, [8, 58, 0, 1.45], [92, 58, 0, -1.45]),
		play: (phase, t, kick) => {
			if (phase < 0.36) {
				hands(t, [5, 42, 0, 1.1], [95, 42, 0, -1.1]);
				t.sy = 1.04;
				t.open = 1;
			} else if (phase < 0.62) {
				hands(t, [41, 57, 30, 1.57], [59, 57, 30, -1.57]);
				t.squint = 1;
				kick(1, (s) => {
					s.sy.v -= 3.5;
					s.sx.v += 2.6;
				});
			} else t.happy = 1;
		},
	},
};

/**
 * Thinking, for as long as a turn runs: it sways, breathes, looks about and up,
 * and its hands drift, each on its own slow wave. The waves' lengths share no
 * common beat, so the motion never settles into one move on repeat; blinks fall
 * on two clocks of their own. Every sixteen seconds it floats for a while,
 * hands in the air and feet dangling, turning over about its middle on axes
 * picked afresh each time, and later it plays a phrase on its instrument. Everything is read off
 * the wall clock, so two faces of one bot agree and a face that mounts again
 * carries on where it was.
 */
function think(figure: Figure, now: number, t: Targets, kick: Kick, buzz: { value: number }) {
	const s = now / 1000;
	const wave = (speed: number, offset: number) => Math.sin(s * speed + offset);
	const breath = wave(2.4, 0);
	t.sy = 1 + 0.016 * breath;
	t.sx = 1 - 0.01 * breath;
	t.lean = 2.4 * wave(0.83, 0) + 0.9 * wave(2.11, 1);
	t.yaw = 0.26 * wave(0.37, 0) + 0.1 * wave(0.97, 2);
	t.pitch = 0.18 * wave(0.29, 1);
	t.gx = 0.75 * wave(0.61, 0) + 0.25 * wave(1.73, 3);
	t.gy = -0.45 + 0.4 * wave(0.47, 0.5);
	const [lx, ly, lz, la] = t.l;
	const [rx, ry, rz, ra] = t.r;
	t.l = [lx + 1.8 * wave(1.07, 0), ly + 2.6 * wave(1.31, 1), lz, la + 0.12 * wave(0.9, 2)];
	t.r = [rx + 1.8 * wave(1.19, 4), ry + 2.6 * wave(1.43, 5), rz, ra + 0.12 * wave(0.83, 6)];
	if (s % 4.3 < 0.13 || (s + 1.9) % 6.7 < 0.13) t.open = 0.06;
	if (wave(0.19, 0) > 0.94) t.happy = 1;
	const cycle = s % 16;
	if (cycle > 2.5 && cycle < 7.5) float(Math.floor(s / 16), (cycle - 2.5) / 5, s, t);
	else if (cycle > 11 && cycle < 13.4) figure.play((cycle - 11) / 2.4, t, kick, buzz);
}

/** One float, `p` of the way through: limbs up, a slow tumble about the body's middle on axes this float's `seed` picks, and back. */
function float(seed: number, p: number, s: number, t: Targets) {
	const pick = (k: number) => {
		const x = Math.sin(seed * 12.9898 + k * 78.233) * 43758.5453;
		return x - Math.floor(x);
	};
	const wave = (speed: number, offset: number) => Math.sin(s * speed + offset);
	const up = Math.min(1, p / 0.12, (1 - p) / 0.12);
	const across = Math.min(1, Math.max(0, (p - 0.1) / 0.8));
	const eased = across * across * (3 - 2 * across);
	t.float = up;
	t.lean = 0;
	t.sy = 1.03;
	t.sx = 0.98;
	t.roll = (pick(1) < 0.5 ? -1 : 1) * (25 + 45 * pick(2)) * Math.sin(Math.PI * p);
	t.yaw = (pick(3) < 0.5 ? -1 : 1) * (pick(4) < 0.6 ? 2 * Math.PI * eased : 0) + 0.25 * Math.sin(3 * Math.PI * p);
	t.pitch = (pick(5) * 2 - 1) * 0.8 * Math.sin(2 * Math.PI * p);
	t.l = [10 + 2 * wave(3.1, 0), 36 + 3 * wave(2.7, 0), -2, 0.5 + 0.2 * wave(2.3, 0)];
	t.r = [90 + 2 * wave(2.9, 1), 36 + 3 * wave(3.3, 1), -2, -0.5 - 0.2 * wave(2.5, 1)];
	if (p > 0.3 && p < 0.7) t.happy = 1;
}

/** Where a figure is asked to be for one pose of `useMascotPose` at `now` (ms on the wall clock). */
export function figureTargets(figure: Figure, pose: Pose, kick: Kick, buzz: { value: number }, now: number): Targets {
	const t: Targets = {
		sx: 1, sy: 1, lean: 0, yaw: 0, pitch: 0, gx: 0, gy: 0,
		open: figure.half ? 0.5 : 1, happy: 0, squint: 0, mouth: 0, tool: 0, float: 0, roll: 0, by: 0, spin: false,
		l: [15, 62, 0, 0], r: [85, 62, 0, 0],
	};
	figure.rest(t);
	buzz.value = 0;
	const { turn, pitch, eyes, dx, dy, play } = pose;
	if (pose.think) think(figure, now, t, kick, buzz);
	else if (play !== undefined && play > 0 && play < 1) figure.play(play, t, kick, buzz);
	const yaw = (step: number) => (step === 12 ? 0.38 : step === 13 ? -0.38 : (step * Math.PI) / 6);
	if (!pose.think) {
		t.yaw = yaw(turn ?? 0);
		if (pitch) t.pitch = pitch;
		if (dx || dy) {
			t.gx = dx ?? 0;
			t.gy = dy ?? 0;
		}
	} else if (turn !== undefined) {
		// A thinking face drifts on its own until a pointer comes near; then it looks at it.
		t.yaw = yaw(turn);
		t.pitch = pitch ?? 0;
		t.gx = dx ?? 0;
		t.gy = dy ?? 0;
		if (t.open > 0.2) t.open = 1;
	}
	if (pose.hop === 0) Object.assign(t, { sy: 0.84, sx: 1.12, by: 2 });
	else if (pose.hop === 1) Object.assign(t, { sy: 1.08, sx: 0.94, by: -16 });
	else if (pose.hop === 2) Object.assign(t, { sy: 0.86, sx: 1.1 });
	if (pose.spin !== undefined && !pose.think) {
		t.yaw = [0, Math.PI, 2 * Math.PI, 2 * Math.PI][pose.spin];
		t.spin = true;
		if (pose.spin === 1 || pose.spin === 2) kick(100 + pose.spin, (s) => (s.sy.v -= 1.4));
	}
	if (eyes === "blink") t.open = 0.06;
	else if (eyes === "half") t.open = 0.5;
	else if (eyes === "smile") t.happy = 1;
	else if (eyes === "squint") t.squint = 1;
	return t;
}

export type Spring = { x: number; v: number; t: number; k: number; c: number };
type SpringKey = Exclude<keyof Targets, "l" | "r" | "spin"> | `${"l" | "r"}${"x" | "y" | "z" | "a"}`;
export type Springs = Record<SpringKey, Spring>;
const SCALARS = ["sx", "sy", "lean", "yaw", "pitch", "gx", "gy", "open", "happy", "squint", "mouth", "tool", "float", "roll", "by"] as const;

/** Stiffness and damping: the body and hands overshoot a little; eyes and blinks barely do. */
export function createSprings(): Springs {
	const spring = (x: number, k: number, c: number): Spring => ({ x, v: 0, t: x, k, c });
	return {
		sx: spring(1, 380, 12), sy: spring(1, 380, 12), lean: spring(0, 200, 12),
		yaw: spring(0, 150, 13), pitch: spring(0, 260, 22), gx: spring(0, 420, 30), gy: spring(0, 420, 30),
		open: spring(1, 1800, 75), happy: spring(0, 700, 40), squint: spring(0, 700, 40), mouth: spring(0, 900, 30),
		tool: spring(0, 300, 14), float: spring(0, 200, 22), roll: spring(0, 200, 20), by: spring(0, 520, 20),
		lx: spring(15, 420, 19), ly: spring(62, 420, 19), lz: spring(0, 420, 19), la: spring(0, 300, 16),
		rx: spring(85, 420, 19), ry: spring(62, 420, 19), rz: spring(0, 420, 19), ra: spring(0, 300, 16),
	};
}

/** Aims the springs at `targets`; `snap` puts them there at once (a first frame, reduced motion). */
export function aimSprings(springs: Springs, targets: Targets, snap: boolean) {
	for (const key of SCALARS) springs[key].t = targets[key];
	for (const side of ["l", "r"] as const) {
		const [x, y, z, a] = targets[side];
		springs[`${side}x`].t = x;
		springs[`${side}y`].t = y;
		springs[`${side}z`].t = z;
		springs[`${side}a`].t = a;
	}
	const yaw = springs.yaw;
	if (targets.spin) {
		// A fast turn starts from the front again, not by unwinding the last one.
		if (targets.yaw < yaw.x - 3) yaw.x -= 2 * Math.PI;
	} else {
		// A turn takes the short way round: from the last step (330°) the next is a full turn, not back.
		const turns = 2 * Math.PI * Math.round(yaw.x / (2 * Math.PI));
		yaw.x -= turns;
		yaw.t += 2 * Math.PI * Math.round((yaw.x - yaw.t) / (2 * Math.PI));
	}
	if (!snap) return;
	for (const key in springs) {
		const s = springs[key as SpringKey];
		s.x = s.t;
		s.v = 0;
	}
}

/** Moves every spring `dt` seconds on; true once all of them have come to rest. */
export function stepSprings(springs: Springs, dt: number): boolean {
	const steps = Math.ceil(dt * 240);
	let still = true;
	for (const key in springs) {
		const s = springs[key as SpringKey];
		if (steps) {
			const h = dt / steps;
			for (let i = 0; i < steps; i++) {
				s.v += (-s.k * (s.x - s.t) - s.c * s.v) * h;
				s.x += s.v * h;
			}
		}
		if (Math.abs(s.x - s.t) > 0.002 || Math.abs(s.v) > 0.002) still = false;
		else {
			s.x = s.t;
			s.v = 0;
		}
	}
	return still;
}

const clamp = (x: number, low: number, high: number) => Math.min(high, Math.max(low, x));
const f = (n: number) => Math.round(n * 100) / 100;
const SQUIRCLE: [number, number][] = Array.from({ length: 64 }, (_, i) => {
	const a = (i / 64) * 2 * Math.PI;
	const root = (v: number) => Math.sign(v) * Math.abs(v) ** 0.5;
	return [31 * root(Math.cos(a)), 55 + 25 * root(Math.sin(a))];
});
const TOP_EDGE = 55 - 25 * 0.6;
/** Where the body's middle is drawn (y 55, less the rise of looking from a little above); nothing ever moves it. */
const MIDDLE = 51.8;

function hull(points: [number, number][]): [number, number][] {
	const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const cross = (o: [number, number], a: [number, number], b: [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
	const lower: [number, number][] = [];
	const upper: [number, number][] = [];
	for (const p of sorted) {
		while (lower.length > 1 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
		lower.push(p);
	}
	for (const p of sorted.reverse()) {
		while (upper.length > 1 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
		upper.push(p);
	}
	return lower.slice(0, -1).concat(upper.slice(0, -1));
}

export type EyeFrame =
	| { kind: "open"; x: number; y: number; width: number; height: number; radius: number }
	| { kind: "line"; d: string; transform: string }
	| { kind: "hidden" };

/** Every attribute that moves, for one frame. */
export type FigureFrame = {
	/** Turns the whole figure, feet and all, about the body's middle as it floats. */
	float: string;
	body: string;
	side: string;
	top: string;
	cap: string;
	feet: { x: number; y: number; width: number }[];
	eyes: EyeFrame[];
	mouth: { cx: number; cy: number; rx: number; ry: number } | null;
	/** One per piece, then the left and right hands. */
	/** `hold` stretches what a hand holds along its length as the figure turns. */
	pieces: { transform: string; hold: string | null; back: boolean }[];
	band: string | null;
	ring: number;
};

/** The pieces of a figure in the order `figureFrame` lays them out: its fixed pieces, then the two hands. */
export function figureParts(figure: Figure): ({ piece: Piece } | { hand: "l" | "r"; shapes: Shape[] })[] {
	return [...figure.pieces.map((piece) => ({ piece })), { hand: "l" as const, shapes: figure.l ?? [] }, { hand: "r" as const, shapes: figure.r ?? [] }];
}

export function figureFrame(figure: Figure, s: Springs, buzz: number, clock: number): FigureFrame {
	const co = Math.cos(s.yaw.x);
	const si = Math.sin(s.yaw.x);
	const pitch = s.pitch.x;
	const depth = 16;
	const lift = 0.2 - pitch * 0.06;
	// Nearer points sit lower, as seen from a little above. The body's middle
	// (x 50, y MIDDLE) never moves: every turn, tilt, lean, squash and roll pivots
	// on it, so whatever sits beside a face (a working row's words) stays centred on it.
	const at = (x: number, y: number, z: number): [number, number, number] => {
		const zz = -x * si + z * co;
		return [50 + x * co + z * si, y + zz * lift - depth * 0.2, zz];
	};
	const pt = (p: [number, number, number] | [number, number]) => `${f(p[0])} ${f(p[1])}`;
	const front = SQUIRCLE.map(([x, y]) => at(x, y, depth));
	const back = SQUIRCLE.map(([x, y]) => at(x, y, -depth));
	const cap = co >= 0 ? front : back;
	let top = "";
	for (let i = 0; i < SQUIRCLE.length; i++) {
		const k = (i + 1) % SQUIRCLE.length;
		if (SQUIRCLE[i][1] + SQUIRCLE[k][1] < 2 * TOP_EDGE) top += `M${pt(front[i])} L${pt(front[k])} L${pt(back[k])} L${pt(back[i])}Z`;
	}
	const outline = hull([...front, ...back].map(([x, y]) => [x, y] as [number, number]));
	// The feet stay under the body's bottom edge as it squashes and stretches about its middle.
	const bottom = (s.sy.x - 1) * (80 - MIDDLE);
	const footWidth = 13 * (0.6 + 0.4 * Math.abs(co));
	// Afloat, the feet hang a little lower and apart, and swing in turn.
	const dangle = s.float.x;
	const feet = [-12, 12].map((x, i) => {
		const [fx, fy] = at(x, 78, 4);
		const swing = dangle * 2.2 * Math.sin((clock / 1000) * 4.2 + i * Math.PI);
		return { x: f(fx - footWidth / 2 + Math.sign(x) * 2.5 * dangle), y: f(fy + bottom + 3 * dangle + swing + Math.min(0, s.by.x)), width: f(footWidth) };
	});
	const open = clamp(s.open.x, 0.04, 1.2);
	const happy = s.happy.x;
	const squint = s.squint.x;
	const eyes: EyeFrame[] = [-10, 10].map((ex, k) => {
		const [x0, y0] = at(ex, 49, depth);
		const seen = co;
		if (seen < 0.15) return { kind: "hidden" };
		const x = x0 + s.gx.x * 3.2 * seen;
		const y = y0 + s.gy.x * 3 + pitch * 3;
		if (happy > 0.5 || squint > 0.5) {
			const amount = happy >= squint ? happy : squint;
			const dir = k ? -1 : 1;
			const d =
				happy >= squint
					? `M${f(x - 4.6 * seen)} ${f(y + 2.5)} Q${f(x)} ${f(y - 6.5)} ${f(x + 4.6 * seen)} ${f(y + 2.5)}`
					: `M${f(x - 4 * seen * dir)} ${f(y - 4.5)} L${f(x + 3.5 * seen * dir)} ${f(y)} L${f(x - 4 * seen * dir)} ${f(y + 4.5)}`;
			return { kind: "line", d, transform: `translate(${f(x)} ${f(y)}) scale(1 ${f(amount)}) translate(${f(-x)} ${f(-y)})` };
		}
		const width = 8 * Math.min(1, seen * 1.1);
		const height = 14 * open;
		const bottom = y + 7 - (1 - Math.min(1, open)) * 3;
		return { kind: "open", x: f(x - width / 2), y: f(bottom - height), width: f(width), height: f(height), radius: f(Math.min(width, height) * 0.4) };
	});
	const [mx, my] = at(0, 62, depth);
	const mouth = figure.mouth && s.mouth.x > 0.04 && co > 0.2 ? { cx: f(mx), cy: f(my + pitch * 3), rx: f(3.4 * co), ry: f(0.6 + 3.4 * s.mouth.x) } : null;
	const cups: number[] = [];
	const pieces = figureParts(figure).map((part) => {
		let x: number;
		let y: number;
		let z: number;
		let angle = 0;
		let scale = 1;
		let ox = 0;
		let oy = 0;
		let hold: string | null = null;
		if ("hand" in part) {
			const h = part.hand;
			x = s[`${h}x`].x;
			y = s[`${h}y`].x;
			z = s[`${h}z`].x;
			let turned = s[`${h}a`].x;
			if (h === "r" && buzz) turned += Math.sin(clock * 0.13) * 0.12 * buzz;
			// A held stick points along its hand's angle on the front plane. Turned with
			// the body about its middle, its sideways reach narrows by cos(yaw) and flips
			// behind, so from the back it points the other way and edge-on it stands up
			// shorter; the mitten keeps its shape.
			const across = Math.sin(turned) * co;
			const along = Math.cos(turned);
			angle = Math.atan2(across, along);
			hold = `scale(1 ${f(Math.max(0.05, Math.hypot(across, along)))})`;
		} else {
			[x, y, z] = part.piece.at;
			ox = x;
			oy = y;
			if (part.piece.tool) angle = s.tool.x;
			// Seen from behind, a piece on the front is mirrored, not just narrowed.
			if (part.piece.flat) scale = (co < 0 ? -1 : 1) * Math.max(0.12, Math.abs(co));
			y += pitch * 1.5;
		}
		const [px, py, pz] = at(x - 50, y, z > 0 ? z * 0.68 : z);
		if (!("hand" in part) && part.piece.side) cups.push(px);
		return {
			transform: `translate(${f(px)} ${f(py)}) scale(${f(scale)} 1) rotate(${f((angle * 180) / Math.PI)}) translate(${f(-ox)} ${f(-oy)})`,
			hold,
			back: pz < -1,
		};
	});
	const [left, right] = cups.sort((a, b) => a - b);
	return {
		float: `rotate(${f(s.roll.x)} 50 ${MIDDLE})`,
		body: `translate(50 ${f(MIDDLE + s.by.x)}) rotate(${f(s.lean.x)}) scale(${f(s.sx.x)} ${f(s.sy.x)}) translate(-50 ${-MIDDLE})`,
		side: `M${outline.map(pt).join(" L")}Z`,
		top,
		cap: `M${cap.map(pt).join(" L")}Z`,
		feet,
		eyes,
		mouth,
		pieces,
		band: figure.band && left !== undefined && right !== undefined ? `M${f(left)} 36 C${f(left)} 6 ${f(right)} 6 ${f(right)} 36` : null,
		ring: f(buzz),
	};
}

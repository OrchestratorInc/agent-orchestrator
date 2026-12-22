import type { BotCharacter } from "./bot-palette";

/**
 * A coding team, drawn as simple shapes on springs: each character a body of
 * its own shape pushed back into a soft solid with rounded front and back faces
 * and seen a little from above, two black eyes, floating mitten hands, two feet,
 * and the tool of its job. `useMascotPose` says where a face should be (a turn,
 * a glance, a blink, a beat of its work); springs carry it there, so every move
 * overshoots a little and settles instead of snapping.
 *
 * Coordinates: x runs 0–100 across the figure with the body's centre at 50 and
 * its middle at y 55; tools and hands are laid out on a 62 × 50 body, the front
 * face spanning (19,30)–(81,80), and moved to each body's own size. z points
 * toward the viewer, and the front face sits at z = 16.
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
	hop?: 0 | 1 | 2;
	spin?: 0 | 1 | 2 | 3;
};
export const rest: Pose = {};
/** One full turn, as steps of `Pose.turn`, holding a beat on the side and back views. */
export const turnFrames = [0, 1, 2, 3, 3, 4, 5, 6, 6, 7, 8, 9, 9, 10, 11, 0];

/** Fixed colours; C and D come from the bot's own colour. */
export type Paint = "E" | "M" | "m" | "V" | "W" | "K" | "A" | "R" | "G" | "g" | "S" | "P" | "L" | "Q" | "Y" | "C" | "D";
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
	Q: "#7cc7e8",
	Y: "#6cc07a",
};

/** A flat shape of a tool. `opacity` thins its fill only; a `ring` path shows as the tool fires or sparks. */
type Paints = { fill?: Paint; stroke?: Paint; width?: number; opacity?: number };
export type Shape =
	| ({ rect: [x: number, y: number, width: number, height: number, radius?: number] } & Paints)
	| ({ ellipse: [cx: number, cy: number, rx: number, ry: number] } & Paints)
	| ({ circle: [cx: number, cy: number, r: number] } & Paints)
	| ({ path: string; cap?: "butt"; ring?: true } & Paints);

/**
 * A character's body outline, `w` wide and `h` tall and centred on y 55, so its
 * middle never moves between characters. A squircle; an ellipse; a soft
 * polygon of `sides` sides turned by `rot` degrees, every side bowed out and
 * every corner rounded (`crisp`: 2 is nearly round, higher is closer to the
 * polygon); or an arch, a round top (`top`) over a squarer bottom (`bottom`).
 * Eyes sit where the shape has room for them unless `eyeX`/`eyeY` move them.
 */
export type BodyShape = { w: number; h: number; eyeX?: number; eyeY?: number } & (
	| { kind: "squircle" }
	| { kind: "ellipse" }
	| { kind: "soft"; sides: number; crisp: number; rot?: number }
	| { kind: "arch"; top: number; bottom: number }
);

type Point = [x: number, y: number, z: number];
type Hand = [x: number, y: number, z: number, angle: number];

/** A part of the tool fixed to the body (a parcel, a keyboard) or to its sides (headphone cups). */
export type Piece = {
	at: Point;
	/** Drawn flat on the front, so it narrows as the body turns. */
	flat?: true;
	/** Turns with the figure's `tool` spring (a bug wobbling). */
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
	tool: number;
	/** Afloat, 0–1: the feet hang and swing below a body that stays put. */
	float: number;
	/** Turned about the body's middle, in degrees, while it floats. */
	roll: number;
	bodyY: number;
	spin: boolean;
	l: Hand;
	r: Hand;
};

export type Kick = (beat: number, push: (springs: Springs) => void) => void;

export type Figure = {
	shape: BodyShape;
	pieces: Piece[];
	/** What each hand holds, drawn under the mitten, around the hand's own origin. */
	l?: Shape[];
	r?: Shape[];
	/** Headphones: a band over the head between the two side pieces. */
	band?: true;
	/** Rests with its eyes half shut. */
	half?: true;
	rest: (targets: Targets) => void;
	play: (phase: number, targets: Targets, kick: Kick, buzz: { value: number }) => void;
};

const hands = (targets: Targets, l: Hand = [15, 62, 0, 0], r: Hand = [85, 62, 0, 0]) => {
	targets.l = l;
	targets.r = r;
};
const beatOf = (phase: number, beats: number) => Math.floor(phase * beats) % beats;
const KEYCAPS: Shape[] = [66, 71].flatMap((y) => Array.from({ length: 10 }, (_, i): Shape => ({ rect: [12 + 7.6 * i, y, 6, 3.6, 1], fill: "m" })));
const BRACE = (side: 1 | -1): Shape[] => [
	{
		path: `M${3 * side} -26 Q${-1.5 * side} -26 ${-1.5 * side} -21 V-17 Q${-1.5 * side} -13.5 ${-5 * side} -13.5 Q${-1.5 * side} -13.5 ${-1.5 * side} -10 V-6 Q${-1.5 * side} -1 ${3 * side} -1`,
		stroke: "G",
		width: 3.4,
	},
];

/**
 * A coding team. Each character has a body shape of its own, so bots tell apart
 * by outline as well as colour even at icon size, and holds the tool of its job.
 * The ids are the stored look tokens, so they keep the band's names.
 */
export const FIGURES: Record<BotCharacter, Figure> = {
	// Orchestrator: a soft triangle with a baton.
	conductor: {
		shape: { w: 70, h: 64, kind: "soft", sides: 3, crisp: 2.2, rot: 90, eyeX: 9, eyeY: 62 },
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
	// Builder: a square that hammers a parcel together.
	drummer: {
		shape: { w: 58, h: 54, kind: "soft", sides: 4, crisp: 5 },
		pieces: [
			{
				at: [50, 70, 34],
				flat: true,
				shapes: [
					{ rect: [31, 60, 38, 20, 2.5], fill: "P" },
					{ rect: [46, 60, 8, 20], fill: "G" },
					{ path: "M31 64 H69", stroke: "M", width: 1.2 },
					{ rect: [35, 69, 8, 5, 1], fill: "M" },
				],
			},
		],
		r: [
			{ path: "M0 0 L0 -17", stroke: "V", width: 3 },
			{ rect: [-7, -23, 14, 6.5, 1.8], fill: "m" },
		],
		rest: (t) => hands(t, [34, 64, 36, 0], [84, 60, 0, 0.5]),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 6);
			const down = i % 2 === 1;
			t.r = down ? [62, 58, 38, -1.5] : [74, 40, 26, -0.4];
			t.l = [34, 64, 36, 0];
			t.gx = 0.4;
			t.gy = 0.6;
			t.lean = down ? 2 : -1;
			if (down) t.squint = 1;
			kick(i, (s) => {
				if (!down) return;
				s.sy.v -= 1.4;
				s.sx.v += 0.8;
			});
		},
	},
	// Shipper: a bullet holding up a rocket that shakes and fires as it ships.
	trumpeter: {
		shape: { w: 50, h: 64, kind: "arch", top: 2.1, bottom: 5 },
		pieces: [],
		r: [
			{ path: "M0 -36 C6 -29 6 -17 4.5 -10 H-4.5 C-6 -17 -6 -29 0 -36Z", fill: "W" },
			{ circle: [0, -24, 2.6], fill: "Q" },
			{ path: "M-4.5 -15 L-9 -7 L-4.5 -9.5Z M4.5 -15 L9 -7 L4.5 -9.5Z", fill: "A" },
			{ path: "M-3 -9 Q0 4 3 -9Z", fill: "G", ring: true },
		],
		rest: (t) => hands(t, [15, 62, 0, 0], [85, 60, 0, 0.15]),
		play: (phase, t, kick, buzz) => {
			const up = phase > 0.1 && phase < 0.88;
			const fire = phase > 0.25 && phase < 0.85 ? Math.exp(-(phase - 0.25) * 1.8) : 0;
			if (up) {
				t.r = [84, 40 - 12 * fire, 4, 0.05];
				t.l = [12, 50, 0, 0];
				t.gx = 0.9;
				t.gy = -0.7;
				t.lean = 3;
			}
			buzz.value = fire;
			if (fire > 0.4) t.happy = 1;
			kick(up ? 1 : 0, (s) => {
				s.sy.v -= 0.8;
			});
		},
	},
	// Deep Focus: a circle in headphones, nodding along.
	listener: {
		shape: { w: 62, h: 60, kind: "ellipse" },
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
	// Planner: a tall block ticking off a checklist on a clipboard.
	arranger: {
		shape: { w: 44, h: 64, kind: "soft", sides: 4, crisp: 5.5 },
		pieces: [
			{
				at: [50, 69, 34],
				flat: true,
				shapes: [
					{ rect: [33, 56, 34, 27, 3], fill: "S" },
					{ rect: [36, 59, 28, 21, 1.5], fill: "P" },
					{ rect: [44, 53.5, 12, 5, 1.5], fill: "m" },
					{ path: "M39.5 63.5 l1.4 1.5 l2.6-3.2 M39.5 69 l1.4 1.5 l2.6-3.2", stroke: "Y", width: 1.6 },
					{ rect: [39.5, 72.5, 3.6, 3.6, 0.8], stroke: "L", width: 1 },
					{ path: "M46 63.8 H60 M46 69.3 H58 M46 74.3 H59", stroke: "L", width: 1.6 },
				],
			},
		],
		r: [{ path: "M0 0 L-6 9", stroke: "K", width: 3 }],
		rest: (t) => hands(t, [15, 62, 0, 0], [68, 62, 36, 0]),
		play: (phase, t, kick) => {
			const row = Math.min(2, Math.floor(phase * 3));
			const across = (phase * 3) % 1;
			t.r = [across < 0.35 ? 44 : 66 - 20 * across, 54 + row * 5 + Math.sin(phase * 120) * 0.8, 36, 0];
			t.gy = 0.9;
			t.pitch = 0.6;
			kick(row, (s) => {
				s.sy.v -= 0.5;
			});
		},
	},
	// Reviewer: a diamond sweeping a magnifying glass across the work, eyes following.
	singer: {
		shape: { w: 66, h: 66, kind: "soft", sides: 4, crisp: 3.6, rot: 45 },
		pieces: [],
		r: [
			{ path: "M0 0 L0 -9", stroke: "V", width: 3.2 },
			{ circle: [0, -16.5, 7.5], fill: "Q", opacity: 0.35, stroke: "K", width: 2.6 },
			{ path: "M-3.5 -19.5 Q-2 -22 1 -22.5", stroke: "W", width: 1.4 },
		],
		rest: (t) => hands(t, [15, 62, 0, 0], [85, 62, 0, 0.2]),
		play: (phase, t, kick) => {
			const x = Math.sin(phase * Math.PI * 2);
			t.r = [50 + 22 * x, 58, 30, -0.15 * x];
			t.gx = x * 0.9;
			t.gy = 0.5;
			t.lean = x * 2;
			if (phase > 0.62 && phase < 0.82) t.squint = 1;
			else if (phase > 0.86) t.happy = 1;
			kick(phase > 0.62 ? 1 : 0, (s) => {
				s.sy.v -= 0.6;
			});
		},
	},
	// Coder: a wide bar typing on a keyboard.
	pianist: {
		shape: { w: 80, h: 46, kind: "soft", sides: 4, crisp: 5.5 },
		pieces: [{ at: [50, 70, 36], flat: true, shapes: [{ rect: [9, 63, 82, 14, 3], fill: "K" }, ...KEYCAPS] }],
		rest: (t) => hands(t, [33, 61, 38, 0], [67, 61, 38, 0]),
		play: (phase, t, kick) => {
			const i = beatOf(phase, 12);
			const [lx, ly] = [[26, 62], [32, 58], [22, 62], [36, 58], [28, 62], [20, 58]][i % 6];
			const [rx, ry] = [[70, 58], [64, 62], [76, 58], [60, 62], [72, 58], [80, 62]][(i * 5) % 6];
			t.l = [lx, ly, 38, 0];
			t.r = [rx, ry, 38, 0];
			t.gy = 0.7;
			t.lean = ((i % 4) - 1.5) * 0.8;
			kick(i, (s) => {
				s.sy.v -= 0.35;
			});
		},
	},
	// Debugger: a dome swinging a net at a bug that hovers by its head.
	guitarist: {
		shape: { w: 72, h: 50, kind: "arch", top: 2, bottom: 6 },
		pieces: [
			{
				at: [22, 34, 6],
				tool: true,
				shapes: [
					{ path: "M19 31.5 l-2.5 -2.5 M19 36.5 l-2.5 2.5 M18.5 34 h-3 M25 31.5 l2.5 -2.5 M25 36.5 l2.5 2.5 M25.5 34 h3", stroke: "K", width: 1.1 },
					{ ellipse: [22, 34.5, 4, 4.6], fill: "A" },
					{ circle: [22, 30, 2.2], fill: "K" },
					{ path: "M22 31 V39", stroke: "R", width: 1 },
				],
			},
		],
		r: [
			{ path: "M0 0 L0 -18", stroke: "V", width: 2.8 },
			{ path: "M-8 -25 Q0 -9 8 -25", fill: "W", opacity: 0.55 },
			{ ellipse: [0, -25, 8, 5.5], stroke: "m", width: 2 },
		],
		rest: (t) => hands(t, [15, 62, 0, 0], [85, 60, 0, 0.25]),
		play: (phase, t, kick) => {
			t.gx = -0.9;
			t.gy = -0.6;
			if (phase < 0.4) {
				t.r = [92, 46, 0, 0.9];
				t.lean = 4;
			} else if (phase < 0.62) {
				t.r = [34, 38, 12, -1.3];
				t.lean = -4;
				t.squint = 1;
				kick(1, (s) => {
					s.sy.v -= 1.2;
				});
			} else {
				t.r = [40, 42, 10, -0.9];
				t.happy = 1;
			}
			t.tool = Math.sin(phase * 60) * 0.25;
		},
	},
	// Fixer: a hexagon turning a wrench that sparks when the fix lands.
	tuner: {
		shape: { w: 68, h: 60, kind: "soft", sides: 6, crisp: 8, rot: 90 },
		pieces: [],
		r: [
			{ path: "M0 0 L0 -14", stroke: "m", width: 3.6 },
			{ path: "M-6.5 -16 A7 7 0 0 1 -3 -24.5 V-19.5 H3 V-24.5 A7 7 0 0 1 6.5 -16 A7 7 0 0 1 -6.5 -16Z", fill: "m" },
			{ path: "M10 -26 l3.5 -3.5 M12 -19 h5 M7 -30 l1 -4.5", stroke: "G", width: 1.8, ring: true },
		],
		rest: (t) => hands(t, [15, 62, 0, 0], [85, 60, 0, 0.15]),
		play: (phase, t, kick, buzz) => {
			const turning = phase > 0.1 && phase < 0.7;
			const spark = phase > 0.6 && phase < 0.95 ? Math.exp(-(phase - 0.6) * 4) : 0;
			if (turning) {
				t.r = [76, 48, 10, 0.2 + 0.7 * Math.sin(phase * Math.PI * 7)];
				t.gx = 0.7;
				t.gy = -0.2;
				if (phase > 0.4) t.squint = 1;
			} else if (phase >= 0.7) t.r = [80, 46, 8, 0.3];
			buzz.value = spark;
			if (spark > 0.3) t.happy = 1;
			kick(turning ? Math.floor(phase * 7) : -2, (s) => {
				s.sy.v -= 0.4;
			});
		},
	},
	// Closer: an octagon that brings a { and a } together and shuts them, done.
	crash: {
		shape: { w: 62, h: 62, kind: "soft", sides: 8, crisp: 20 },
		pieces: [],
		l: BRACE(1),
		r: BRACE(-1),
		rest: (t) => hands(t),
		play: (phase, t, kick) => {
			if (phase < 0.36) {
				hands(t, [5, 44, 0, -0.15], [95, 44, 0, 0.15]);
				t.sy = 1.04;
				t.open = 1;
			} else if (phase < 0.62) {
				hands(t, [44, 52, 30, 0], [56, 52, 30, 0]);
				t.squint = 1;
				kick(1, (s) => {
					s.sy.v -= 3.5;
					s.sx.v += 2.6;
				});
			} else {
				hands(t, [45, 52, 30, 0], [55, 52, 30, 0]);
				t.happy = 1;
			}
		},
	},
};

/** Each character's body with nothing in its hands, for places that show only who a bot is. */
export const PLAIN_FIGURES = {} as Record<BotCharacter, Figure>;
for (const character of Object.keys(FIGURES) as BotCharacter[]) {
	PLAIN_FIGURES[character] = { shape: FIGURES[character].shape, pieces: [], rest: (t) => hands(t), play: () => {} };
}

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
		open: figure.half ? 0.5 : 1, happy: 0, squint: 0, tool: 0, float: 0, roll: 0, bodyY: 0, spin: false,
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
	if (pose.hop === 0) Object.assign(t, { sy: 0.84, sx: 1.12, bodyY: 2 });
	else if (pose.hop === 1) Object.assign(t, { sy: 1.08, sx: 0.94, bodyY: -16 });
	else if (pose.hop === 2) Object.assign(t, { sy: 0.86, sx: 1.1 });
	if (pose.spin !== undefined && turn === undefined) {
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
const SCALARS = ["sx", "sy", "lean", "yaw", "pitch", "gx", "gy", "open", "happy", "squint", "tool", "float", "roll", "bodyY"] as const;

/** Stiffness and damping: the body and hands overshoot a little; eyes and blinks barely do. */
export function createSprings(): Springs {
	const spring = (x: number, k: number, c: number): Spring => ({ x, v: 0, t: x, k, c });
	return {
		sx: spring(1, 380, 12), sy: spring(1, 380, 12), lean: spring(0, 200, 12),
		yaw: spring(0, 150, 13), pitch: spring(0, 260, 22), gx: spring(0, 420, 30), gy: spring(0, 420, 30),
		open: spring(1, 1800, 75), happy: spring(0, 700, 40), squint: spring(0, 700, 40),
		tool: spring(0, 300, 14), float: spring(0, 200, 22), roll: spring(0, 200, 20), bodyY: spring(0, 520, 20),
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
	if (!targets.spin || targets.yaw === 0) {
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
/** Where the body's middle is drawn (y 55, less the rise of looking from a little above); nothing ever moves it. */
const MIDDLE = 51.8;
/** The front and back faces sit at z ±DEPTH and roll into the sides over a quarter circle of radius BEVEL. */
const DEPTH = 16;
const BEVEL = 12;
/** Points around every outline, evenly spaced, so the sides and lighting work alike for every shape. */
const RING = 128;
/** A soft light from above, a little left and in front. */
const LIGHT_LENGTH = Math.hypot(-0.25, -0.8, 0.55);
const LIGHT = [-0.25 / LIGHT_LENGTH, -0.8 / LIGHT_LENGTH, 0.55 / LIGHT_LENGTH] as const;
/** Strips around the body (every `stride` outline points) and bands across each rounded face; small faces need fewer. */
const DETAIL = { fine: { stride: 2, steps: 9 }, coarse: { stride: 4, steps: 5 } } as const;
/** The most shading tones a frame draws; the face's paths are a pool of this many. */
export const FACET_TONES = 24;

type Flat = [x: number, y: number];

function hull(points: Flat[]): Flat[] {
	const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const cross = (o: Flat, a: Flat, b: Flat) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
	const lower: Flat[] = [];
	const upper: Flat[] = [];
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

/** The outline of a body, densely sampled, centred on x 0 and y 55. */
function outline(shape: BodyShape): Flat[] {
	const { w, h } = shape;
	const around = (count: number, at: (angle: number) => Flat) => Array.from({ length: count }, (_, i) => at((i / count) * 2 * Math.PI));
	const fit = (points: Flat[]): Flat[] => {
		const xs = points.map((p) => p[0]);
		const ys = points.map((p) => p[1]);
		const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
		return points.map(([x, y]) => [((x - x0) / (x1 - x0) - 0.5) * w, 55 + ((y - y0) / (y1 - y0) - 0.5) * h]);
	};
	const power = (v: number, p: number) => Math.sign(v) * Math.abs(v) ** p;
	switch (shape.kind) {
		case "squircle":
			return around(400, (a) => [(w / 2) * power(Math.cos(a), 0.5), 55 + (h / 2) * power(Math.sin(a), 0.5)]);
		case "ellipse":
			return around(400, (a) => [(w / 2) * Math.cos(a), 55 + (h / 2) * Math.sin(a)]);
		case "soft": {
			// A point's size is the `crisp`-norm of how far it reaches toward each side,
			// so every side bows out, every corner rounds, and the shape stays convex.
			const { sides: count, crisp, rot = 0 } = shape;
			const sides = Array.from({ length: count }, (_, k): Flat => {
				const a = ((rot + (k * 360) / count) * Math.PI) / 180;
				return [Math.cos(a), Math.sin(a)];
			});
			return fit(
				around(720, (a) => {
					const [c, s] = [Math.cos(a), Math.sin(a)];
					const size = sides.reduce((sum, [ux, uy]) => sum + Math.max(0, c * ux + s * uy) ** crisp, 0) ** (1 / crisp);
					return [c / size, s / size];
				}),
			);
		}
		case "arch": {
			const { top, bottom } = shape;
			return fit(
				around(600, (a) => {
					const n = Math.sin(a) < 0 ? top : bottom;
					return [power(Math.cos(a), 2 / n), power(Math.sin(a), 2 / n)];
				}),
			);
		}
	}
}

/** `points` respaced evenly along their length into RING points. */
function resample(points: Flat[]): Flat[] {
	const length = [0];
	for (let i = 1; i <= points.length; i++) {
		const a = points[i - 1];
		const b = points[i % points.length];
		length.push(length[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
	}
	const total = length[points.length];
	const out: Flat[] = [];
	let j = 0;
	for (let k = 0; k < RING; k++) {
		const d = (k / RING) * total;
		while (length[j + 1] < d) j++;
		const a = points[j];
		const b = points[(j + 1) % points.length];
		const u = (d - length[j]) / (length[j + 1] - length[j] || 1);
		out.push([a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]);
	}
	return out;
}

/** The outward direction of the edge from `a` to `c`. */
function outward(a: Flat, c: Flat): Flat {
	let nx = c[1] - a[1];
	let ny = a[0] - c[0];
	if (nx * (a[0] + c[0]) + ny * (a[1] + c[1] - 110) < 0) {
		nx = -nx;
		ny = -ny;
	}
	const length = Math.hypot(nx, ny) || 1;
	return [nx / length, ny / length];
}

type Level = {
	stride: number;
	/** The rings from the back face round to the front: how far each is pulled in, its depth, and its angle on the bevel. */
	profile: [inset: number, z: number, angle: number][];
	/**
	 * The outward normal of every strip, band by band between two rings, taken
	 * from the strip's own corners, so it stays true where a tight corner pulls
	 * the bevel in less than a full quarter circle.
	 */
	normals: Point[][];
};

type Geometry = {
	ring: Flat[];
	/**
	 * How each ring point moves per unit of the bevel's inset: inward along its
	 * outward direction, scaled down at tight corners so the faces never fold over.
	 */
	pull: Flat[];
	/** Half the body's width at a height, so hands at the sides hug each shape's own edge. */
	halfAt: (y: number) => number;
	bottom: number;
	feet: Flat[];
	eyeX: number;
	eyeY: number;
	/** From the squircle's layout, where tools and hands are placed, to this body's size. */
	mx: (x: number) => number;
	my: (y: number) => number;
	levels: Record<keyof typeof DETAIL, Level>;
};

const geometries = new WeakMap<BodyShape, Geometry>();
function geometryOf(shape: BodyShape): Geometry {
	const known = geometries.get(shape);
	if (known) return known;
	const { w, h } = shape;
	const ring = resample(outline(shape));
	const edges = ring.map((a, i) => outward(a, ring[(i + 1) % RING]));
	// The radius of the outline's curve at each point: the turn between its two edges over their length.
	const radius = ring.map((p, i) => {
		const [a, c] = [edges[(i + RING - 1) % RING], edges[i]];
		const turn = Math.acos(clamp(a[0] * c[0] + a[1] * c[1], -1, 1));
		const [before, after] = [ring[(i + RING - 1) % RING], ring[(i + 1) % RING]];
		const length = (Math.hypot(p[0] - before[0], p[1] - before[1]) + Math.hypot(after[0] - p[0], after[1] - p[1])) / 2;
		return turn > 1e-6 ? length / turn : Infinity;
	});
	// A ring pulled in further than a corner's radius folds over itself, so near a
	// tight corner (the tightest within four points, to ease in) the bevel reaches
	// in only 0.8 of that radius. Every body's corners still roll in at least 5.8.
	const pull = ring.map((_, i): Flat => {
		const [a, c] = [edges[(i + RING - 1) % RING], edges[i]];
		const length = Math.hypot(a[0] + c[0], a[1] + c[1]) || 1;
		let tightest = Infinity;
		for (let d = -4; d <= 4; d++) tightest = Math.min(tightest, radius[(i + d + RING) % RING]);
		const reach = Math.min(1, (0.8 * tightest) / BEVEL);
		return [((a[0] + c[0]) / length) * reach, ((a[1] + c[1]) / length) * reach];
	});
	const level = ({ stride, steps }: { stride: number; steps: number }): Level => {
		const profile: Level["profile"] = [];
		for (let j = steps; j >= 0; j--) {
			const a = ((j / steps) * Math.PI) / 2;
			profile.push([BEVEL * (1 - Math.cos(a)), -(DEPTH - BEVEL) - BEVEL * Math.sin(a), a]);
		}
		for (let j = 0; j <= steps; j++) {
			const a = ((j / steps) * Math.PI) / 2;
			profile.push([BEVEL * (1 - Math.cos(a)), DEPTH - BEVEL + BEVEL * Math.sin(a), a]);
		}
		// Each strip's normal is the cross of its diagonals, turned to face away
		// from the body (the side the uncapped quarter circle's normal points to).
		const count = RING / stride;
		const at = (r: number, inset: number, z: number): Point => [ring[r][0] - pull[r][0] * inset, ring[r][1] - pull[r][1] * inset, z];
		const normals: Point[][] = [];
		for (let b = 0; b + 1 < profile.length; b++) {
			const [ia, za, aa] = profile[b];
			const [ib, zb, ab] = profile[b + 1];
			const angle = (aa + ab) / 2;
			const across = Math.cos(angle);
			const nz = (za + zb > 0 ? 1 : -1) * Math.sin(angle);
			const band: Point[] = [];
			for (let i = 0; i < count; i++) {
				const [p, q] = [i * stride, ((i + 1) % count) * stride];
				const away = outward(ring[p], ring[q]);
				const guess: Point = [away[0] * across, away[1] * across, nz];
				const [n0, n1, f0, f1] = [at(p, ia, za), at(q, ia, za), at(p, ib, zb), at(q, ib, zb)];
				const d1 = [f1[0] - n0[0], f1[1] - n0[1], f1[2] - n0[2]];
				const d2 = [f0[0] - n1[0], f0[1] - n1[1], f0[2] - n1[2]];
				const n: Point = [d1[1] * d2[2] - d1[2] * d2[1], d1[2] * d2[0] - d1[0] * d2[2], d1[0] * d2[1] - d1[1] * d2[0]];
				const length = Math.hypot(n[0], n[1], n[2]);
				if (length < 1e-9) {
					band.push(guess);
					continue;
				}
				const sign = n[0] * guess[0] + n[1] * guess[1] + n[2] * guess[2] < 0 ? -1 : 1;
				band.push([(sign * n[0]) / length, (sign * n[1]) / length, (sign * n[2]) / length]);
			}
			normals.push(band);
		}
		return { stride, profile, normals };
	};
	// The feet stand on the outline's own bottom edge under them.
	const footY = (x: number) => Math.max(...ring.filter(([px, py]) => py > 55 && Math.abs(px - x) < 4).map(([, py]) => py)) - 2;
	const footX = Math.min(12, w * 0.19);
	const geometry: Geometry = {
		ring,
		pull,
		halfAt: (y) => {
			let half = 0;
			for (const [px, py] of ring) if (Math.abs(py - y) < 3) half = Math.max(half, Math.abs(px));
			return half || w / 2;
		},
		bottom: 55 + h / 2,
		feet: [[-footX, footY(-footX)], [footX, footY(footX)]],
		eyeX: shape.eyeX ?? Math.max(7.5, (10 * w) / 62),
		eyeY: shape.eyeY ?? 55 - 0.12 * h,
		mx: (x) => 50 + ((x - 50) * w) / 62,
		my: (y) => 55 + ((y - 55) * h) / 50,
		levels: { fine: level(DETAIL.fine), coarse: level(DETAIL.coarse) },
	};
	geometries.set(shape, geometry);
	return geometry;
}

/**
 * How a surface facing (nx, ny, nz) is lit, as the percent of white (above 0)
 * or black (below) mixed into the bot's colour: more or less than the front face
 * catches, so the front is the colour itself, the top lifts a little and the
 * edges roll off softly. In steps of 2, which the face's blur hides.
 */
function tone(nx: number, ny: number, nz: number): number {
	const d = nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2] - LIGHT[2];
	return 2 * Math.round((d > 0 ? d * 34 : d * 15) / 2);
}

export type EyeFrame =
	| { kind: "open"; x: number; y: number; width: number; height: number; radius: number }
	| { kind: "line"; d: string; transform: string }
	| { kind: "hidden" };

/** Every attribute that moves, for one frame. Tones are percents of white (above 0) or black (below) mixed into the bot's colour. */
export type FigureFrame = {
	/** Turns the whole figure, feet and all, about the body's middle as it floats. */
	float: string;
	body: string;
	/** The silhouette, under the lit strips so no seam shows between them. */
	side: string;
	sideTone: number;
	/** The visible strips of the sides and rounded faces, one path per tone, darkest first; at most FACET_TONES. */
	facets: { tone: number; d: string }[];
	/** The flat middle of whichever face is toward the viewer. */
	cap: string;
	capTone: number;
	feet: { x: number; y: number; width: number }[];
	eyes: EyeFrame[];
	/** One per piece, then the left and right hands. `hold` stretches what a hand holds along its length as the figure turns. */
	pieces: { transform: string; hold: string | null; back: boolean }[];
	band: string | null;
	ring: number;
};

/** The pieces of a figure in the order `figureFrame` lays them out: its fixed pieces, then the two hands. */
export function figureParts(figure: Figure): ({ piece: Piece } | { hand: "l" | "r"; shapes: Shape[] })[] {
	return [...figure.pieces.map((piece) => ({ piece })), { hand: "l" as const, shapes: figure.l ?? [] }, { hand: "r" as const, shapes: figure.r ?? [] }];
}

/** One frame of `figure` on `springs`; `fine` draws the rounded faces in more strips, for faces big enough to show them. */
export function figureFrame(figure: Figure, s: Springs, buzz: number, clock: number, fine = true): FigureFrame {
	const g = geometryOf(figure.shape);
	const level = g.levels[fine ? "fine" : "coarse"];
	const co = Math.cos(s.yaw.x);
	const si = Math.sin(s.yaw.x);
	const pitch = s.pitch.x;
	const lift = 0.2 - pitch * 0.06;
	// Nearer points sit lower, as seen from a little above. The body's middle
	// (x 50, y MIDDLE) never moves: every turn, tilt, lean, squash and roll pivots
	// on it, so whatever sits beside a face (a working row's words) stays centred on it.
	const at = (x: number, y: number, z: number): [number, number, number] => {
		const zz = -x * si + z * co;
		return [50 + x * co + z * si, y + zz * lift - DEPTH * 0.2, zz];
	};
	const pt = (p: [number, number, number] | Flat) => `${f(p[0])} ${f(p[1])}`;
	// Rings around the body along the bevel, each pulled in by its inset and set at its depth.
	const ringAt = (inset: number, z: number, step: number) => {
		const out: [number, number, number][] = [];
		for (let i = 0; i < RING; i += step) out.push(at(g.ring[i][0] - g.pull[i][0] * inset, g.ring[i][1] - g.pull[i][1] * inset, z));
		return out;
	};
	const rings = level.profile.map(([inset, z]) => ringAt(inset, z, level.stride));
	const front = ringAt(BEVEL, DEPTH, 1);
	const back = ringAt(BEVEL, -DEPTH, 1);
	const middle = level.profile.length / 2;
	const outline = hull([...rings[middle - 1], ...rings[middle], ...front, ...back].map(([x, y]): Flat => [x, y]));
	// Every band between two rings, strip by strip. Only strips facing the viewer
	// (from in front and a little above) are drawn; on a convex body they never
	// overlap, so strips of one tone share a path.
	const tones = new Map<number, string>();
	for (let b = 0; b + 1 < rings.length; b++) {
		const band = level.normals[b];
		const count = band.length;
		for (let i = 0; i < count; i++) {
			const [nx, ny, nz] = band[i];
			const tx = nx * co + nz * si;
			const tz = -nx * si + nz * co;
			if (-ny * lift + tz <= 0) continue;
			const k = (i + 1) % count;
			const [near, far] = [rings[b], rings[b + 1]];
			const key = tone(tx, ny, tz);
			tones.set(key, (tones.get(key) ?? "") + `M${pt(near[i])} L${pt(near[k])} L${pt(far[k])} L${pt(far[i])}Z`);
		}
	}
	// Darkest first, so where two strips meet the lighter one sits on top.
	const facets = [...tones].sort((a, b) => a[0] - b[0]).map(([key, d]) => ({ tone: key, d }));
	while (facets.length > FACET_TONES) {
		const extra = facets.pop()!;
		facets[facets.length - 1].d += extra.d;
	}
	const cap = co >= 0 ? front : back;
	// The feet stay under the body's bottom edge as it squashes and stretches about its middle.
	const bottom = (s.sy.x - 1) * (g.bottom - MIDDLE);
	const footWidth = 13 * (0.6 + 0.4 * Math.abs(co));
	// Afloat, the feet hang a little lower and apart, and swing in turn.
	const dangle = s.float.x;
	const feet = g.feet.map(([x, y], i) => {
		const [fx, fy] = at(x, y, 4);
		const swing = dangle * 2.2 * Math.sin((clock / 1000) * 4.2 + i * Math.PI);
		return { x: f(fx - footWidth / 2 + Math.sign(x) * 2.5 * dangle), y: f(fy + bottom + 3 * dangle + swing + Math.min(0, s.bodyY.x)), width: f(footWidth) };
	});
	const open = clamp(s.open.x, 0.04, 1.2);
	const happy = s.happy.x;
	const squint = s.squint.x;
	const eyes: EyeFrame[] = [-g.eyeX, g.eyeX].map((ex, k) => {
		const [x0, y0] = at(ex, g.eyeY, DEPTH);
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
		const base = y + 7 - (1 - Math.min(1, open)) * 3;
		return { kind: "open", x: f(x - width / 2), y: f(base - height), width: f(width), height: f(height), radius: f(Math.min(width, height) * 0.4) };
	});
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
		let hx = g.mx(x);
		if ("hand" in part) {
			// A hand out at the side hugs this body's edge at its height instead of the squircle's.
			const off = Math.abs(x - 50);
			const hug = clamp((off - 18) / 12, 0, 1);
			hx = hx * (1 - hug) + (50 + Math.sign(x - 50) * (g.halfAt(g.my(y)) + off - 31)) * hug;
		}
		const [px, py, pz] = at(hx - 50, g.my(y), z > 0 ? z * 0.68 : z);
		if (!("hand" in part) && part.piece.side) cups.push(px);
		return {
			transform: `translate(${f(px)} ${f(py)}) scale(${f(scale)} 1) rotate(${f((angle * 180) / Math.PI)}) translate(${f(-ox)} ${f(-oy)})`,
			hold,
			back: pz < -1,
		};
	});
	const [left, right] = cups.sort((a, b) => a - b);
	const [bandFoot, bandTop] = [f(g.my(36)), f(g.my(6))];
	return {
		float: `rotate(${f(s.roll.x)} 50 ${MIDDLE})`,
		body: `translate(50 ${f(MIDDLE + s.bodyY.x)}) rotate(${f(s.lean.x)}) scale(${f(s.sx.x)} ${f(s.sy.x)}) translate(-50 ${-MIDDLE})`,
		side: `M${outline.map(pt).join(" L")}Z`,
		sideTone: tone(1, 0.3, 0),
		facets,
		cap: `M${cap.map(pt).join(" L")}Z`,
		capTone: co >= 0 ? tone(si, 0, co) : tone(-si, 0, -co),
		feet,
		eyes,
		pieces,
		band: figure.band && left !== undefined && right !== undefined ? `M${f(left)} ${bandFoot} C${f(left)} ${bandTop} ${f(right)} ${bandTop} ${f(right)} ${bandFoot}` : null,
		ring: f(buzz),
	};
}

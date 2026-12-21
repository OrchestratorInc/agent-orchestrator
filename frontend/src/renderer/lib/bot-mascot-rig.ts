import { BOT_CHARACTERS, type BotCharacter } from "./bot-palette";

// A 100 unit square with z toward the viewer; the body's front face runs from 19,30 to 81,80, and --B, --C, --D, --T are set on the svg.
const FILLS: Record<string, string> = {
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
const paint = (html: string) => html.replace(/var\(--([A-Za-z])\)/g, (all, key: string) => FILLS[key] ?? all);

type Hand = [x: number, y: number, z: number, angle: number];
interface Target {
	by: number;
	sx: number;
	sy: number;
	lean: number;
	yaw: number;
	spin: number | null;
	seg: number;
	pitch: number;
	gx: number;
	gy: number;
	open: number;
	happy: number;
	squint: number;
	mouth: number;
	tool: number;
	buzz: number;
	l: Hand;
	r: Hand;
}
interface Spring {
	x: number;
	v: number;
	t: number;
	k: number;
	c: number;
}
const SPRUNG = ["by", "sx", "sy", "lean", "pitch", "gx", "gy", "open", "happy", "squint", "mouth", "tool"] as const;
const HAND_AXES = ["x", "y", "z", "a"] as const;
type SpringKey = (typeof SPRUNG)[number] | "yaw" | `${"l" | "r"}${(typeof HAND_AXES)[number]}`;
type Springs = Record<SpringKey, Spring>;
type Kick = (beat: number, push: (s: Springs) => void) => void;

interface Piece {
	at: [x: number, y: number, z: number];
	html: string;
	flat?: boolean;
	tool?: boolean;
	side?: boolean;
}
interface Character {
	pieces: Piece[];
	l?: string;
	r?: string;
	band?: boolean;
	half?: boolean;
	mouth?: boolean;
	rest(T: Target): void;
	play(phase: number, T: Target, kick: Kick): void;
}

const HAND = '<rect x="-6.5" y="-6.5" width="13" height="13" rx="5" fill="var(--C)"/>';
const STICK = '<path d="M0 0 L0 -19" stroke="var(--S)" stroke-width="3" stroke-linecap="round"/>';
const CYMBAL =
	'<ellipse cy="-6" rx="12" ry="3.4" fill="var(--G)"/><ellipse cy="-4.6" rx="10" ry="2" fill="var(--g)"/><ellipse cy="-8.2" rx="2.6" ry="1.8" fill="var(--g)"/>';
const rest = (T: Target) => {
	T.l = [15, 62, 0, 0];
	T.r = [85, 62, 0, 0];
};

const CHARACTERS: Record<BotCharacter | "plain", Character> = {
	plain: { pieces: [], rest, play() {} },
	conductor: {
		pieces: [
			{
				at: [50, 67, 31],
				flat: true,
				html: '<path d="M43 63 L50 67 L43 71Z M57 63 L50 67 L57 71Z" fill="var(--K)" stroke="var(--K)" stroke-width="2.4" stroke-linejoin="round"/><circle cx="50" cy="67" r="2.6" fill="var(--K)"/>',
			},
		],
		r: '<path d="M0 0 L0 -24" stroke="var(--W)" stroke-width="2.6" stroke-linecap="round"/>',
		rest: (T) => {
			T.l = [15, 62, 0, 0];
			T.r = [85, 60, 0, 0.5];
		},
		play(ph, T, kick) {
			const i = Math.floor(ph * 4) % 4;
			T.r = (
				[
					[86, 70, 8, 0.9],
					[68, 56, 16, -0.35],
					[93, 54, 4, 1.25],
					[84, 38, 6, 0.25],
				] as Hand[]
			)[i];
			T.l = [15, 58 + (i % 2) * 6, 0, 0];
			T.lean = [-2, 3, -3, 1][i];
			kick(i, (s) => {
				s.sy.v -= 1.2;
				s.by.v += 30;
			});
		},
	},
	drummer: {
		pieces: [
			{
				at: [50, 70, 34],
				flat: true,
				html: '<rect x="29" y="64" width="42" height="15" rx="3" fill="var(--A)"/><rect x="29" y="75" width="42" height="4" rx="2" fill="var(--R)"/><ellipse cx="50" cy="64.5" rx="21" ry="4.5" fill="var(--P)"/>',
			},
		],
		l: STICK,
		r: STICK,
		rest: (T) => {
			T.l = [16, 62, 0, -0.45];
			T.r = [84, 62, 0, 0.45];
		},
		play(ph, T, kick) {
			const i = Math.floor(ph * 8) % 8;
			const left = i % 2 === 0;
			T.l = left ? [37, 57, 30, 2.25] : [30, 47, 24, 1.35];
			T.r = left ? [70, 47, 24, -1.35] : [63, 57, 30, -2.25];
			T.lean = left ? -1.5 : 1.5;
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
				html: '<rect x="48" y="59" width="32" height="5" rx="2.5" fill="var(--G)"/><path d="M78 61.5 L92 51 Q94 61.5 92 72 Z" fill="var(--G)" stroke="var(--G)" stroke-width="2" stroke-linejoin="round"/><rect x="57" y="53" width="3.4" height="7" rx="1.2" fill="var(--g)"/><rect x="63" y="53" width="3.4" height="7" rx="1.2" fill="var(--g)"/><rect x="69" y="53" width="3.4" height="7" rx="1.2" fill="var(--g)"/><circle cx="48" cy="61.5" r="3" fill="var(--g)"/>',
			},
		],
		rest: (T) => {
			T.l = [15, 62, 0, 0];
			T.r = [64, 66, 35, 0];
		},
		play(ph, T, kick) {
			const i = Math.floor(ph * 8) % 8;
			T.tool = -0.16 - (i % 2 ? 0 : 0.08);
			T.r = [64, i % 2 ? 63.5 : 60.5, 35, 0];
			T.l = [15, i < 4 ? 59 : 64, 0, 0];
			T.sx = 1.03;
			T.lean = -2;
			kick(i, (s) => {
				s.sx.v += 0.6;
			});
		},
	},
	listener: {
		band: true,
		half: true,
		pieces: [
			{ side: true, at: [18, 46, 0], html: '<rect x="13" y="36" width="10" height="20" rx="5" fill="var(--A)"/>' },
			{ side: true, at: [82, 46, 0], html: '<rect x="77" y="36" width="10" height="20" rx="5" fill="var(--A)"/>' },
		],
		rest: (T) => {
			T.l = [15, 64, 0, 0];
			T.r = [85, 64, 0, 0];
		},
		play(ph, T, kick) {
			const i = Math.floor(ph * 4) % 4;
			T.l = [11, 47, 0, 0];
			T.r = [89, 47, 0, 0];
			T.lean = i % 2 ? 5 : -5;
			T.happy = 1;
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
				html: '<rect x="34" y="57" width="32" height="24" rx="2.5" fill="var(--P)"/><path d="M39 63 H61 M39 68 H61 M39 73 H53" stroke="var(--L)" stroke-width="1.8" stroke-linecap="round"/>',
			},
		],
		r: '<path d="M0 0 L-6 9" stroke="var(--K)" stroke-width="3" stroke-linecap="round"/>',
		rest: (T) => {
			T.l = [15, 62, 0, 0];
			T.r = [68, 62, 36, 0];
		},
		play(ph, T, kick) {
			const row = Math.min(2, Math.floor(ph * 3));
			const across = (ph * 3) % 1;
			T.r = [66 - 20 * across, 54 + row * 5 + Math.sin(ph * 120) * 0.8, 36, 0];
			T.gy = 0.9;
			T.pitch = 0.6;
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
				html: '<path d="M50 88 V79" stroke="var(--K)" stroke-width="2.6" stroke-linecap="round"/><path d="M43 88.5 H57" stroke="var(--K)" stroke-width="3" stroke-linecap="round"/><rect x="45" y="67" width="10" height="12" rx="4" fill="var(--M)"/><rect x="45" y="73" width="10" height="2.4" fill="var(--m)"/>',
			},
		],
		rest,
		play(ph, T, kick) {
			const i = Math.floor(ph * 8) % 8;
			const sway = Math.sin(ph * Math.PI * 4);
			T.mouth = [1, 0.35, 0.85, 0.2, 1, 0.5, 0.9, 0.3][i];
			T.tool = sway * 0.14;
			T.lean = sway * 3;
			T.r = [57, 71, 36, 0];
			T.l = ph < 0.5 ? [9, 46, 0, 0] : [15, 62, 0, 0];
			if (ph > 0.2 && ph < 0.7) T.happy = 1;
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
				html: '<rect x="7" y="64" width="86" height="10" rx="2.5" fill="var(--P)"/><path d="M15 64 v5.5 M22 64 v5.5 M36 64 v5.5 M43 64 v5.5 M50 64 v5.5 M64 64 v5.5 M71 64 v5.5 M85 64 v5.5" stroke="var(--K)" stroke-width="3.2"/><rect x="7" y="73" width="86" height="4" rx="2" fill="var(--K)"/>',
			},
		],
		rest: (T) => {
			T.l = [33, 61, 38, 0];
			T.r = [67, 61, 38, 0];
		},
		play(ph, T, kick) {
			const i = Math.floor(ph * 8) % 8;
			const L = [[22, 61], [30, 56], [38, 61], [28, 56], [18, 61], [32, 56], [40, 61], [26, 56]][i];
			const R = [[70, 56], [62, 61], [78, 56], [68, 61], [82, 56], [66, 61], [74, 56], [64, 61]][i];
			T.l = [L[0], L[1], 38, 0];
			T.r = [R[0], R[1], 38, 0];
			T.lean = ((i % 4) - 1.5) * 1.2;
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
				html: '<path d="M50 68 L13 58" stroke="var(--S)" stroke-width="5" stroke-linecap="round"/><rect x="5" y="52.5" width="10" height="7" rx="2" fill="var(--K)" transform="rotate(15 10 56)"/><circle cx="53" cy="68.5" r="8.5" fill="var(--V)"/><circle cx="64" cy="72" r="11" fill="var(--V)"/><circle cx="57" cy="70" r="3.2" fill="var(--K)"/>',
			},
		],
		rest: (T) => {
			T.l = [24, 60.5, 36, 0];
			T.r = [66, 68, 38, 0];
		},
		play(ph, T, kick) {
			const i = Math.floor(ph * 8) % 8;
			T.r = [66, i % 2 ? 76 : 63, 38, 0];
			T.l = [i < 4 ? 24 : 32, i < 4 ? 60.5 : 62.5, 36, 0];
			T.tool = i % 2 ? 0.03 : -0.03;
			T.lean = i < 4 ? -2 : 2;
			kick(i >> 1, (s) => {
				s.sy.v -= 0.9;
			});
		},
	},
	tuner: {
		r: '<path d="M0 -1 V-10 M-4 -23 V-13 Q-4 -9.5 0 -9.5 Q4 -9.5 4 -13 V-23" stroke="var(--W)" stroke-width="2.6" fill="none" stroke-linecap="round"/><path data-part="ring" d="M9 -25 q4 4 0 8 M13 -28 q7 7 0 14" stroke="var(--W)" stroke-width="1.8" fill="none" stroke-linecap="round" opacity="0"/>',
		pieces: [],
		rest: (T) => {
			T.l = [15, 62, 0, 0];
			T.r = [85, 60, 0, 0.15];
		},
		play(ph, T, kick) {
			const up = ph > 0.1 && ph < 0.88;
			const ringing = ph > 0.25 && ph < 0.85 ? Math.exp(-(ph - 0.25) * 2.5) : 0;
			if (up) {
				T.r = [84, 36, 4, 0.2];
				T.gx = 0.9;
				T.gy = -0.6;
				T.lean = 3;
			}
			T.buzz = ringing;
			if (ringing > 0.45) T.happy = 1;
			kick(up ? 1 : 0, (s) => {
				s.sy.v -= 0.8;
			});
		},
	},
	crash: {
		half: true,
		l: CYMBAL,
		r: CYMBAL,
		pieces: [],
		rest: (T) => {
			T.l = [8, 58, 0, 1.45];
			T.r = [92, 58, 0, -1.45];
		},
		play(ph, T, kick) {
			if (ph < 0.36) {
				T.l = [5, 42, 0, 1.1];
				T.r = [95, 42, 0, -1.1];
				T.sy = 1.04;
				T.open = 1;
			} else if (ph < 0.62) {
				T.l = [41, 57, 30, 1.57];
				T.r = [59, 57, 30, -1.57];
				T.squint = 1;
				kick(1, (s) => {
					s.sy.v -= 3.5;
					s.sx.v += 2.6;
					s.by.v += 60;
				});
			} else T.happy = 1;
		},
	},
};

interface Item {
	el: SVGGElement;
	back: boolean;
	band?: boolean;
	hand?: "l" | "r";
	/** What the hand holds, stretched along its length as the face turns; the mitten keeps its shape. */
	hold?: SVGGElement | null;
	piece?: Piece;
}
export interface MascotRig {
	def: Character;
	index: number;
	s: Springs;
	body: SVGGElement;
	backLayer: SVGGElement;
	frontLayer: SVGGElement;
	sides: SVGPathElement[];
	feet: SVGRectElement[];
	eyes: { rect: SVGRectElement; lid: SVGPathElement }[];
	mouth: SVGEllipseElement;
	items: Item[];
	band: SVGPathElement | null;
	ring: SVGPathElement | null;
	beat: number;
	buzz: number;
	lastSeg: number | null;
	hopAt: number;
	playAt: number;
	since: number;
	shape: string;
}

const spring = (x: number, k: number, c: number): Spring => ({ x, v: 0, t: x, k, c });
function springs(): Springs {
	const hand = (): Spring => spring(0, 420, 19);
	return {
		by: spring(0, 520, 20),
		sx: spring(1, 380, 12),
		sy: spring(1, 380, 12),
		lean: spring(0, 200, 12),
		yaw: spring(0, 150, 13),
		pitch: spring(0, 260, 22),
		gx: spring(0, 420, 30),
		gy: spring(0, 420, 30),
		open: spring(1, 1800, 75),
		happy: spring(0, 700, 40),
		squint: spring(0, 700, 40),
		mouth: spring(0, 900, 30),
		tool: spring(0, 300, 14),
		lx: hand(),
		ly: hand(),
		lz: hand(),
		la: spring(0, 300, 16),
		rx: hand(),
		ry: hand(),
		rz: hand(),
		ra: spring(0, 300, 16),
	};
}

export function integrate(s: Springs, seconds: number) {
	const steps = Math.ceil(seconds * 240);
	if (!steps) return;
	const h = seconds / steps;
	for (const key in s) {
		const q = s[key as SpringKey];
		for (let i = 0; i < steps; i++) {
			q.v += (-q.k * (q.x - q.t) - q.c * q.v) * h;
			q.x += q.v * h;
		}
	}
}

export function settle(s: Springs): boolean {
	for (const key in s) {
		const q = s[key as SpringKey];
		if (Math.abs(q.x - q.t) > 0.01 || Math.abs(q.v) > 0.5) return false;
	}
	snap(s);
	return true;
}
export function snap(s: Springs) {
	for (const key in s) {
		const q = s[key as SpringKey];
		q.x = q.t;
		q.v = 0;
	}
}

const eye = `<rect data-part="eye" fill="${FILLS.E}"/><path data-part="lid" fill="none" stroke="${FILLS.E}" stroke-linecap="round" stroke-linejoin="round"/>`;
function markup(def: Character): string {
	const item = (html: string) => `<g data-part="item">${html}</g>`;
	return paint(
		`<g data-part="feet">${'<rect height="12" rx="5" fill="var(--D)"/>'.repeat(2)}</g>` +
			'<g data-part="rig"><g data-part="back"></g>' +
			'<path data-part="side" fill="var(--C)" stroke="var(--C)" stroke-width="1" stroke-linejoin="round"/>' +
			'<path data-part="top" fill="var(--T)" stroke="var(--T)" stroke-width="1" stroke-linejoin="round"/>' +
			'<path data-part="body" fill="var(--B)" stroke="var(--B)" stroke-width="1" stroke-linejoin="round"/>' +
			`<g data-part="face">${eye.repeat(2)}<ellipse data-part="mouth" fill="${FILLS.E}"/></g>` +
			'<g data-part="front">' +
			(def.band ? item('<path fill="none" stroke="var(--K)" stroke-width="4.5" stroke-linecap="round"/>') : "") +
			def.pieces.map((piece) => item(piece.html)).join("") +
			item(`<g data-part="hold">${def.l ?? ""}</g>${HAND}`) +
			item(`<g data-part="hold">${def.r ?? ""}</g>${HAND}`) +
			"</g></g>",
	);
}

export function buildMascot(el: SVGSVGElement, character: BotCharacter, instrument: boolean, small = false): MascotRig {
	const def = CHARACTERS[instrument ? character : "plain"];
	el.innerHTML = markup(def);
	const all = <T extends Element>(part: string) => [...el.querySelectorAll<T>(`[data-part="${part}"]`)];
	const groups = all<SVGGElement>("item");
	const kinds: Omit<Item, "el" | "back">[] = [...(def.band ? [{ band: true }] : []), ...def.pieces.map((piece) => ({ piece })), { hand: "l" }, { hand: "r" }];
	const items = kinds.map<Item>((kind, i) => ({ ...kind, el: groups[i], back: false, hold: kind.hand ? groups[i].querySelector<SVGGElement>('[data-part="hold"]') : undefined }));
	const lids = all<SVGPathElement>("lid");
	for (const lid of lids) lid.setAttribute("stroke-width", small ? "6" : "3.6");
	const rig: MascotRig = {
		def,
		index: BOT_CHARACTERS.indexOf(character),
		s: springs(),
		body: all<SVGGElement>("rig")[0],
		backLayer: all<SVGGElement>("back")[0],
		frontLayer: all<SVGGElement>("front")[0],
		sides: [all<SVGPathElement>("side")[0], all<SVGPathElement>("top")[0], all<SVGPathElement>("body")[0]],
		feet: [...el.querySelectorAll<SVGRectElement>('[data-part="feet"] rect')],
		eyes: all<SVGRectElement>("eye").map((rect, i) => ({ rect, lid: lids[i] })),
		mouth: all<SVGEllipseElement>("mouth")[0],
		items,
		band: def.band ? groups[0].querySelector("path") : null,
		ring: el.querySelector<SVGPathElement>('[data-part="ring"]'),
		beat: -1,
		buzz: 0,
		lastSeg: null,
		hopAt: Number.NEGATIVE_INFINITY,
		playAt: Number.NEGATIVE_INFINITY,
		since: 0,
		shape: "",
	};
	applyTarget(rig, restTarget(def));
	snap(rig.s);
	drawMascot(rig, 0);
	return rig;
}

const resting = new Map<string, string>();
export function drawResting(el: SVGSVGElement, character: BotCharacter, instrument: boolean) {
	const key = `${character}:${instrument}`;
	const cached = resting.get(key);
	if (cached !== undefined) {
		el.innerHTML = cached;
		return;
	}
	buildMascot(el, character, instrument);
	resting.set(key, el.innerHTML);
}

function restTarget(def: Character): Target {
	const T: Target = {
		by: 0,
		sx: 1,
		sy: 1,
		lean: 0,
		yaw: 0,
		spin: null,
		seg: 0,
		pitch: 0,
		gx: 0,
		gy: 0,
		open: def.half ? 0.5 : 1,
		happy: 0,
		squint: 0,
		mouth: 0,
		tool: 0,
		buzz: 0,
		l: [0, 0, 0, 0],
		r: [0, 0, 0, 0],
	};
	def.rest(T);
	return T;
}

// `quiet` holds still between blinks, so its loop can stop; `face` blinks and breathes.
export type MascotMode = "chat" | "idle" | "show" | "busy" | "face" | "quiet";
type Move = "blink" | "play" | "look" | "hop" | "smile" | "squint" | "turn";
type Routine = { length: number; moves: [start: number, move: Move][] };
const IDLE: Routine = {
	length: 17200,
	moves: [
		[0, "blink"],
		[1400, "play"],
		[4200, "look"],
		[6700, "hop"],
		[7700, "smile"],
		[8800, "blink"],
		[9600, "squint"],
		[11000, "turn"],
		[14400, "play"],
	],
};
const BUSY: Routine = {
	length: 8300,
	moves: [
		[0, "play"],
		[2900, "blink"],
		[3800, "play"],
		[6700, "smile"],
	],
};
// One move, a pause, the next move: each "blink" stretch is the mascot standing by.
const SHOW: Routine = {
	length: 28000,
	moves: [
		[0, "blink"],
		[1800, "play"],
		[4700, "blink"],
		[7100, "look"],
		[9600, "blink"],
		[11800, "hop"],
		[12800, "blink"],
		[15000, "smile"],
		[16600, "blink"],
		[18800, "turn"],
		[22200, "blink"],
		[24400, "squint"],
		[26000, "blink"],
	],
};
const LOOKS = [
	[0, 0],
	[-1, 0.2],
	[0.2, -1],
	[1, 0.1],
	[0, 0],
];
const HOP_LENGTH = 900;
export const PLAY_LENGTH = 2900;
const clamp = (x: number, low = 0, high = 1) => Math.min(high, Math.max(low, x));

// The wall clock, so a face that mounts again carries on mid-loop and two faces of one bot agree.
const clockOf = (rig: MascotRig, now: number) => now + rig.index * 537;
const blinkEvery = (rig: MascotRig) => 4200 + rig.index * 107;

function hop(T: Target, u: number) {
	if (u < 110) {
		T.sy = 0.84;
		T.sx = 1.12;
		T.by = 2;
	} else if (u < 320) {
		T.by = -16;
		T.sy = 1.08;
		T.sx = 0.94;
	} else if (u < 380) {
		T.sy = 0.86;
		T.sx = 1.1;
	}
}

export interface MascotGaze {
	gx: number;
	gy: number;
	hover: boolean;
	xn: number;
	yn: number;
}

export function aimMascot(rig: MascotRig, mode: MascotMode, now: number, gaze: MascotGaze | null): Target {
	const def = rig.def;
	const T = restTarget(def);
	// A preview's routine starts when it appears, so a character just picked faces front first.
	const clock = mode === "show" ? now - rig.since : clockOf(rig, now);
	const routine = mode === "chat" || mode === "idle" ? IDLE : mode === "show" ? SHOW : mode === "busy" ? BUSY : null;
	let move: Move = "blink";
	let u = clock;
	if (routine) {
		const at = clock % routine.length;
		for (const [start, next] of routine.moves) {
			if (at < start) break;
			move = next;
			u = at - start;
		}
	}
	if (mode !== "quiet" && mode !== "show" && mode !== "idle") T.sy = 1 + 0.014 * Math.sin(clock / 700);
	if (move === "blink") {
		const at = u % (routine ? 1750 : blinkEvery(rig));
		if (at >= 480 && at < 620) T.open = 0.06;
	}
	if (move === "look") [T.gx, T.gy] = LOOKS[Math.floor((u % 2500) / 500)];
	if ((move === "smile" || move === "squint") && u % 2600 > 400 && u % 2600 < 1460) T[move === "smile" ? "happy" : "squint"] = 1;
	if (move === "hop") hop(T, u % 1400);
	if (move === "turn") {
		T.seg = u < 300 ? 0 : u < 1500 ? 1 : u < 2900 ? 2 : 3;
		T.spin = [0, Math.PI, 2 * Math.PI, 2 * Math.PI][T.seg];
	}
	let playing = false;
	const once = now - rig.playAt < PLAY_LENGTH;
	if (once || move === "play") {
		const phase = clamp(((once ? now - rig.playAt : u % PLAY_LENGTH) - 220) / 2400);
		if (phase > 0 && phase < 1) {
			playing = true;
			def.play(phase, T, (beat, push) => {
				if (rig.beat === beat) return;
				rig.beat = beat;
				push(rig.s);
			});
		}
	}
	if (!playing) rig.beat = -1;
	if (now - rig.hopAt < HOP_LENGTH) hop(T, now - rig.hopAt);
	if (gaze && mode === "show") {
		// As #12031's faces react: the move goes on, the eyes glance, and the head turns and tilts by one step.
		T.gx = gaze.gx;
		T.gy = gaze.gy;
		T.spin = null;
		T.yaw = gaze.xn * 0.38;
		T.pitch = gaze.yn;
	} else if (gaze) {
		T.gx = gaze.gx;
		T.gy = gaze.gy;
		if (T.open > 0.2) T.open = 1;
		T.happy = 0;
		T.squint = 0;
		if (gaze.hover) {
			T.spin = null;
			T.yaw = gaze.xn * 0.38;
			T.pitch = gaze.yn;
			T.lean += gaze.xn * 3;
		}
	}
	return T;
}

export function quietFor(rig: MascotRig, now: number): number {
	if (now - rig.hopAt < HOP_LENGTH || now - rig.playAt < PLAY_LENGTH) return 0;
	const every = blinkEvery(rig);
	const at = clockOf(rig, now) % every;
	return at < 480 ? 480 - at : at < 620 ? 620 - at : every - at + 480;
}

/** How long a settled `show` or `idle` face can sleep before its routine changes what it aims at. */
export function restFor(rig: MascotRig, mode: MascotMode, now: number): number {
	if (mode === "quiet") return quietFor(rig, now);
	if (now - rig.hopAt < HOP_LENGTH || now - rig.playAt < PLAY_LENGTH) return 0;
	const routine = mode === "show" ? SHOW : IDLE;
	const at = (mode === "show" ? now - rig.since : clockOf(rig, now)) % routine.length;
	let move: Move = "blink";
	let start = 0;
	let end = routine.length;
	for (const [from, next] of routine.moves) {
		if (at < from) {
			end = from;
			break;
		}
		move = next;
		start = from;
	}
	const u = at - start;
	// The next of `marks` within each `every` ms of the move, else the start of the next round.
	const until = (every: number, marks: number[]) => {
		const x = u % every;
		return (marks.find((mark) => x < mark) ?? every) - x;
	};
	const within =
		move === "blink"
			? until(1750, [480, 620])
			: move === "look"
				? until(500, [])
				: move === "smile" || move === "squint"
					? until(2600, [400, 1460])
					: move === "hop"
						? until(1400, [110, 320, 380])
						: move === "turn"
							? until(Number.POSITIVE_INFINITY, [300, 1500, 2900])
							: until(PLAY_LENGTH, [220, 2620]);
	return Math.max(1, Math.min(within, end - at));
}

export function applyTarget(rig: MascotRig, T: Target) {
	const s = rig.s;
	for (const key of SPRUNG) s[key].t = T[key];
	for (const hand of ["l", "r"] as const) HAND_AXES.forEach((axis, i) => (s[`${hand}${axis}`].t = T[hand][i]));
	rig.buzz = T.buzz;
	const yaw = s.yaw;
	if (T.spin != null) {
		// A new turn starts from the front again, not by unwinding the last one.
		if (T.spin < yaw.t - 3) {
			yaw.x -= 2 * Math.PI;
			yaw.t -= 2 * Math.PI;
		}
		if (T.seg !== rig.lastSeg) {
			rig.lastSeg = T.seg;
			if (T.seg === 1 || T.seg === 2) s.sy.v -= 1.4;
		}
		yaw.t = T.spin;
		return;
	}
	rig.lastSeg = null;
	if (Math.abs(yaw.x) > Math.PI) yaw.x -= 2 * Math.PI * Math.round(yaw.x / (2 * Math.PI));
	yaw.t = T.yaw;
}

const SQUIRCLE = Array.from({ length: 64 }, (_, i): [number, number] => {
	const t = (i / 64) * 2 * Math.PI;
	const round = (v: number) => Math.sign(v) * Math.abs(v) ** 0.5;
	return [31 * round(Math.cos(t)), 55 + 25 * round(Math.sin(t))];
});
type Point = [x: number, y: number, z: number];
function hull(points: Point[]): Point[] {
	points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const cross = (o: Point, a: Point, b: Point) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
	const lower: Point[] = [];
	const upper: Point[] = [];
	for (const q of points) {
		while (lower.length > 1 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
		lower.push(q);
	}
	for (let i = points.length - 1; i >= 0; i--) {
		const q = points[i];
		while (upper.length > 1 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
		upper.push(q);
	}
	return lower.slice(0, -1).concat(upper.slice(0, -1));
}

const DEPTH = 16;
const DEG = 180 / Math.PI;
const f = (n: number) => String(Math.round(n * 100) / 100);
const pt = (v: Point) => `${f(v[0])} ${f(v[1])}`;

export function drawMascot(rig: MascotRig, now: number) {
	const s = rig.s;
	const co = Math.cos(s.yaw.x);
	const si = Math.sin(s.yaw.x);
	const pitch = s.pitch.x;
	const tilt = 0.2 - pitch * 0.06;
	const V = (x: number, y: number, z: number): Point => {
		const Z = -x * si + z * co;
		return [50 + x * co + z * si, y + (Z - DEPTH) * tilt, Z];
	};
	rig.body.setAttribute(
		"transform",
		`translate(0 ${f(s.by.x)}) translate(50 55) rotate(${f(s.lean.x)}) scale(${f(s.sx.x)} ${f(s.sy.x)}) translate(-50 -55)`,
	);
	// The body's outline only changes as it turns or tips, which most frames do not.
	const shape = `${s.yaw.x.toFixed(3)}:${pitch.toFixed(3)}`;
	if (shape !== rig.shape) {
		rig.shape = shape;
		const ring = (z: number) => SQUIRCLE.map(([x, y]) => V(x, y, z));
		const front = ring(DEPTH);
		const back = ring(-DEPTH);
		const [side, top, cap] = rig.sides;
		side.setAttribute("d", `M${hull([...front, ...back]).map(pt).join(" L")}Z`);
		let band = "";
		for (let i = 0; i < 64; i++) {
			const k = (i + 1) % 64;
			if (SQUIRCLE[i][1] + SQUIRCLE[k][1] < 2 * (55 - 25 * 0.6)) band += `M${pt(front[i])} L${pt(front[k])} L${pt(back[k])} L${pt(back[i])}Z`;
		}
		top.setAttribute("d", band);
		cap.setAttribute("d", `M${(co >= 0 ? front : back).map(pt).join(" L")}Z`);
	}
	const lift = Math.min(0, s.by.x);
	const footWidth = 13 * (0.6 + 0.4 * Math.abs(co));
	rig.feet.forEach((foot, i) => {
		const [X, Y] = V(i ? 12 : -12, 78, 4);
		foot.setAttribute("x", f(X - footWidth / 2));
		foot.setAttribute("y", f(Y + lift));
		foot.setAttribute("width", f(footWidth));
	});
	const open = clamp(s.open.x, 0.04, 1.2);
	const happy = s.happy.x;
	const squint = s.squint.x;
	rig.eyes.forEach(({ rect, lid }, k) => {
		const [X0, Y0] = V(k ? 10 : -10, 49, DEPTH);
		if (co < 0.15) {
			rect.style.display = lid.style.display = "none";
			return;
		}
		const X = X0 + s.gx.x * 3.2 * co;
		const Y = Y0 + s.gy.x * 3 + pitch * 3;
		if (happy > 0.5 || squint > 0.5) {
			rect.style.display = "none";
			lid.style.display = "";
			const amount = Math.max(happy, squint);
			const dir = k ? -1 : 1;
			lid.setAttribute(
				"d",
				happy >= squint
					? `M${f(X - 4.6 * co)} ${f(Y + 2.5)} Q${f(X)} ${f(Y - 6.5)} ${f(X + 4.6 * co)} ${f(Y + 2.5)}`
					: `M${f(X - 4 * co * dir)} ${f(Y - 4.5)} L${f(X + 3.5 * co * dir)} ${f(Y)} L${f(X - 4 * co * dir)} ${f(Y + 4.5)}`,
			);
			lid.setAttribute("transform", `translate(${f(X)} ${f(Y)}) scale(1 ${f(amount)}) translate(${f(-X)} ${f(-Y)})`);
			return;
		}
		lid.style.display = "none";
		rect.style.display = "";
		const width = 8 * Math.min(1, co * 1.1);
		const height = 14 * open;
		const bottom = Y + 7 - (1 - Math.min(1, open)) * 3;
		rect.setAttribute("x", f(X - width / 2));
		rect.setAttribute("y", f(bottom - height));
		rect.setAttribute("width", f(width));
		rect.setAttribute("height", f(height));
		rect.setAttribute("rx", f(Math.min(width, height) * 0.4));
	});
	const mouth = s.mouth.x;
	if (rig.def.mouth && mouth > 0.04 && co > 0.2) {
		const [X, Y] = V(0, 62, DEPTH);
		rig.mouth.style.display = "";
		rig.mouth.setAttribute("cx", f(X));
		rig.mouth.setAttribute("cy", f(Y + pitch * 3));
		rig.mouth.setAttribute("rx", f(3.4 * co));
		rig.mouth.setAttribute("ry", f(0.6 + 3.4 * mouth));
	} else rig.mouth.style.display = "none";
	let moved = false;
	const cups: number[] = [];
	for (const item of rig.items) {
		if (item.band) continue;
		let x: number;
		let y: number;
		let z: number;
		let angle = 0;
		let scale = 1;
		let ox = 0;
		let oy = 0;
		if (item.hand) {
			const h = item.hand;
			x = s[`${h}x`].x;
			y = s[`${h}y`].x;
			z = s[`${h}z`].x;
			let turned = s[`${h}a`].x;
			if (h === "r" && rig.buzz) turned += Math.sin(now * 0.13) * 0.12 * rig.buzz;
			// As #12031's figure does: the held piece's sideways reach narrows by cos(yaw) and flips behind.
			const across = Math.sin(turned) * co;
			const along = Math.cos(turned);
			angle = Math.atan2(across, along);
			item.hold?.setAttribute("transform", `scale(1 ${f(Math.max(0.05, Math.hypot(across, along)))})`);
		} else {
			const piece = item.piece!;
			[x, y, z] = piece.at;
			ox = x;
			oy = y;
			if (piece.tool) angle = s.tool.x;
			if (piece.flat) scale = (co < 0 ? -1 : 1) * Math.max(0.12, Math.abs(co));
			y += pitch * 1.5;
		}
		const [X, Y, Z] = V(x - 50, y, z > 0 ? z * 0.68 : z);
		if (item.piece?.side) cups.push(X);
		item.el.setAttribute("transform", `translate(${f(X)} ${f(Y)}) scale(${f(scale)} 1) rotate(${f(angle * DEG)}) translate(${f(-ox)} ${f(-oy)})`);
		const back = Z < -1;
		if (item.back !== back) {
			item.back = back;
			moved = true;
		}
	}
	if (moved) for (const item of rig.items) (item.back ? rig.backLayer : rig.frontLayer).append(item.el);
	if (rig.band) {
		const [left, right] = cups.sort((a, b) => a - b);
		rig.band.setAttribute("d", `M${f(left)} 36 C${f(left)} 6 ${f(right)} 6 ${f(right)} 36`);
	}
	rig.ring?.setAttribute("opacity", f(rig.buzz));
}

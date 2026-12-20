import { botGrid, pixelRuns, botPixelRuns } from "./bot-characters";
import type { BotCharacter } from "./bot-palette";

type Pixel = [x: number, y: number, fill: string];
type Part = [...Pixel, depth: number];
export type Pose = {
	turn?: number;
	pitch?: number;
	eyes?: "blink" | "half" | "smile" | "squint";
	dx?: number;
	dy?: number;
	play?: number;
};
export const rest: Pose = {};
const set = (grid: string[][], x: number, y: number, k: string) => {
	if (grid[y] && x >= 0 && x < 20) grid[y][x] = k;
};
const run = (grid: string[][], start: number, end: number, y: number, k: string) => {
	for (let x = start; x <= end; x++) set(grid, x, y, k);
};
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const ease = (x: number) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(x));
const pulse = (t: number, n = 1) => ease(1 - Math.abs(2 * ((t * n) % 1) - 1));
export const turnFrames = [0, 1, 2, 3, 3, 4, 5, 6, 6, 7, 8, 9, 9, 10, 11, 0];
const poses: [width: number, front: number, depth: number][] = [
	[12, 12, 0],
	[12, 8, 4],
	[10, 4, 7],
	[8, 0, 8],
	[10, -4, 7],
	[12, -8, 4],
	[12, -12, 0],
	[12, -8, -4],
	[10, -4, -7],
	[8, 0, -8],
	[10, 4, -7],
	[12, 8, -4],
	[12, 10, 2],
	[12, 10, -2],
];
// Each working mascot draws a new frame about 26 times a second, and the set of
// frames is small, so every pose is built once.
const posed = new Map<string, ReturnType<typeof buildRuns>>();
export function mascotRuns(character: BotCharacter, instrument: boolean, frame: Pose) {
	const key = `${character}:${instrument}:${frame.turn ?? 0}:${frame.pitch ?? 0}:${frame.eyes ?? ""}:${frame.dx ?? 0}:${frame.dy ?? 0}:${frame.play ?? 0}`;
	let runs = posed.get(key);
	if (!runs) {
		if (posed.size >= 4000) posed.clear();
		runs = buildRuns(character, instrument, frame);
		posed.set(key, runs);
	}
	return runs;
}
function buildRuns(character: BotCharacter, instrument: boolean, frame: Pose) {
	const { turn: pose = 0, pitch = 0, eyes, dx = 0, dy: gazeY = 0, play: t = 0 } = frame;
	if (!pose && !pitch && !eyes && !dx && !gazeY && !t) return botPixelRuns(character, instrument);
	const c = instrument ? character : "plain";
	const lowered = gazeY > 0 && (c === "trumpeter" || c === "singer");
	const dy = lowered ? 0 : gazeY;
	const expression = lowered && eyes !== "blink" ? "half" : eyes;
	const grid = botGrid(character, instrument);
	const tool: Pixel[] = [],
		arm: Pixel[] = [],
		parts: Part[] = [];
	const add = (x: number, y: number, color: string, z = 5) => parts.push([x, y, color, z]);
	const line = (x: number, y: number, X: number, Y: number, color: string, z: number) => {
		const n = Math.max(1, Math.ceil(Math.hypot(X - x, Y - y) * 1.5));
		for (let i = 0; i <= n; i++) add(Math.round(x + ((X - x) * i) / n), Math.round(y + ((Y - y) * i) / n), color, z);
	};
	const pivot = (x: number, y: number, a: number, X: number, Y: number, color: string, z: number) => {
		const u = X - x,
			v = Y - y;
		add(Math.round(x + u * Math.cos(a) - v * Math.sin(a)), Math.round(y + v * Math.cos(a) + u * Math.sin(a)), color, z);
	};
	grid.forEach((r, y) =>
		r.forEach((k, x) => {
			if (k === "." || (y >= 14 && k === "B") || (x >= 4 && x < 16 && "BHDE".includes(k) && !(y === 10 && k === "E"))) return;
			if (k === "D") arm.push([x, y, k]);
			else tool.push([x, y, k]);
		}),
	);
	const p = pulse(t),
		beat = pulse(t, 3),
		side = (x: number) => (x < 10 ? -1 : 1);
	const reach = ease(Math.min(t, 1 - t) * 7);
	const handle = (s: number, x: number, y: number) => {
		const home = s < 0 ? 2 : 17;
		const hand = home + (x - home) * reach,
			h = 10 + (y - 10) * reach;
		line(s < 0 ? 3 : 16, 10, hand, h, "D", 4.65);
		if (reach < 0.5 && c !== "trumpeter") add(home, 11, "D", 4.65);
	};
	const normal = (x: number, y: number, k: string) =>
		add(
			x,
			y,
			k,
			c === "listener"
				? 0
				: (c === "conductor" && k === "K") || k === "E"
					? 4.1
					: c === "tuner" || c === "conductor" || (k === "S" && c === "drummer") || c === "crash"
						? 1
						: 5,
		);
	if (!t) {
		for (const [x, y, k] of arm) add(x, y, k, 0);
		for (const a of tool) normal(...a);
	} else {
		for (const [x, y, k] of arm) {
			if (["conductor", "tuner", "trumpeter", "arranger", "singer", "guitarist"].includes(c) && x < 10) add(x, y, k, 0);
		}
		if (c === "conductor" || c === "tuner") {
			const a = c === "conductor" ? -1.04 * beat : -0.84 * p + 0.1 * Math.sin(42 * t) * p;
			for (const [x, y, k] of [...arm, ...tool])
				if (x >= 16) pivot(16, 10, a, x, y, k, 5);
				else if (k === "K") normal(x, y, k);
		} else if (c === "drummer") {
			for (const a of tool) if (a[2] !== "S") normal(...a);
			for (const s of [-1, 1]) {
				const b = pulse(t, 6) * (Math.floor(t * 6) % 2 === (s === 1 ? 1 : 0) ? 1 : 0);
				const x = s < 0 ? 2 : 17,
					hand = x - s * 2 * b;
				handle(s, hand, 10 - b);
				add(hand, 11 - b, "D", 5);
				line(hand, 10 - b, hand + s * 2 * Math.cos(Math.PI * b), 8 - 2 * Math.sin(Math.PI * b) + 3 * b, "S", 6);
			}
		} else if (c === "listener") {
			for (const a of tool) normal(...a);
			for (const s of [-1, 1]) {
				const x = s < 0 ? 2 : 17;
				handle(s, x, 10 - 2 * p);
				add(x, 11 - 2 * p, "D", 5);
			}
		} else if (c === "crash") {
			const b = ease((p - 0.33) / 0.67),
				lift = Math.min(p * 3, 1);
			for (const s of [-1, 1]) handle(s, (s < 0 ? 2 : 17) - s * 6 * b, 10 - lift * 2 + 4 * b);
			for (const [x, y, k] of tool)
				if (k === "E") normal(x, y, k);
				else add(x - side(x) * 6 * b, y - lift * 2 + 4 * b, k, 6);
		} else if (c === "arranger") {
			for (const [x, y, k] of tool) if (k !== "K") normal(x, y, k);
			const x = 12 - 5 * p,
				y = 12 - Math.sin(8 * Math.PI * t) * 0.6 * p;
			handle(1, x + 2, y - 1);
			line(x - 1 + reach, y, x + 2 * reach, y - 2 * reach, "K", 6);
		} else if (c === "pianist") {
			for (const [x, y, k] of tool) add(x, y, k, 5);
			for (const s of [-1, 1]) {
				const x = Math.round((s < 0 ? 2 : 17) - s * p * (4 + 2 * Math.sin(t * 12)));
				const y = 10 + p * (1 + s * Math.sin(t * 32));
				handle(s, x, y);
				add(x, y + 1, "D", 6);
				if (y > 11) add(x, 12, "L", 5.8);
			}
		} else if (c === "guitarist") {
			for (const a of tool) normal(...a);
			handle(1, 17 - 4 * Math.min(1, p * 4), 11 + 2 * beat);
		} else if (c === "singer") {
			for (const [x, y, k] of tool)
				if (y === 14) normal(x, y, k);
				else pivot(10, 14, 0.43 * p * Math.sin(12 * t), x, y, k, 5);
			handle(1, 17 - 6 * p, 11);
		} else if (c === "trumpeter") {
			for (const [x, y, k] of tool) pivot(10, 9, -0.29 * p, x, y + (k === "g" ? beat : 0), k, 5);
			handle(1, 17 - 3 * p, 10 - 2 * p + beat);
		}
	}
	const [width, front, depth] = poses[pose];
	const sideWidth = width - Math.abs(front);
	const sideStart = depth > 0 ? 0 : Math.abs(front);
	const left = 10 - width / 2;
	const pixels = Array.from({ length: 18 }, () => Array<string>(20).fill("."));
	const project = (x: number, z: number) => Math.max(0, Math.min(19, Math.floor(10 + ((x - 9.5) * front) / 12 + (z * depth) / 8)));
	const layer = parts.map<Part>(([x, y, k, z]) => [
		project(x, z),
		Math.round(y + pitch * Math.min(1, z / 4)),
		k,
		(z * front) / 12 - ((x - 9.5) * depth) / 8,
	]);
	layer.sort((a, b) => a[3] - b[3]);
	for (const [x, y, k, z] of layer) if (z < 0) set(pixels, x, y, k);
	for (let y = 4; y < 14; y++) {
		const top = y <= 4 + Math.max(0, pitch),
			bottom = y >= 13 + Math.min(0, pitch);
		run(pixels, left, left + width - 1, y, top ? "H" : bottom ? "D" : "B");
		if (sideWidth) run(pixels, left + sideStart, left + sideStart + sideWidth - 1, y, top ? "B" : bottom ? "D" : "C");
	}
	for (const x of [4, 7, 11, 14]) {
		const foot = Math.round(9 + ((x - 9) * front) / 12 + ((x === 4 || x === 14 ? 2 : -2) * depth) / 8);
		for (const y of [14, 15]) run(pixels, foot, foot + 1, y, front === 0 ? "C" : "B");
	}

	for (const x of [6, 12]) {
		const eye = (a: number, b: number, w: number, k = "E") => {
			if (front <= 0) return;
			const start = left + (depth > 0 ? sideWidth : 0);
			const size = Math.max(1, Math.round((w * front) / 12));
			const col = Math.min(start + front - size, start + Math.round(((a - 4) * front) / 12));
			run(pixels, col, col + size - 1, b + pitch, k);
		};
		if (expression === "blink") eye(x + dx, 8 + dy, 2, "D");
		else if (expression === "smile") {
			eye(x, 7, 2);
			eye(x - 1, 8, 1);
			eye(x + 2, 8, 1);
		} else if (expression === "squint") eye(x - 1, 8, 4);
		else {
			eye(x + dx, 8 + dy, 2);
			if (!(c === "crash" || c === "listener") && expression !== "half") eye(x + dx, 7 + dy, 2);
		}
	}
	for (const [x, y, k, z] of layer) if (z >= 0) set(pixels, x, y, k);
	return pixelRuns(pixels);
}

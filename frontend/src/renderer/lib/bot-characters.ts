import type { BotCharacter } from "./bot-palette";

/**
 * The band's pixel art on a 20 by 18 grid. Every character shares Ruto's body;
 * each one adds its instrument. Letters name a fill: H, B and D are the bot's
 * colour (light, base, dark), E the eyes, the rest fixed instrument colours.
 */
const BODY: readonly string[] = [
	"....................",
	"....................",
	"....................",
	"....................",
	"....HHHHHHHHHHHH....",
	"....BBBBBBBBBBBB....",
	"....BBBBBBBBBBBB....",
	"....BBEEBBBBEEBB....",
	"....BBEEBBBBEEBB....",
	"....BBBBBBBBBBBB....",
	"..DDBBBBBBBBBBBBDD..",
	"..D.BBBBBBBBBBBB.D..",
	"....BBBBBBBBBBBB....",
	"....DDDDDDDDDDDD....",
	"....BB.BB..BB.BB....",
	"....BB.BB..BB.BB....",
	"....................",
	"....................",
];

/** Fixed fills for the eyes and instruments; H, B and D come from the bot's colour. */
export const BOT_PIXEL_FILLS: Record<string, string> = {
	E: "#0e1b2a",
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

type Grid = string[][];
const set = (g: Grid, x: number, y: number, c: string) => {
	g[y][x] = c;
};
const run = (g: Grid, x0: number, x1: number, y: number, c: string) => {
	for (let x = x0; x <= x1; x++) set(g, x, y, c);
};

const INSTRUMENTS: Record<BotCharacter, (g: Grid) => void> = {
	conductor: (g) => {
		set(g, 17, 10, ".");
		set(g, 17, 11, ".");
		set(g, 16, 10, "D");
		set(g, 17, 9, "D");
		set(g, 18, 8, "D");
		set(g, 18, 7, "W");
		set(g, 19, 6, "W");
		set(g, 19, 5, "W");
		set(g, 19, 4, "W");
		run(g, 8, 11, 10, "K");
	},
	drummer: (g) => {
		run(g, 6, 13, 11, "P");
		run(g, 6, 13, 12, "A");
		run(g, 6, 13, 13, "R");
		set(g, 6, 12, "P");
		set(g, 13, 12, "P");
		set(g, 1, 9, "S");
		set(g, 0, 8, "S");
		set(g, 18, 9, "S");
		set(g, 19, 8, "S");
	},
	trumpeter: (g) => {
		run(g, 10, 16, 9, "G");
		for (const y of [7, 8, 9, 10, 11]) set(g, 18, y, "G");
		set(g, 17, 8, "G");
		set(g, 17, 9, "G");
		set(g, 17, 10, "G");
		set(g, 13, 10, "g");
		set(g, 15, 10, "g");
		set(g, 16, 10, ".");
		set(g, 17, 11, ".");
	},
	listener: (g) => {
		run(g, 4, 15, 3, "K");
		for (const y of [4, 5]) {
			set(g, 3, y, "K");
			set(g, 16, y, "K");
		}
		for (const y of [6, 7, 8]) {
			set(g, 2, y, "A");
			set(g, 3, y, "A");
			set(g, 16, y, "A");
			set(g, 17, y, "A");
		}
		run(g, 6, 7, 7, "B");
		run(g, 12, 13, 7, "B");
	},
	arranger: (g) => {
		for (let y = 10; y <= 13; y++) run(g, 6, 13, y, "P");
		run(g, 7, 12, 11, "L");
		run(g, 7, 10, 13, "L");
		set(g, 12, 10, "L");
		set(g, 12, 12, "K");
		set(g, 11, 12, "K");
	},
	singer: (g) => {
		run(g, 9, 10, 9, "M");
		run(g, 9, 10, 10, "M");
		set(g, 8, 10, "m");
		set(g, 11, 10, "m");
		for (let y = 11; y <= 13; y++) set(g, 10, y, "K");
		run(g, 8, 12, 14, "K");
	},
	pianist: (g) => {
		run(g, 2, 17, 11, "P");
		run(g, 2, 17, 12, "P");
		run(g, 2, 17, 13, "K");
		for (const x of [3, 5, 8, 10, 12, 15]) set(g, x, 11, "K");
	},
	guitarist: (g) => {
		run(g, 11, 14, 11, "V");
		run(g, 10, 15, 12, "V");
		run(g, 11, 14, 13, "V");
		set(g, 12, 12, "K");
		run(g, 2, 9, 12, "S");
		for (const y of [11, 12, 13]) set(g, 1, y, "K");
	},
	tuner: (g) => {
		set(g, 17, 10, ".");
		set(g, 17, 11, ".");
		set(g, 16, 10, "D");
		set(g, 17, 9, "D");
		for (const y of [4, 5]) {
			set(g, 17, y, "W");
			set(g, 19, y, "W");
		}
		run(g, 17, 19, 6, "W");
		set(g, 18, 7, "W");
		set(g, 18, 8, "W");
	},
	crash: (g) => {
		run(g, 0, 3, 8, "G");
		run(g, 0, 3, 9, "g");
		run(g, 16, 19, 8, "G");
		run(g, 16, 19, 9, "g");
		for (const x of [1, 2, 17, 18]) set(g, x, 7, "G");
		run(g, 6, 7, 7, "B");
		run(g, 12, 13, 7, "B");
		run(g, 6, 7, 8, "E");
		run(g, 12, 13, 8, "E");
		run(g, 8, 11, 10, "E");
	},
};

/** One horizontal run of same-coloured pixels, so a character is a few dozen rects, not hundreds. */
export interface PixelRun {
	x: number;
	y: number;
	width: number;
	fill: string;
}

const cache = new Map<string, readonly PixelRun[]>();

/** The character's pixels as runs; with `instrument` off, Ruto's plain body. */
export function botPixelRuns(character: BotCharacter, instrument = true): readonly PixelRun[] {
	const key = `${character}:${instrument}`;
	const cached = cache.get(key);
	if (cached) return cached;
	const runs = pixelRuns(botGrid(character, instrument));
	cache.set(key, runs);
	return runs;
}

export function botGrid(character: BotCharacter, instrument: boolean): Grid {
	const grid = BODY.map((row) => row.split(""));
	if (instrument) INSTRUMENTS[character](grid);
	return grid;
}

export function pixelRuns(grid: Grid): PixelRun[] {
	const runs: PixelRun[] = [];
	grid.forEach((row, y) => {
		let x = 0;
		while (x < row.length) {
			const fill = row[x];
			let end = x;
			while (end + 1 < row.length && row[end + 1] === fill) end++;
			if (fill !== ".") runs.push({ x, y, width: end - x + 1, fill });
			x = end + 1;
		}
	});
	return runs;
}

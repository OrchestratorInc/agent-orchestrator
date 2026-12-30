import { mixColor, oklchToHex } from "../theme/color";

/**
 * A bot's look: a colour from the account palette and a character from the
 * band. Shared by the desktop and the phone so an orchestrator looks the same
 * on both. The daemon keeps the look as one opaque token ("blue.tuner", or
 * "violet-pink.tuner" for a two-tone look, "jelly-blue.tuner" for a jelly one).
 */

/** The colours a bot can be given, in order. */
export const BOT_COLORS = ["red", "amber", "lime", "green", "teal", "blue", "violet", "pink"] as const;
/** No longer offered; a bot that already wears one keeps it. */
export const RETIRED_BOT_COLORS = ["orange"] as const;
export type BotColor = (typeof BOT_COLORS)[number] | (typeof RETIRED_BOT_COLORS)[number];

/** The two-tone looks on offer: the colour the body starts in, then the one it blends into. */
export const BOT_DUOS = ["red-amber", "amber-green", "lime-teal", "green-blue", "teal-violet", "blue-pink", "violet-red", "pink-amber"] as const satisfies readonly `${BotColor}-${BotColor}`[];
export type BotDuo = (typeof BOT_DUOS)[number];
/** The jelly looks on offer: each colour on offer as a glossy sweet. */
export const BOT_JELLIES = BOT_COLORS.map((color) => `jelly-${color}` as const);
export type BotJelly = (typeof BOT_JELLIES)[number];
/** What a look's colour can be: one palette colour, a two-tone pair or a jelly. */
export type BotPaint = BotColor | BotDuo | BotJelly;

/**
 * The band: one body, each character holding a different instrument that says
 * what it is good at. Conductor (Ruto with the baton) comes first and is the default.
 */
export const BOT_CHARACTERS = [
	"conductor",
	"drummer",
	"trumpeter",
	"listener",
	"arranger",
	"singer",
	"pianist",
	"guitarist",
	"tuner",
	"crash",
] as const;
export type BotCharacter = (typeof BOT_CHARACTERS)[number];
export const DEFAULT_BOT_CHARACTER: BotCharacter = "conductor";

/**
 * A bot's look as stored: the colour token, then the character after a dot
 * ("blue.tuner"). The daemon keeps the colour field as an opaque token, so the
 * character rides in it without a backend field. Plain "blue" is the Conductor.
 */
export interface BotLook {
	color: string;
	character: BotCharacter;
}

export function isBotColor(value: string): value is BotColor {
	return ([...BOT_COLORS, ...RETIRED_BOT_COLORS] as readonly string[]).includes(value);
}

export function isBotCharacter(value: string): value is BotCharacter {
	return (BOT_CHARACTERS as readonly string[]).includes(value);
}

/** Splits a stored token into its colour and character. An unknown character is the Conductor. */
export function parseBotLook(token: string): BotLook {
	const dot = token.indexOf(".");
	if (dot < 0) return { color: token, character: DEFAULT_BOT_CHARACTER };
	const character = token.slice(dot + 1);
	return { color: token.slice(0, dot), character: isBotCharacter(character) ? character : DEFAULT_BOT_CHARACTER };
}

/** A look's body and accent colours, the same colour twice when it has one, and whether it is a jelly. Undefined for an unknown colour. */
export function botTones(token: string): { body: BotColor; accent: BotColor; jelly: boolean } | undefined {
	const [first = "", second = first, ...rest] = parseBotLook(token).color.split("-");
	if (rest.length) return undefined;
	if (first === "jelly") return isBotColor(second) ? { body: second, accent: second, jelly: true } : undefined;
	return isBotColor(first) && isBotColor(second) ? { body: first, accent: second, jelly: false } : undefined;
}

/** The token to store for a colour and character; the Conductor stores the colour alone. */
export function botLookToken(color: string, character: BotCharacter): string {
	return character === DEFAULT_BOT_CHARACTER ? color : `${color}.${character}`;
}

/** The first palette colour no bot uses, in palette order; once all are used, they repeat in order. */
export function nextBotColor(used: readonly string[]): BotColor {
	const colors = used.map((token) => botTones(token)?.body);
	const free = BOT_COLORS.find((color) => !colors.includes(color));
	return free ?? BOT_COLORS[used.length % BOT_COLORS.length];
}

/** Each palette colour as oklch [lightness, chroma, hue] per theme: the desktop's --account-color-* in tokens.css. */
const PALETTE: Record<"dark" | "light", Record<BotColor, readonly [number, number, number]>> = {
	dark: {
		red: [0.69, 0.18, 25],
		orange: [0.7, 0.17, 50],
		amber: [0.69, 0.14, 76],
		lime: [0.67, 0.165, 124],
		green: [0.66, 0.18, 148],
		teal: [0.67, 0.11, 188],
		blue: [0.68, 0.16, 252],
		violet: [0.69, 0.17, 295],
		pink: [0.7, 0.19, 352],
	},
	light: {
		red: [0.65, 0.18, 25],
		orange: [0.66, 0.17, 50],
		amber: [0.65, 0.135, 76],
		lime: [0.64, 0.155, 124],
		green: [0.62, 0.175, 148],
		teal: [0.63, 0.105, 188],
		blue: [0.64, 0.16, 252],
		violet: [0.65, 0.17, 295],
		pink: [0.66, 0.19, 352],
	},
};

export type BotScheme = keyof typeof PALETTE;

/** A palette colour as hex, for surfaces that cannot read the desktop's CSS variables. */
export function botColorHex(color: BotColor, scheme: BotScheme): string {
	const [l, c, h] = PALETTE[scheme][color];
	return oklchToHex(l, c, h);
}

/** The body's base, side, foot and top shades for a look, as the desktop mixes them; a two-tone or jelly look shows its body colour. Undefined for an unknown colour. */
export function botShades(token: string, scheme: BotScheme): { base: string; side: string; foot: string; top: string } | undefined {
	const tones = botTones(token);
	if (!tones) return undefined;
	const base = botColorHex(tones.body, scheme);
	return { base, side: mixColor(base, "#000000", 0.22), foot: mixColor(base, "#000000", 0.38), top: mixColor(base, "#ffffff", 0.16) };
}

/**
 * The person's bubble in a bot's chat: its colour darkened 18%, under white
 * text. Each colour's lightness is capped so that text holds at least
 * 4.5:1. Undefined for an unknown colour, which keeps the default bubble.
 */
export function botBubbleHex(token: string, scheme: BotScheme): string | undefined {
	const tones = botTones(token);
	return tones ? mixColor(botColorHex(tones.body, scheme), "#000000", 0.18) : undefined;
}

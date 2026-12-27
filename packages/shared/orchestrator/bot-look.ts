import { mixColor, oklchToHex } from "../theme/color";

/**
 * A bot's look: a colour from the account palette and a character from the
 * band. Shared by the desktop and the phone so an orchestrator looks the same
 * on both. The daemon keeps the look as one opaque token ("blue.tuner").
 */

/** The account palette, in order. The backend validates the same ids. */
export const BOT_COLORS = ["red", "orange", "amber", "green", "teal", "blue", "violet", "pink"] as const;
export type BotColor = (typeof BOT_COLORS)[number];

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
	return (BOT_COLORS as readonly string[]).includes(value);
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

/** The token to store for a colour and character; the Conductor stores the colour alone. */
export function botLookToken(color: string, character: BotCharacter): string {
	return character === DEFAULT_BOT_CHARACTER ? color : `${color}.${character}`;
}

/** The first palette colour no bot uses, in palette order; once all are used, they repeat in order. */
export function nextBotColor(used: readonly string[]): BotColor {
	const colors = used.map((token) => parseBotLook(token).color);
	const free = BOT_COLORS.find((color) => !colors.includes(color));
	return free ?? BOT_COLORS[used.length % BOT_COLORS.length];
}

/** Each palette colour's hue; lightness and chroma are the theme's agent tone (the desktop's tokens.css). */
const BOT_HUES: Record<BotColor, number> = { red: 25, orange: 55, amber: 85, green: 145, teal: 185, blue: 250, violet: 295, pink: 350 };
const TONE = { dark: { l: 0.65, c: 0.15 }, light: { l: 0.6, c: 0.15 } } as const;

export type BotScheme = keyof typeof TONE;

/** A palette colour as hex, for surfaces that cannot read the desktop's CSS variables. */
export function botColorHex(color: BotColor, scheme: BotScheme): string {
	const tone = TONE[scheme];
	return oklchToHex(tone.l, tone.c, BOT_HUES[color]);
}

/** The body's base, side, foot and top shades for a look, as the desktop mixes them. Undefined for an unknown colour. */
export function botShades(token: string, scheme: BotScheme): { base: string; side: string; foot: string; top: string } | undefined {
	const { color } = parseBotLook(token);
	if (!isBotColor(color)) return undefined;
	const base = botColorHex(color, scheme);
	return { base, side: mixColor(base, "#000000", 0.22), foot: mixColor(base, "#000000", 0.38), top: mixColor(base, "#ffffff", 0.16) };
}

/**
 * The person's bubble in a bot's chat: its colour darkened 18%, under white
 * text. The palette shares one lightness, so every colour gets the same
 * contrast (about 5:1). Undefined for an unknown colour, which keeps the
 * default bubble.
 */
export function botBubbleHex(token: string, scheme: BotScheme): string | undefined {
	const { color } = parseBotLook(token);
	return isBotColor(color) ? mixColor(botColorHex(color, scheme), "#000000", 0.18) : undefined;
}

import type { MessageKey } from "../i18n";
import { ACCOUNT_COLORS } from "./account-identity";

/**
 * A bot's colour is a palette token the app owns; the daemon checks only its
 * shape. Bots use the account palette so the two read as one system.
 */
export const BOT_COLORS = ACCOUNT_COLORS;
export type BotColor = (typeof BOT_COLORS)[number];

/**
 * The team: each character a body of its own shape holding the tool of a coding
 * job (Orchestrator, Builder, Shipper, Deep Focus, Planner, Reviewer, Coder,
 * Debugger, Fixer, Closer). The ids are stored in bots' look tokens, so they
 * keep the names of the band the characters began as. The Orchestrator
 * ("conductor", with the baton) comes first and is the default.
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

/** The CSS colour for a bot's look token. A colour this app does not know falls back to the foreground. */
export function botColorVar(token: string): string {
	const { color } = parseBotLook(token);
	return isBotColor(color) ? `var(--account-color-${color})` : "var(--foreground)";
}

/**
 * How much lighter a mascot's body is than its palette colour, in OKLCH
 * lightness. At the palette's own lightness yellows and greens turn muddy once
 * shaded, so each hue gets the lift that keeps it clean.
 */
const BODY_LIFT: Record<BotColor, number> = { red: 0.05, orange: 0.09, amber: 0.18, green: 0.1, teal: 0.11, blue: 0.05, violet: 0.05, pink: 0.07 };

/** The CSS colour of a bot's mascot body: its palette colour, lifted. A colour this app does not know falls back to the foreground. */
export function botBodyColor(token: string): string {
	const { color } = parseBotLook(token);
	return isBotColor(color) ? `oklch(from var(--account-color-${color}) calc(l + ${BODY_LIFT[color]}) c h)` : "var(--foreground)";
}

/** The person's bubble colour in a bot's chat; undefined for a colour the app doesn't know, which keeps the default bubble. */
export function botBubbleColorVar(token: string): string | undefined {
	const { color } = parseBotLook(token);
	return isBotColor(color) ? `var(--account-color-${color})` : undefined;
}

/** The first palette colour no bot uses, in palette order; once all are used, they repeat in order. */
export function nextBotColor(used: readonly string[]): BotColor {
	const colors = used.map((token) => parseBotLook(token).color);
	const free = BOT_COLORS.find((color) => !colors.includes(color));
	return free ?? BOT_COLORS[used.length % BOT_COLORS.length];
}

/** i18n keys for each colour's name (shared with the account colour picker). */
export const BOT_COLOR_LABEL_KEYS: Record<BotColor, MessageKey> = {
	red: "settings.agentAccounts.color.red",
	orange: "settings.agentAccounts.color.orange",
	amber: "settings.agentAccounts.color.amber",
	green: "settings.agentAccounts.color.green",
	teal: "settings.agentAccounts.color.teal",
	blue: "settings.agentAccounts.color.blue",
	violet: "settings.agentAccounts.color.violet",
	pink: "settings.agentAccounts.color.pink",
};

/** i18n keys for each character's name. The character is only a look: what the bot does is its role. */
export const BOT_CHARACTER_LABEL_KEYS: Record<BotCharacter, { name: MessageKey }> = {
	conductor: { name: "bots.character.conductor.name" },
	drummer: { name: "bots.character.drummer.name" },
	trumpeter: { name: "bots.character.trumpeter.name" },
	listener: { name: "bots.character.listener.name" },
	arranger: { name: "bots.character.arranger.name" },
	singer: { name: "bots.character.singer.name" },
	pianist: { name: "bots.character.pianist.name" },
	guitarist: { name: "bots.character.guitarist.name" },
	tuner: { name: "bots.character.tuner.name" },
	crash: { name: "bots.character.crash.name" },
};

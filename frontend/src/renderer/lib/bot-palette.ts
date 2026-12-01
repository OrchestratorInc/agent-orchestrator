import type { MessageKey } from "../i18n";
import { ACCOUNT_COLORS } from "./account-identity";

/**
 * A bot's colour is a palette token the app owns; the daemon checks only its
 * shape. Bots use the account palette so the two read as one system.
 */
export const BOT_COLORS = ACCOUNT_COLORS;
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

/** The CSS colour for a bot's look token. A colour this app does not know falls back to the foreground. */
export function botColorVar(token: string): string {
	const { color } = parseBotLook(token);
	return isBotColor(color) ? `var(--account-color-${color})` : "var(--foreground)";
}

/** The first palette colour no bot uses, in palette order; once all are used, they repeat in order. */
export function nextBotColor(used: readonly string[]): BotColor {
	const colors = used.map((token) => parseBotLook(token).color);
	const free = BOT_COLORS.find((color) => !colors.includes(color));
	return free ?? BOT_COLORS[used.length % BOT_COLORS.length];
}

/** The first character no bot uses, in band order; once all are used, they repeat in order. */
export function nextBotCharacter(used: readonly string[]): BotCharacter {
	const characters = used.map((token) => parseBotLook(token).character);
	const free = BOT_CHARACTERS.find((character) => !characters.includes(character));
	return free ?? BOT_CHARACTERS[used.length % BOT_CHARACTERS.length];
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

/** i18n keys for each character's name and what it is good at. */
export const BOT_CHARACTER_LABEL_KEYS: Record<BotCharacter, { name: MessageKey; role: MessageKey }> = {
	conductor: { name: "bots.character.conductor.name", role: "bots.character.conductor.role" },
	drummer: { name: "bots.character.drummer.name", role: "bots.character.drummer.role" },
	trumpeter: { name: "bots.character.trumpeter.name", role: "bots.character.trumpeter.role" },
	listener: { name: "bots.character.listener.name", role: "bots.character.listener.role" },
	arranger: { name: "bots.character.arranger.name", role: "bots.character.arranger.role" },
	singer: { name: "bots.character.singer.name", role: "bots.character.singer.role" },
	pianist: { name: "bots.character.pianist.name", role: "bots.character.pianist.role" },
	guitarist: { name: "bots.character.guitarist.name", role: "bots.character.guitarist.role" },
	tuner: { name: "bots.character.tuner.name", role: "bots.character.tuner.role" },
	crash: { name: "bots.character.crash.name", role: "bots.character.crash.role" },
};

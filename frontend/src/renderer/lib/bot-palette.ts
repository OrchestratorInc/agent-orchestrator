import type { MessageKey } from "../i18n";
import { ACCOUNT_COLORS } from "./account-identity";

/**
 * A bot's colour is a palette token the app owns; the daemon checks only its
 * shape. Bots use the account palette so the two read as one system.
 */
export const BOT_COLORS = ACCOUNT_COLORS;
export type BotColor = (typeof BOT_COLORS)[number];

export function isBotColor(value: string): value is BotColor {
	return (BOT_COLORS as readonly string[]).includes(value);
}

/** The CSS colour for a bot. A token this app does not know falls back to the foreground. */
export function botColorVar(color: string): string {
	return isBotColor(color) ? `var(--account-color-${color})` : "var(--foreground)";
}

/** The first palette colour no bot uses, in palette order; once all are used, they repeat in order. */
export function nextBotColor(used: readonly string[]): BotColor {
	const free = BOT_COLORS.find((color) => !used.includes(color));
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

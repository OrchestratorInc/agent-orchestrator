import type { Bot } from "../hooks/useBots";
import { nextBotColor } from "./bot-palette";

/** "Bot N" for the first N, from the bot count up, that no bot is named. */
export function nextBotName(bots: readonly Pick<Bot, "name">[], prefix = "Bot"): string {
	const taken = new Set(bots.map((bot) => bot.name.trim().toLowerCase()));
	for (let n = bots.length + 1; ; n++) {
		const name = `${prefix} ${n}`;
		if (!taken.has(name.toLowerCase())) return name;
	}
}

/**
 * Quick create's defaults: the next name and the next unused colour. Repos
 * are asked on the bot's page, with the last-used repo offered first.
 */
export function quickBotDefaults(bots: readonly Pick<Bot, "name" | "color">[]) {
	return {
		name: nextBotName(bots),
		color: nextBotColor(bots.map((bot) => bot.color)),
		repos: [],
	};
}

/**
 * A bot row's compact timestamp: the time for today, the weekday within the
 * past week, the day and month before that.
 */
export function formatBotRowTime(iso: string, now: Date, locale: string): string {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "";
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	if (at.getTime() >= startOfToday) {
		return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(at);
	}
	if (at.getTime() >= startOfToday - 6 * 86_400_000) {
		return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(at);
	}
	return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(at);
}

type BotSessionFields = { botId?: string; botHome?: boolean; botWorker?: boolean };

/**
 * Whether a session belongs to a bot: its home chat (kind `bot`), a session it
 * started (`botId`), or a worker whose parent is a bot's home (`botWorker`).
 * Read from the session alone, never from the bots list or text, so it holds
 * before that list loads and after the bot is deleted (which clears `botId`
 * but not a worker's parent). Bot sessions live under the Bots section only:
 * Sessions, the board, the archives and Cmd+K never list them, with Bots
 * Experience on or off (off hides every bot surface; the data stays).
 */
export function isBotSession(session: BotSessionFields): boolean {
	return Boolean(session.botId) || session.botHome === true || session.botWorker === true;
}

/** The sessions a list outside the Bots section shows: never a bot's. */
export function withoutBotSessions<T extends BotSessionFields>(sessions: readonly T[]): T[] {
	return sessions.filter((session) => !isBotSession(session));
}

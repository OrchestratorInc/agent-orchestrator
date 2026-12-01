import type { Bot } from "../hooks/useBots";
import { botLookToken, nextBotCharacter, nextBotColor } from "./bot-palette";

/** "Bot N" for the first N, from the bot count up, that no bot is named. */
export function nextBotName(bots: readonly Pick<Bot, "name">[], prefix = "Bot"): string {
	const taken = new Set(bots.map((bot) => bot.name.trim().toLowerCase()));
	for (let n = bots.length + 1; ; n++) {
		const name = `${prefix} ${n}`;
		if (!taken.has(name.toLowerCase())) return name;
	}
}

/** The repo most recently added to any bot: what quick create gives a new bot. */
export function lastUsedBotRepoPath(bots: readonly Pick<Bot, "repos">[]): string | undefined {
	let latest: { path: string; at: number } | undefined;
	for (const bot of bots) {
		for (const repo of bot.repos) {
			const at = Date.parse(repo.addedAt);
			if (!latest || (Number.isFinite(at) && at > latest.at)) latest = { path: repo.path, at: Number.isFinite(at) ? at : 0 };
		}
	}
	return latest?.path;
}

/** Quick create's defaults: the next name, the next unused colour and character, and the last-used repo. */
export function quickBotDefaults(bots: readonly Pick<Bot, "name" | "color" | "repos">[]) {
	const repoPath = lastUsedBotRepoPath(bots);
	return {
		name: nextBotName(bots),
		color: botLookToken(nextBotColor(bots.map((bot) => bot.color)), nextBotCharacter(bots.map((bot) => bot.color))),
		repos: repoPath ? [{ path: repoPath }] : [],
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

/**
 * Whether a session belongs to a bot: its home chat or a session it started.
 * Read from session fields, never text. These sessions live under the Bots
 * section, so the sidebar's standalone Sessions list never lists them, with
 * Bots Experience on or off (off hides every bot surface; the data stays).
 */
export function isBotSession(session: { botId?: string; botHome?: boolean }): boolean {
	return Boolean(session.botId) || session.botHome === true;
}

/** The sessions a list outside the Bots section shows: a bot's sessions appear only under their bot. */
export function withoutBotSessions<T extends { botId?: string; botHome?: boolean }>(sessions: readonly T[]): T[] {
	return sessions.filter((session) => !isBotSession(session));
}

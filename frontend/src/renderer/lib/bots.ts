import type { Bot } from "../hooks/useBots";

/** "Bot N" for the first N, from the bot count up, that no bot is named. */
export function nextBotName(bots: readonly Pick<Bot, "name">[], prefix = "Bot"): string {
	const taken = new Set(bots.map((bot) => bot.name.trim().toLowerCase()));
	for (let n = bots.length + 1; ; n++) {
		const name = `${prefix} ${n}`;
		if (!taken.has(name.toLowerCase())) return name;
	}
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

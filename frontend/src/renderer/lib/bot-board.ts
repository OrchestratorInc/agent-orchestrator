/**
 * Board helpers for bots: which bots get a chip, and which cards a chip keeps.
 * Pure, so the board and its tests share them. Lanes and status are never
 * touched here: a card stays in the lane the daemon derived for it.
 */

/** What a chip or a card's bot face needs from a bot. */
export type BotFace = { id: string; name: string; color: string };

export type BotChip = BotFace & {
	/** Cards on the board this bot started. */
	count: number;
};

type BotOwned = { botId?: string };

/**
 * One chip per bot with at least one card on the board, in the order the bots
 * are listed. A selected bot keeps its chip at zero cards, so the filter can
 * always be cleared from where it was set.
 */
export function botChips(sessions: readonly BotOwned[], bots: readonly BotFace[], selectedBotId?: string | null): BotChip[] {
	const counts = new Map<string, number>();
	for (const session of sessions) {
		if (session.botId) counts.set(session.botId, (counts.get(session.botId) ?? 0) + 1);
	}
	return bots
		.filter((bot) => counts.has(bot.id) || bot.id === selectedBotId)
		.map((bot) => ({ ...bot, count: counts.get(bot.id) ?? 0 }));
}

/** The cards of one bot, or every card when no bot is selected. */
export function filterSessionsByBot<T extends BotOwned>(sessions: readonly T[], botId: string | null | undefined): T[] {
	if (!botId) return [...sessions];
	return sessions.filter((session) => session.botId === botId);
}

/** A selection whose bot no longer exists (deleted) falls back to every card. */
export function resolveBotFilter(selectedBotId: string | null | undefined, bots: readonly Pick<BotFace, "id">[]): string | null {
	if (!selectedBotId) return null;
	return bots.some((bot) => bot.id === selectedBotId) ? selectedBotId : null;
}

/** The bot a card belongs to, for its face. Undefined for a non-bot session or a deleted bot. */
export function botForSession(session: BotOwned, bots: readonly BotFace[]): BotFace | undefined {
	if (!session.botId) return undefined;
	return bots.find((bot) => bot.id === session.botId);
}

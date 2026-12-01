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

/** Quick create's defaults: the next name, the next unused colour and the last-used repo. */
export function quickBotDefaults(bots: readonly Pick<Bot, "name" | "color" | "repos">[]) {
	const repoPath = lastUsedBotRepoPath(bots);
	return {
		name: nextBotName(bots),
		color: nextBotColor(bots.map((bot) => bot.color)),
		repos: repoPath ? [{ path: repoPath }] : [],
	};
}

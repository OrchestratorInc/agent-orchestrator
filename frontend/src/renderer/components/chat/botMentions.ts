import type { ComposerMention } from "../../lib/cloud-mentions";
import { MAX_SUGGESTIONS, nameScore, type Suggestion } from "./composerSuggest";

export type ComposerBot = Pick<ComposerMention, "id" | "name" | "look" | "hostId" | "host" | "cloudOrgId">;

/** Names a bot by its project and the other machine it is on, if any. */
export const botKey = (projectId: string, hostId?: string) => `${hostId ?? ""}:${projectId}`;

export function botSuggestions(bots: readonly ComposerBot[], query: string, section: string): Suggestion[] {
	const needle = query.trimStart().toLowerCase();
	return bots
		.filter((bot) => nameScore(bot.name, needle, 0) !== null)
		.sort((a, b) => Number(!a.name.toLowerCase().startsWith(needle)) - Number(!b.name.toLowerCase().startsWith(needle)) || a.name.localeCompare(b.name))
		.slice(0, MAX_SUGGESTIONS)
		.map((bot) => ({ value: bot.hostId ? `bot:${bot.hostId}:${bot.id}` : `bot:${bot.id}`, label: bot.name, detail: bot.host, section, mention: { kind: "bot" as const, ...bot } }));
}

import { isPathQuery, type ComposerMention } from "../../lib/cloud-mentions";
import { MAX_SUGGESTIONS, type Suggestion } from "./composerSuggest";

export type ComposerBot = Pick<ComposerMention, "id" | "name" | "look">;

export function botSuggestions(bots: readonly ComposerBot[], query: string, section: string): Suggestion[] {
	if (isPathQuery(query)) return [];
	const needle = query.trim().toLowerCase();
	return bots
		.filter((bot) => bot.name.toLowerCase().includes(needle))
		.sort((a, b) => Number(!a.name.toLowerCase().startsWith(needle)) - Number(!b.name.toLowerCase().startsWith(needle)) || a.name.localeCompare(b.name))
		.slice(0, MAX_SUGGESTIONS)
		.map((bot) => ({ value: `bot:${bot.id}`, label: bot.name, section, mention: { kind: "bot" as const, ...bot } }));
}

import { SESSION_LINK } from "./automationMessages";
import type { ConversationItem } from "./types";

/** Another orchestrator that this chat can mention, by a `name` no other in the list has. `sharedName` is the one it goes by when others go by it too. */
export type ComposerBot = { projectId: string; name: string; look: string; sharedName?: string };
export type BotMention = { projectId: string; name: string };

export const BOT_MENTION_FILES_COPY = "Files and quotes cannot be shared with another orchestrator yet. Remove them, or remove the mention.";
export const BOT_MENTION_SWITCH_COPY = "Switch the agent without mentioning another orchestrator, or mention it in the next message.";

export const BOT_MENTION_UPDATE_COPY = "Update Orchestrator on this machine to mention another orchestrator. Your draft is saved.";

/** The first release whose daemon delivers a mention (#12358). An older one takes the message and silently ignores who it names. */
const FIRST_WITH_MENTIONS = { version: [0, 16, 3], nightly: "202612231938" };

/** Whether a machine's version cannot deliver a mention; one it did not report, or a development build, is taken at its word. */
export function tooOldToMention(daemonVersion: string | undefined): boolean {
	const parsed = /^(\d+)\.(\d+)\.(\d+)(?:-nightly\.(\d{12}))?(?:\+[\w.-]+)?$/.exec(daemonVersion ?? "");
	if (!parsed) return false;
	for (const [index, first] of FIRST_WITH_MENTIONS.version.entries()) {
		const part = Number(parsed[index + 1]);
		if (part !== first) return part < first;
	}
	return parsed[4] !== undefined && parsed[4] < FIRST_WITH_MENTIONS.nightly;
}

/** The whole message was refused over a mention: nothing was sent to anyone. */
export function mentionRefused(code: string | undefined): boolean {
	return code !== undefined && (code.startsWith("BOT_") || code === "TOO_MANY_BOT_MENTIONS");
}

const joinsWord = (char: string | undefined) => char !== undefined && (/[\w-]/.test(char) || char.toLowerCase() !== char.toUpperCase());

/** The orchestrators `text` names with `@` outside the titles of sessions it links, in the order it names them. A machine never gives two the same name. */
export function mentionedBots(text: string, bots: readonly ComposerBot[] = []): BotMention[] {
	if (!text.includes("@")) return [];
	let rest = text.replace(SESSION_LINK, (link) => " ".repeat(link.length)).toLowerCase();
	const found: { at: number; mention: BotMention }[] = [];
	// The longest names first, so "@QA Two" is not also "@QA".
	for (const bot of [...bots].sort((a, b) => b.name.length - a.name.length)) {
		const token = `@${bot.name.toLowerCase()}`;
		let first: number | undefined;
		for (let at = rest.indexOf(token); at >= 0; at = rest.indexOf(token, at + 1)) {
			const end = at + token.length;
			const inPath = /[./]/.test(rest[end] ?? "") && joinsWord(rest[end + 1]);
			if ((at > 0 && !/[\s([{"'“‘]/.test(rest[at - 1]!)) || joinsWord(rest[end]) || inPath) continue;
			first ??= at;
			rest = rest.slice(0, at) + " ".repeat(token.length) + rest.slice(end);
		}
		if (first !== undefined) found.push({ at: first, mention: { projectId: bot.projectId, name: bot.name } });
	}
	return found.sort((a, b) => a.at - b.at).map(({ mention }) => mention);
}

/** How a shared name's own words end: the start of the orchestrator's project id. */
export const PROJECT_MARK = / \([0-9a-f]{8}\)/gi;

/**
 * The words in `text` that can't tell which orchestrator is meant: a name that
 * several go by, or one picked from the list (an older draft's) that has left it,
 * which must not reach the one now listed by the plain name.
 */
export function ambiguousMention(text: string, bots: readonly ComposerBot[] = []): string | undefined {
	const listed = new Set(bots.map((bot) => bot.name.toLowerCase()));
	const lower = text.toLowerCase();
	const marked = ({ name, projectId }: ComposerBot) => {
		const words = new Set<string>();
		const opening = `@${name.toLowerCase()} (`;
		for (let at = lower.indexOf(opening); at >= 0; at = lower.indexOf(opening, at + 1)) {
			const from = at + opening.length - 2;
			const mark = lower.slice(from, from + " (3f2a91bc)".length);
			if (mark.search(PROJECT_MARK) === 0 && !projectId.toLowerCase().startsWith(mark.slice(2, -1))) words.add(name + mark);
		}
		return [...words];
	};
	const unsure = bots.flatMap((bot) => [...(bot.sharedName ? [bot.sharedName] : []), ...marked(bot)])
		.filter((name) => !listed.has(name.toLowerCase()))
		.map((name) => ({ projectId: "", name, look: "" }));
	return unsure.length ? mentionedBots(text, [...bots, ...unsure]).find((mention) => !mention.projectId)?.name : undefined;
}

export function rankComposerBots(bots: readonly ComposerBot[], query: string): ComposerBot[] {
	const needle = query.trim().toLowerCase();
	const starts = (bot: ComposerBot) => bot.name.toLowerCase().startsWith(needle);
	return bots
		.filter((bot) => bot.name.toLowerCase().includes(needle))
		.sort((a, b) => Number(starts(b)) - Number(starts(a)) || a.name.localeCompare(b.name));
}

/** What a chat hears about an orchestrator it mentioned. */
export type BotReply = {
	name: string;
	projectId: string;
	sessionId: string;
	status: "answered" | "failed" | "needs_input" | "working";
	text: string;
	/** Ties the notices of one mention together. */
	mention?: string;
	reason?: "not_delivered" | "unconfirmed";
	/** AO Cloud: it answered in its own chat, which someone who can open this one can't. */
	private?: boolean;
};

export function botReplyOf(item: ConversationItem): BotReply | undefined {
	if (item.kind !== "activity" || item.detail?.event !== "bot_reply") return undefined;
	const reply = item.detail.botReply;
	return reply?.name && reply.status ? reply : undefined;
}

/** Notices a later one of the same mention replaced: an answer or a failure replaces them all. */
export function replacedBotNotices(items: readonly ConversationItem[]): ReadonlySet<string> {
	const shown = new Map<string, { id: string; final: boolean; sequence: number }>();
	const replaced = new Set<string>();
	for (const item of items) {
		const reply = botReplyOf(item);
		if (!reply?.mention) continue;
		const next = { id: item.id, final: reply.status === "answered" || reply.status === "failed", sequence: item.sequence };
		const current = shown.get(reply.mention);
		const wins = !current || (next.final !== current.final ? next.final : next.sequence > current.sequence);
		if (current) replaced.add(wins ? current.id : next.id);
		if (wins) shown.set(reply.mention, next);
	}
	return replaced;
}

// The Projects tab on an Orchestrator V2 machine: its orchestrators as a
// messaging list (face, name, a one-line preview, time, unread), newest first,
// and every other project as it was. Pure, so the rules are unit-tested.
import { withoutWakeTag } from "../../../shared/chat/wake-tags";
import { sessionLink } from "../chat/automationMessages";
import { hostedRowKey, type HostedProjectRow } from "../hostedRows";
import type { OrchestratorMode } from "../orchestratorMode";
import { orchestratorState } from "../orchestratorView";
import type { BotCharacter } from "../../../shared/orchestrator/bot-look";
import { orchestratorPresentation } from "./identity";
import type { LatestMessage } from "./latestMessage";
import { unreadLabel, unreadReplies, type useCloudReadMarks } from "./unreadReplies";

export type OrchestratorListState = "working" | "needs-you" | "idle" | "off";

export type OrchestratorListRow = {
	row: HostedProjectRow;
	name: string;
	look: string;
	character: BotCharacter;
	preview: string;
	/** When it last moved, for the order and the time; null when it never ran. */
	at: string | null;
	/** How many replies are unread, as its badge shows them. */
	unread?: string;
	state: OrchestratorListState;
};

const PREVIEW_MAX = 140;

const HTML_COMMENT = /<!--[\s\S]*?(?:--!?>|$)/g;
const URL_PATTERN = /\b[a-z][a-z\d+.-]*:\/\/[^\s<>"'()[\]]*[^\s<>"'()[\].,;:!?]/gi;
// A sentence ends at . ! ? or … (and any closing quote or bracket) before the next one's capital or digit.
const SENTENCE_END = /[.!?…]["'”’)\]]*(?=\s+["'“‘([]?[A-Z0-9\u00C0-\u00DE\u0400-\u042F])/;

/** A web address reads as its host; any other address (ao://, file://) is dropped. */
function shortUrl(url: string): string {
	return /^https?:\/\/(?:[^/@]*@)?(?:www\.)?([^/:?#]+)/i.exec(url)?.[1] ?? "";
}

type TitleOf = (sessionId: string) => string | undefined;

/** One line of a message as plain words: links by their label, no marks, HTML or addresses. */
function plainLine(line: string, titleOf?: TitleOf): string {
	// Private-use characters stand in for the titles, so the cleanup strips no marks from them. A line with its own gets the titles at once.
	const titles: string[] = [];
	const direct = /[\ue000-\uf8ff]/.test(line);
	return line
		.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/<\/?[a-z][^>]*>/gi, (tag) => (/^<[a-z][a-z\d+.-]*:/i.test(tag) ? tag : " "))
		.replace(URL_PATTERN, (url) => {
			const marks = /(?:[*|“”‘’«»‹›「」『』（）【】《》〈〉。，、！？；：…].*|[_~`.,;:!?]+)?$/.exec(url)![0];
			const session = titleOf && sessionLink(url.slice(0, url.length - marks.length));
			if (!session) return shortUrl(url);
			const title = titleOf(session.sessionId);
			return (title && !direct ? String.fromCharCode(0xe000 + titles.push(title) - 1) : title ?? "") + marks;
		})
		.replace(/[<>]|\(\s*\)/g, " ")
		.replace(/\*\*|__|~~|`/g, "")
		.replace(/(^|[^\w*])[*_]([^\s*_](?:[^*_]*[^\s*_])?)[*_](?!\w)/g, "$1$2")
		.replace(/\s+/g, " ")
		.replace(/\s+([,.;:!?])/g, "$1")
		.trim()
		.replace(/[\ue000-\uf8ff]/g, (mark) => (direct ? undefined : titles[mark.charCodeAt(0) - 0xe000]) ?? mark);
}

/** A table's row as its cells, for a reply that opens with one. */
function tableRowText(line: string): string {
	const row = /^\s*\|(.+)\|\s*$/.exec(line);
	return row ? row[1].split("|").map((cell) => cell.trim()).filter(Boolean).join(" · ") : line;
}

/**
 * A message's preview, as the desktop's: the first sentence of what its chat
 * shows, in plain words, a bare session link as its title. A lead-in ending in ":" runs on into what follows it.
 */
export function previewLine(text: string, titleOf?: TitleOf): string {
	const lines = withoutWakeTag(text).replace(HTML_COMMENT, " ").split(/\n+/).filter((line) => !/^\s*(?:```|~~~|[-*_|:\s]+$)/.test(line)).map(tableRowText).map((line) => plainLine(line, titleOf)).filter((line) => /[\p{L}\p{N}]/u.test(line));
	const start = lines[0] ?? "";
	const said = start.endsWith(":") && lines[1] ? `${start} ${lines[1]}` : start;
	const end = SENTENCE_END.exec(said);
	const line = end ? said.slice(0, end.index + end[0].length) : said;
	if (line.length <= PREVIEW_MAX) return line;
	const cut = line.slice(0, PREVIEW_MAX);
	const space = cut.lastIndexOf(" ");
	return `${(space > PREVIEW_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function orchestratorListState(link: HostedProjectRow["link"]): OrchestratorListState {
	if (orchestratorState(link) !== "running") return "off";
	if (link?.status === "needs_input") return "needs-you";
	if (link?.status === "working" || link?.status === "detecting" || link?.status === "spawning") return "working";
	return "idle";
}

/** `latest` is null when its chat shows no message, undefined when that is not known. */
function previewOf(row: HostedProjectRow, latest: LatestMessage | null | undefined, titleOf?: TitleOf): string {
	if (!row.link?.id) return "Not started";
	if (latest?.attachmentsOnly) return "Attachments only";
	const said = latest === undefined ? row.link.latestMessage : latest?.text;
	return (said && previewLine(said, titleOf)) || (latest === null ? "No messages yet" : "");
}

const timeOf = (at: string | null | undefined) => (at ? Date.parse(at) || 0 : 0);

const presentationOf = (row: HostedProjectRow, modeOf: (hostId: string) => OrchestratorMode) =>
	orchestratorPresentation(modeOf(row.project.hostId), row.project.name, row.project.identity);

/** The rows listed as orchestrators. */
export function orchestratorRows(rows: readonly HostedProjectRow[], modeOf: (hostId: string) => OrchestratorMode): HostedProjectRow[] {
	return rows.filter((row) => presentationOf(row, modeOf).kind === "orchestrator");
}

/**
 * Splits a fleet's project rows: those a V2 machine shows as orchestrators,
 * newest first, and the rest in their own order.
 */
export function orchestratorListSections(rows: readonly HostedProjectRow[], modeOf: (hostId: string) => OrchestratorMode, latestOf?: ReadonlyMap<string, LatestMessage | null>, cloudMarks?: ReturnType<typeof useCloudReadMarks>, titleOf?: (hostId: string, sessionId: string) => string | undefined): { orchestrators: OrchestratorListRow[]; projects: HostedProjectRow[] } {
	const orchestrators: OrchestratorListRow[] = [];
	const projects: HostedProjectRow[] = [];
	for (const row of rows) {
		const presentation = presentationOf(row, modeOf);
		if (presentation.kind !== "orchestrator") {
			projects.push(row);
			continue;
		}
		const state = orchestratorListState(row.link);
		const latest = row.link?.id ? latestOf?.get(hostedRowKey(row.project.hostId, row.link.id)) : undefined;
		const activityAt = row.link?.activityAt ?? row.activityAt ?? null;
		const unread = unreadReplies(row, latest, cloudMarks);
		orchestrators.push({
			row,
			name: presentation.name,
			look: presentation.look,
			character: presentation.character,
			preview: previewOf(row, latest, titleOf && ((sessionId) => titleOf(row.project.hostId, sessionId))),
			at: latest && timeOf(latest.at) > timeOf(activityAt) ? latest.at : activityAt,
			...(unread.count ? { unread: unreadLabel(unread) } : {}),
			state,
		});
	}
	orchestrators.sort((a, b) => timeOf(b.at) - timeOf(a.at));
	return { orchestrators, projects };
}

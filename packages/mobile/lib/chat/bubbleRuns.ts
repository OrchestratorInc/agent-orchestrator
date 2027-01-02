import { reactionOf } from "./messageReactions";
import { piggybackedUpdates, sharedFrom } from "./automationMessages";
import { isFromSlack, orchestratorMessageOf, saidInOrchestratorChat, startedWorkerOf } from "./orchestratorChat";
import { type ConversationGroup, isAutomationSteer } from "./timelineModel";
import type { ConversationItem } from "./types";

/** How a row meets the one beside it when the same side says both: a bubble joins corners with a bubble, a card only sits close. */
export type Join = "bubble" | "card";
export type Joins = { above?: Join; below?: Join };

/** How long a chat stays quiet before the next message opens a new group (the desktop's). */
const QUIET_SPELL_MS = 15 * 60_000;

type Drawn = { id: string; at: number; side?: "user" | "bot"; card?: boolean };

function drawnAs(item: ConversationItem): Drawn {
	const drawn = { id: item.id, at: Date.parse(item.createdAt) };
	if (item.kind === "message") {
		if (item.role === "assistant") return { ...drawn, side: item.senderLabel ? undefined : "bot" };
		// Names or rows drawn above the person's bubble open a group of their own.
		const plain = item.role === "user" && item.origin === "human" && !item.continuation && !item.authorName && !isFromSlack(item) && !item.senderSessionId && !sharedFrom(item) && !reactionOf(item) && piggybackedUpdates(item).length === 0;
		return { ...drawn, side: plain ? "user" : undefined };
	}
	if (orchestratorMessageOf(item)) return { ...drawn, side: "bot" };
	if (item.activityKind === "user_input") return { ...drawn, side: "bot", card: true };
	if (item.activityKind === "system" && item.detail?.event === "steer") return { ...drawn, side: sharedFrom(item) || isAutomationSteer(item.detail) || isFromSlack(item) ? undefined : "user" };
	return drawn;
}

/** What a turn draws, in order: what is said, then the workers it started. */
function drawnIn(items: readonly ConversationItem[]): Drawn[] {
	const workers = items.filter(startedWorkerOf);
	const said = items.filter((item) => saidInOrchestratorChat(item) && !startedWorkerOf(item)).map(drawnAs);
	return workers.length ? [...said, { ...drawnAs(workers[workers.length - 1]), side: "bot", card: true }] : said;
}

const dayOf = (at: number) => new Date(at).toDateString();

function joinOf(above: Drawn, below: Drawn, firstNewId: string | undefined): Join | undefined {
	if (!above.side || above.side !== below.side || below.id === firstNewId) return undefined;
	if (below.at - above.at >= QUIET_SPELL_MS || dayOf(above.at) !== dayOf(below.at)) return undefined;
	return above.card || below.card ? "card" : "bubble";
}

/** How each row of one turn meets its neighbours, `edges` being how the turn itself meets the turns beside it. */
export function joinsWithin(items: readonly ConversationItem[], edges: Joins, firstNewId: string | undefined): ReadonlyMap<string, Joins> {
	const drawn = drawnIn(items);
	return new Map(drawn.map((row, index) => [row.id, {
		above: index > 0 ? joinOf(drawn[index - 1], row, firstNewId) : edges.above,
		below: index < drawn.length - 1 ? joinOf(row, drawn[index + 1], firstNewId) : edges.below,
	}]));
}

/** How each turn meets the turns beside it. A turn that draws nothing is passed over; one still working or failed says so at its foot, so nothing joins it from below; a card that opens a turn stays apart, since it brings no copy and time row for the reply above it. */
export function joinsBetween(groups: readonly ConversationGroup[], bubbles: (group: ConversationGroup) => boolean, firstNewId: string | undefined): ReadonlyMap<string, Joins> {
	const joins = new Map<string, Joins>();
	let last: { key: string; row: Drawn } | undefined;
	for (const group of groups) {
		const drawn = bubbles(group) ? drawnIn(group.items) : undefined;
		const endsInStatus = group.turn?.state === "running" || group.turn?.state === "failed";
		if (drawn && !drawn.length && !endsInStatus) continue;
		const join = drawn?.length && last && !drawn[0].card ? joinOf(last.row, drawn[0], firstNewId) : undefined;
		if (join && last) {
			joins.set(last.key, { ...joins.get(last.key), below: join });
			joins.set(group.key, { above: join });
		}
		last = drawn?.length && !endsInStatus ? { key: group.key, row: drawn[drawn.length - 1] } : undefined;
	}
	return joins;
}

// What an orchestrator's chat shows once its machine runs Orchestrator V2.
// Pure (no React Native), so the rules are unit-tested.
//
// A V2 orchestrator is woken by its workers, reminders and routines. The daemon
// opens a turn for each wake with a prompt the user never wrote, and the
// orchestrator's reply to it is for its own bookkeeping. What it decided to tell
// the user arrives as one `orchestrator_message` activity on that turn: a tell
// (a short message, more under "Show more") or a digest (a few lines it held
// back). The chat shows the user's own turns whole, and of each wake turn only
// that message.
import type { ConversationItem, ConversationTurn } from "./types";

export const ORCHESTRATOR_MESSAGE_EVENT = "orchestrator_message";

export type OrchestratorMessage = {
	kind: "tell" | "digest";
	/** The headline: what the orchestrator says. */
	text: string;
	/** The rest of a long tell, and any routine results it passes on. */
	detail?: string;
	/** A digest's lines. */
	items: string[];
};

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const squash = (value: string) => value.replace(/\s+/g, " ").trim();

/** The tell or digest an activity carries, or undefined for any other item. */
export function orchestratorMessageOf(item: ConversationItem): OrchestratorMessage | undefined {
	if (item.kind !== "activity" || item.activityKind !== "system" || item.detail?.event !== ORCHESTRATOR_MESSAGE_EVENT) return undefined;
	const raw = item.detail.orchestratorMessage;
	const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const items = Array.isArray(record.items) ? record.items.map(text).filter(Boolean) : [];
	const headline = text(record.text) || text(item.summary);
	if (!headline && items.length === 0) return undefined;
	const detail = text(record.detail);
	return { kind: record.kind === "digest" ? "digest" : "tell", text: headline, ...(detail ? { detail } : {}), items };
}

export function isOrchestratorMessage(item: ConversationItem): boolean {
	return orchestratorMessageOf(item) !== undefined;
}

/** Where a chat became an orchestrator's ("v2") or went back to a project's ("v1"). */
export function orchestratorEraMarker(item: ConversationItem): "v1" | "v2" | undefined {
	if (item.kind !== "activity" || item.activityKind !== "system") return undefined;
	if (item.detail?.event === "orchestrator.v2") return "v2";
	if (item.detail?.event === "orchestrator.v1") return "v1";
	return undefined;
}

/** A message on the user's side that the user wrote: typed, or their own words AO delivered. */
export function isUserWritten(item: ConversationItem): boolean {
	return item.kind === "message" && item.role === "user" && (item.origin === "human" || (item.origin === "automation" && Boolean(item.authoredByUser)));
}

/** The note that asks a new orchestrator to say hello. Its turn is the hello, which shows. */
export function isGreetingNote(item: ConversationItem): boolean {
	return item.kind === "message" && item.role === "user" && item.origin !== "human" && Boolean(item.clientMessageId?.startsWith("orchestrator-greeting:"));
}

/** AO Cloud sends pull request feedback as GitHub; it reads as it is. */
const CLOUD_PULL_REQUEST_SENDER = "GitHub";

/** A prompt AO wrote to open a turn: a wake, a batch of worker reports, a worker's message. */
export function isDaemonLead(item: ConversationItem | undefined): boolean {
	if (item?.kind !== "message" || item.role !== "user") return false;
	if (isUserWritten(item) || isGreetingNote(item) || item.continuation) return false;
	if (item.senderLabel === CLOUD_PULL_REQUEST_SENDER) return false;
	return item.origin === "daemon" || item.origin === "automation";
}

/**
 * Which items fall in an orchestrator's stretch: from a "v2" line to the next
 * "v1" line. Before the first line, a chat that goes on to switch back was the
 * orchestrator's from the start, and one that goes on to switch to it was a
 * project's. A chat with no line at all is `tailV2`.
 */
export function orchestratorEras(items: readonly ConversationItem[], tailV2: boolean): boolean[] {
	const marks = items.map(orchestratorEraMarker);
	const first = marks.find((mark) => mark !== undefined);
	let v2 = first === undefined ? tailV2 : first === "v1";
	return marks.map((mark) => {
		if (mark) v2 = mark === "v2";
		return v2;
	});
}

/** The turn failed on the user's account (a usage limit, a sign-in): the user has to see it. */
function accountFailure(turn: ConversationTurn | undefined): boolean {
	return turn?.state === "failed" && Boolean(turn.usageLimit || turn.failureCode === "auth_required");
}

/** Something in the turn is the user's: their message, their steer, or a decision waiting on them. */
function isYours(item: ConversationItem): boolean {
	if (isUserWritten(item)) return true;
	if (item.kind !== "activity") return false;
	if (item.activityKind === "approval" || item.activityKind === "user_input") return true;
	return item.activityKind === "system" && item.detail?.event === "steer" && !item.detail.senderSessionId;
}

/**
 * The chat as an Orchestrator V2 orchestrator's: in its stretches, the user's
 * own turns (without the prompts AO delivered on their side) and, of each turn
 * AO opened, only its tell or digest. Elsewhere the chat is unchanged.
 */
export function orchestratorV2Items(items: readonly ConversationItem[], turns: readonly ConversationTurn[], tailV2 = true): ConversationItem[] {
	const eras = orchestratorEras(items, tailV2);
	const turnById = new Map(turns.map((turn) => [turn.id, turn]));
	// Read before anything is dropped: a hidden prompt would make a wake read as the user's.
	const daemonTurns = new Set<string>();
	const yourTurns = new Set<string>();
	const seen = new Set<string>();
	const replies = new Map<string, string[]>();
	for (const item of items) {
		if (!item.turnId) continue;
		if (!seen.has(item.turnId)) {
			seen.add(item.turnId);
			if (isDaemonLead(item)) daemonTurns.add(item.turnId);
		}
		if (isYours(item)) yourTurns.add(item.turnId);
		if (item.kind === "message" && item.role === "assistant") replies.set(item.turnId, [...(replies.get(item.turnId) ?? []), squash(item.text)]);
	}
	// A wake shown whole shows its replies, and its tell is usually the last of them again.
	const repeatsReply = (item: ConversationItem) => {
		const told = orchestratorMessageOf(item)?.text;
		const said = item.turnId ? replies.get(item.turnId) : undefined;
		return Boolean(told && said?.some((reply) => reply.includes(squash(told))));
	};
	return items.filter((item, index) => {
		// The context reset the move made is folded into its line (it sits just before it).
		const next = items[index + 1];
		if (next && orchestratorEraMarker(next) === "v2" && item.kind === "activity" && item.detail?.event === "context.reset") return false;
		if (!eras[index]) return true;
		if (item.kind === "message" && item.role === "user" && !isUserWritten(item)) return false;
		const turnId = item.turnId;
		if (turnId && daemonTurns.has(turnId) && !yourTurns.has(turnId) && !accountFailure(turnById.get(turnId))) return isOrchestratorMessage(item);
		if (turnId && daemonTurns.has(turnId) && repeatsReply(item)) return false;
		return true;
	});
}

/** A turn that is only the orchestrator's message: drawn as that message, without the turn's status and actions. */
export function isBareOrchestratorTurn(items: readonly ConversationItem[]): boolean {
	return items.length > 0 && items.every(isOrchestratorMessage);
}

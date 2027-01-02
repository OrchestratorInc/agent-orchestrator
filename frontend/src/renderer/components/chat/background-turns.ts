import { activityPlan, answeredQuestionRequestId, isSteer, isUserQueuePrompt, orchestratorMessageText, orchestratorModeMarker, orchestratorTellText, type ConversationActivity, type ConversationItem, type ConversationMessage, type ConversationPlan, type ConversationSnapshot, type ConversationTurn, type QuickReply } from "../../types/conversation";
import { SLACK_NEEDED_EVENT } from "../../../../../packages/shared/chat/slack";
import { digestLines, isEmptyTell, isPlaceholderText, openQuestionAt, opensWithHiddenTag, withoutWakeTag } from "../../../../../packages/shared/chat/wake-tags";
import { wholeTell } from "../../../../../packages/shared/chat/whole-tell";
import { followsReaction, isReactionSteer } from "../../../../../packages/shared/chat/reaction";
import { mcpToolName } from "../../../../../packages/shared/chat/mcp-tool";
import { botEras, withoutTag } from "../../lib/bot-chat";
import { isPosted } from "../../lib/render-frame";
import { automationOf } from "./AutomationMessage";
import { isPullRequestWatch } from "../../../../../packages/shared/chat/pull-request-automation";
import { isOrchestratorGreetingNote } from "./orchestratorGreeting";
import { isRelayedMention } from "./relayedMention";
import { finalReply, isTaskTitleUpdate, isWorkerLead, needsYouNow, relayedVia, renamedTitle, workerUpdatesOf, type WorkerUpdate, type WorkerUpdateIndex } from "./WorkerUpdates";

/** The sender AO Cloud names on a pull request's feedback. */
export const CLOUD_PULL_REQUEST_SENDER = "GitHub";

const asksUser = (reply: string) => /[?？][*_)\]"'”’`」』）】》〉»›]*$/.test(reply);

export type TurnStanding = "yours" | "replaced" | "failed" | "up" | "background";

type Outcome = { state: string; usageLimit?: unknown; failureCode?: string };

export const accountFailure = ({ state, usageLimit, failureCode }: Outcome) => state === "failed" && Boolean(usageLimit || failureCode === "auth_required");

export const turnUpdates = (items: readonly ConversationItem[], carried: ReadonlyMap<string, readonly WorkerUpdate[]>) =>
	items.flatMap((item) => [...workerUpdatesOf(item), ...(carried.get(item.id) ?? [])]);

const isYours = (item: ConversationItem) =>
	isUserQueuePrompt(item) || relayedVia(item) !== null ||
	(item.kind === "activity" && ((isSteer(item) && !isReactionSteer(item.detail) && !item.detail?.senderSessionId) || item.activityKind === "approval" || item.activityKind === "user_input"));

/**
 * Whether a turn the orchestrator settled stays in view or folds into the
 * background line. `plan` is the checklist the turn shows: the turn that
 * completes it stays in view, and one that only moves it along folds.
 */
export function turnStanding(items: readonly ConversationItem[], outcome: Outcome, index: WorkerUpdateIndex | null, carried: ReadonlyMap<string, readonly WorkerUpdate[]>, plan?: Pick<ConversationPlan, "steps">): TurnStanding {
	const { state } = outcome;
	const lead = items[0];
	if (!lead || items.some(isYours)) return "yours";
	const automation = lead.kind === "message" && lead.role === "user" ? automationOf(lead) : null;
	const settled = state === "completed" || state === "recovered";
	if (automation?.kind === "notice" && automation.notice === "orchestratorReplaced") return settled ? "replaced" : "up";
	if (lead.kind !== "message" || !isWorkerLead(lead) || (isTaskTitleUpdate(lead) && !renamedTitle(items))) return "yours";
	if (items.some((item) => item !== lead && item.kind === "message" && item.role === "user" && !isWorkerLead(item))) return "up";
	if (turnUpdates(items, carried).some((update) => needsYouNow(index, update))) return "up";
	if (asksUser(finalReply(items))) return "up";
	if (plan?.steps.length && plan.steps.every((step) => step.status === "completed")) return "up";
	if (state === "failed") return accountFailure(outcome) ? "background" : "failed";
	return settled ? "background" : "up";
}

/** Orchestrator V2: a tell, digest or mentioned bot's answer the daemon recorded for the user; it shows even on a turn AO opened. */
export const isOrchestratorMessage = (item: ConversationItem) =>
	item.kind === "activity" && item.activityKind === "system" && (item.detail?.event === "orchestrator_message" || item.detail?.event === "bot_reply");

/** A message the orchestrator sent in Slack, or could not send before Slack is set up. The user always sees that, but it is not said to them here. */
export const isSlackRecord = (item: ConversationItem) =>
	item.kind === "activity" && (item.detail?.event === "slack_sent" || item.detail?.event === SLACK_NEEDED_EVENT);

/** Orchestrator V2: a reply tagged for the digest or as silent. The daemon digests, tells or logs it; the chat never shows it. */
export const isDigestReply = (item: ConversationItem) =>
	item.kind === "message" && item.role === "assistant" && opensWithHiddenTag(item.text, item.streaming);

/** A reply that is only an ellipsis: how an agent ends a turn nobody waits on, or what it writes before its reply. */
const isPlaceholderReply = (item: ConversationItem) =>
	item.kind === "message" && item.role === "assistant" && isPlaceholderText(item.text, item.streaming);

/** A tell AO recorded from such a reply, before it learned to leave one out. */
export function isPlaceholderTell(item: ConversationItem): boolean {
	const told = item.kind === "activity" && item.detail?.event === "orchestrator_message" ? item.detail.orchestratorMessage : undefined;
	if (told?.kind === "digest") return Boolean(told.items?.length) && digestLines(told.items!).length === 0;
	return told !== undefined && isEmptyTell(orchestratorTellText(told.text, told.detail));
}

type TurnFacts = { prompted: ReadonlySet<string>; open: ReadonlySet<string> };

/** The turns the user wrote, whose prompt can be on a page not loaded yet, and the ones that have not ended. */
export const turnFacts = (turns: readonly ConversationTurn[]): TurnFacts => ({
	prompted: new Set(turns.filter((turn) => turn.userPrompted || (turn.hasHumanPrompt && !turn.hasEventPrompt)).map((turn) => turn.id)),
	open: new Set(turns.filter((turn) => turn.state === "running" || turn.state === "queued").map((turn) => turn.id)),
});

/**
 * The replies Orchestrator V2 hides in `turnItems`: one tagged for the digest or as silent, and a placeholder, unless
 * the user wrote its turn and that ended with nothing said after it: then it is their answer.
 */
export function hidesReply(turnItems: readonly ConversationItem[], daemonTurns: ReadonlySet<string>, { prompted, open }: TurnFacts = turnFacts([])): (item: ConversationItem) => boolean {
	const written = new Set(turnItems.flatMap((item) => (item.turnId && (isUserQueuePrompt(item) || prompted.has(item.turnId)) && !daemonTurns.has(item.turnId) ? [item.turnId] : [])));
	const lastSaid = new Map<string, number>();
	for (const item of turnItems) if (item.turnId && saysSomething(item)) lastSaid.set(item.turnId, Math.max(item.sequence, lastSaid.get(item.turnId) ?? -1));
	return (item) => isDigestReply(item) || (item.kind === "message" && item.turnId !== undefined && isPlaceholderReply(item) &&
		(item.streaming || open.has(item.turnId) || !written.has(item.turnId) || (lastSaid.get(item.turnId) ?? -1) > item.sequence));
}

/** The words the chat draws for a message or an orchestrator's tell. */
export function drawnText(item: ConversationItem): string | undefined {
	if (item.kind === "activity") return item.detail?.orchestratorMessage && orchestratorMessageText(item.detail.orchestratorMessage);
	const shown = withoutTag(item);
	return shown.kind === "message" ? shown.text : undefined;
}

/** Leaves out what a wake wrote after a question card the user had not answered. The daemon tells what is new in it. */
function withoutRepeatedQuestion(items: readonly ConversationItem[], answered: boolean): readonly ConversationItem[] {
	const joined = answered || items.some((item) => (item.kind === "activity" && isSteer(item) && item.detail?.authoredByUser) || isHumanSteer(item));
	const asked = joined ? undefined : openQuestionAt(items);
	if (asked === undefined) return items;
	const reaction = items.find((item): item is ConversationActivity => isReaction(item) && item.sequence > asked);
	return items.filter((item) => item.sequence < asked || (reaction && followsReaction(item, reaction)) || !isSpoken(item));
}

/** A mentioned bot's notices that a later one replaced: only the newest shows, and its answer or failure replaces them all. */
export function replacedBotNotices(items: readonly ConversationItem[]): ReadonlySet<string> {
	const shown = new Map<string, { id: string; final: boolean; sequence: number }>();
	const replaced = new Set<string>();
	for (const item of items) {
		const reply = item.kind === "activity" && item.detail?.event === "bot_reply" ? item.detail.botReply : undefined;
		if (!reply?.mention) continue;
		const next = { id: item.id, final: reply.status === "answered" || reply.status === "failed", sequence: item.sequence };
		const current = shown.get(reply.mention);
		const wins = !current || (next.final !== current.final ? next.final : next.sequence > current.sequence);
		if (current) replaced.add(wins ? current.id : next.id);
		if (wins) shown.set(reply.mention, next);
	}
	return replaced;
}

const wholeTells = new WeakMap<ConversationActivity, { replies: string; shown: ConversationActivity }>();

/** A tell with its text as its turn's reply has it, where the daemon recorded only the cut headline and the rest. */
export function withWholeText(item: ConversationItem, items: readonly ConversationItem[]): ConversationItem {
	const message = item.kind === "activity" && item.detail?.event === "orchestrator_message" ? item.detail.orchestratorMessage : undefined;
	if (item.kind !== "activity" || message?.kind !== "tell" || message.full !== undefined || !item.turnId) return item;
	const replies = items.flatMap((other) => (other.turnId === item.turnId && other.kind === "message" && other.role === "assistant" ? [withoutWakeTag(other.text)] : []));
	const key = replies.join("\0");
	const cached = wholeTells.get(item);
	if (cached?.replies === key) return cached.shown;
	const full = wholeTell(message, replies);
	const shown = full === undefined ? item : { ...item, detail: { ...item.detail, orchestratorMessage: { ...message, full } } };
	wholeTells.set(item, { replies: key, shown });
	return shown;
}

const oneSpaced = (text: string) => text.replace(/\s+/g, " ").trim();

const trimmedTells = new WeakMap<ConversationActivity, ConversationActivity>();

/**
 * A tell without what the turn's replies already say, or null when they say all
 * of it. The daemon splits the reply into the tell's text and detail and puts
 * routine results after them, so only the parts it opens with can repeat. Only
 * the tell is trimmed: a held one can come from another turn, and the replies
 * here may say more than it does.
 */
function tellBeyondReplies(item: ConversationItem, replies: readonly string[]): ConversationItem | null {
	const message = item.kind === "activity" && isOrchestratorMessage(item) ? item.detail?.orchestratorMessage : undefined;
	if (item.kind !== "activity" || message?.kind !== "tell") return item;
	const said = (part: string) => replies.some((reply) => reply.includes(oneSpaced(part)));
	if (!said(message.text.replace(/…$/, ""))) return item;
	const { detail = "" } = message;
	const parts = detail.split("\n\n");
	const from = parts.findIndex((part) => !said(part));
	if (from < 0) return null;
	const text = parts.slice(from).join("\n\n");
	const cached = trimmedTells.get(item);
	if (cached?.detail?.orchestratorMessage?.text === text) return cached;
	const trimmed = { ...item, detail: { ...item.detail, orchestratorMessage: { ...message, text, detail: undefined, full: undefined } } };
	trimmedTells.set(item, trimmed);
	return trimmed;
}

/** A message AO wrote to open a turn for the orchestrator: a wake, a report batch or a worker's message. */
export function isDaemonLead(lead: ConversationItem | undefined): boolean {
	if (lead?.kind !== "message" || lead.role !== "user") return false;
	// A new orchestrator's kickoff opens a turn whose replies are its hello, meant to show.
	if (isOrchestratorGreetingNote(lead)) return false;
	if (isRelayedMention(lead)) return false;
	// AO Cloud sends all pull request feedback as GitHub, some without the
	// event it reports (CI passing): it shows as it is, as the event does.
	if (lead.origin === "automation" && lead.senderLabel === CLOUD_PULL_REQUEST_SENDER) return false;
	return isWorkerLead(lead) || (lead.origin === "automation" && !lead.authoredByUser && !lead.continuation && (automationOf(lead) === null || isPullRequestWatch(automationOf(lead))));
}

const SUBAGENT_NOTE = "The user doesn't see this message or your subagents.";

/** Only a wake AO tracks carries a key, and its answer reaches the chat as a message of its own. */
const WAKE_KEY = /^Why you woke: .*\nWake key: /;

/** AO's message bringing an orchestrator its subagents' results (`orchestratorv2.SubagentNote`) in a turn no wake owns. */
const isSubagentResults = (item: ConversationItem | undefined) =>
	item?.kind === "message" && item.role === "user" && item.origin === "automation" && item.text.includes(SUBAGENT_NOTE) && !WAKE_KEY.test(item.text);

const WORK_STEPS: ReadonlySet<string> = new Set(["command", "file_change", "mcp_tool", "ao_action", "approval", "user_input"]);

/** How the coding agents record a call of suggest_replies, as `quickreply.CallSummaries` lists them. */
const OFFERS_REPLIES = /^(?:Called ao\/|Run mcp_ao_|mcp__ao__|ao(?:: |\/|\.|__?))?suggest_replies$/;

/** suggest_replies only decorates the reply, so one called after it does not make that reply narration. */
const isWorkStep = (item: ConversationItem) =>
	item.kind === "activity" && WORK_STEPS.has(item.activityKind) && !(item.activityKind === "mcp_tool" && (mcpToolName(item).tool === "suggest_replies" || OFFERS_REPLIES.test(item.summary.trim())));

/**
 * The turns AO opened, read from a chat's items before any view drops their
 * opening message: a bot chat hides AO's prompts, which would otherwise make a
 * wake turn read as the user's. A completed turn that brought subagents' results
 * and ended with a reply after its last step, as the daemon reads a wake's, is
 * not one: no wake owns it, so nothing tells that reply, and the turn shows as
 * the user's own do. Nor is one from a stretch in Orchestrator V1, which stays as V1 showed it;
 * `v2` is what a chat with no switch line is.
 */
export function daemonTurnIds({ items, turns }: Pick<ConversationSnapshot, "items" | "turns">, v2 = true): ReadonlySet<string> {
	const seen = new Set<string>();
	const daemon = new Set<string>();
	const results = new Set<string>();
	const lastStep = new Map<string, number>();
	const lastReply = new Map<string, number>();
	const eras = botEras(items, orchestratorModeMarker, v2);
	for (const [index, item] of items.entries()) {
		if (!item.turnId) continue;
		if (isWorkStep(item)) lastStep.set(item.turnId, Math.max(item.sequence, lastStep.get(item.turnId) ?? -1));
		if (item.kind === "message" && item.role === "assistant" && item.text.trim() && !isDigestReply(item) && !isPlaceholderReply(item)) lastReply.set(item.turnId, Math.max(item.sequence, lastReply.get(item.turnId) ?? -1));
		if (seen.has(item.turnId)) continue;
		seen.add(item.turnId);
		if (eras[index] && isDaemonLead(item)) daemon.add(item.turnId);
		if (isSubagentResults(item)) results.add(item.turnId);
	}
	if (results.size === 0) return daemon;
	const completed = new Set(turns.filter((turn) => turn.state === "completed").map((turn) => turn.id));
	for (const turnId of results) {
		if (completed.has(turnId) && (lastReply.get(turnId) ?? -1) > (lastStep.get(turnId) ?? -1)) daemon.delete(turnId);
	}
	return daemon;
}

/** Anything the user sent into a running turn, a reaction too: proof that it was delivered. */
export const isDeliveredSteer = (item: ConversationItem): item is ConversationActivity =>
	item.kind === "activity" && isSteer(item) && !item.detail?.senderSessionId && (item.detail?.origin ?? "human") === "human";

/** A message the user wrote into a running turn, not a reaction or another session's or a service's steer. */
export const isHumanSteer = (item: ConversationItem): item is ConversationActivity => isDeliveredSteer(item) && !isReactionSteer(item.detail);

const isReaction = (item: ConversationItem): item is ConversationActivity => isDeliveredSteer(item) && isReactionSteer(item.detail);

const isSpoken = (item: ConversationItem) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "";

const isTold = (item: ConversationItem) => isOrchestratorMessage(item) && !isPlaceholderTell(item);

/** A reply or tell with something in it for the user. */
const saysSomething = (item: ConversationItem) =>
	(isSpoken(item) && !isDigestReply(item) && !isPlaceholderReply(item)) || isTold(item);

export type OfferedReplies = { turnId: string; messageId: string; replies: readonly QuickReply[] };

/**
 * The quick replies the user can still pick: those of the last turn that offered any and said something, under the last
 * thing it said, while nothing was said to the user since and they have written nothing. Work, a message that came
 * into the turn or a question it went on from after the offer may have led it to another question, so the replies are
 * gone then.
 */
export function offeredReplies({ items, turns }: Pick<ConversationSnapshot, "items" | "turns">, daemonTurns: ReadonlySet<string>): OfferedReplies | undefined {
	const facts = turnFacts(turns);
	const ofTurn = (turnId: string) => shownWakeItems(items.filter((item) => item.turnId === turnId), turns.find((entry) => entry.id === turnId), daemonTurns, false, facts);
	const wrote = (item: ConversationItem) => isUserQueuePrompt(item) || isHumanSteer(item) || isAnsweredQuestion(item);
	for (let at = turns.length - 1; at >= 0; at -= 1) {
		const turn = turns[at]!;
		if (!turn.quickReplies || turn.rolledBack || (turn.state !== "completed" && turn.state !== "recovered")) continue;
		const { replies, sequence } = turn.quickReplies;
		const later = new Set(turns.slice(at + 1).map((entry) => entry.id));
		if (items.some((item) => wrote(item) && (item.sequence > sequence || (item.turnId !== undefined && later.has(item.turnId))))) return undefined;
		const said = ofTurn(turn.id).findLast(saysSomething);
		if (!said) continue;
		if (said.kind === "activity" && said.detail?.orchestratorMessage?.kind !== "tell") return undefined;
		if (items.some((item) => item.turnId === turn.id && item.sequence > sequence && (isWorkStep(item) || isSteer(item)))) return undefined;
		const spoken = items.filter((item) => item.turnId === turn.id && item.sequence > sequence && isSpoken(item) && saysSomething(item)) as ConversationMessage[];
		if (spoken.slice(0, -1).some((message) => asksUser(message.text.trim()))) return undefined;
		const since = items.filter((item) => item.sequence > said.sequence && item.turnId !== turn.id);
		const spokeSince = since.some((item) => !item.turnId && saysSomething(item)) ||
			[...new Set(since.flatMap((item) => item.turnId ?? []))].some((turnId) => ofTurn(turnId).some((item) => item.sequence > said.sequence && saysSomething(item)));
		return spokeSince ? undefined : { turnId: turn.id, messageId: said.id, replies };
	}
	return undefined;
}

/** A question card the user answered, rather than skipped or let lapse. */
const isAnsweredQuestion = (item: ConversationItem) =>
	item.kind === "activity" && item.activityKind === "user_input" && item.inputResponse?.action === "accept";

/**
 * Orchestrator V2: whether the user is waiting for a running turn, so its chat says it is working. They wait for all of
 * a turn they started, and for one AO opened from their answer to its question on. A message that joined one is answered
 * by the first reply that ends after it: the rest is background work again.
 */
export function userAwaits(items: readonly ConversationItem[], openedByDaemon: boolean): boolean {
	if (!openedByDaemon || items.some(isAnsweredQuestion)) return true;
	const joined = items.findLast(isHumanSteer);
	return Boolean(joined) && !items.some((item) => item.sequence > joined!.sequence &&
		((isSpoken(item) && !(item as ConversationMessage).streaming && !isDigestReply(item) && !isPlaceholderReply(item)) || isTold(item)));
}

/** The answer to an earlier question that made a wake the user's. One given once the turn was theirs, as after its own question, changes nothing. */
export function joiningAnswer(items: readonly ConversationItem[]): ConversationActivity | undefined {
	const first = items.find(isYours);
	return first && isHumanSteer(first) && answeredQuestionRequestId(first) ? first : undefined;
}

/** Whether the turn said anything to the user after `from`. */
export const saidAfter = (items: readonly ConversationItem[], from: number) =>
	items.some((item) => item.sequence > from && saysSomething(item));

/** A wake the user's message joined speaks to the user only from there; what it said before stays hidden, unless nothing followed a message of theirs. */
function fromUserSteer(said: readonly ConversationItem[], items: readonly ConversationItem[], outcome: Outcome | undefined): readonly ConversationItem[] {
	const typed = (item: ConversationItem) => isHumanSteer(item) && !answeredQuestionRequestId(item);
	const joining = joiningAnswer(said);
	const steer = said.find((item) => item === joining || typed(item));
	if (!steer) return said;
	const from = steer.sequence;
	const answered = items.some((item) => item.sequence > from && ((isSpoken(item) && !isPlaceholderReply(item)) || isTold(item)));
	const kept = outcome && said.some(typed) && !answered ? said.findLast(isSpoken) : undefined;
	const reaction = said.find((item): item is ConversationActivity => isReaction(item) && item.sequence < from);
	return said.filter((item) => item === kept || item.sequence > from || (reaction && followsReaction(item, reaction)) || !isSpoken(item));
}

/**
 * What Orchestrator V2 shows of a turn: all of the user's own turns, and of a
 * turn AO opened only the tell or digest its outcome sent the user, and what it
 * posted for them to see (a photo, a video, a page), even when it ended silent. The
 * orchestrator's own reply text in a wake never shows: what reaches the user
 * passes through its outcome. An approval, a question or a turn that failed on
 * the user's account still shows whole, less what its tell repeats of its reply.
 * One the user's message joined shows what it says from that message on; one only a reaction joined, just the words after it.
 * A reply tagged for the digest or as silent never shows, whoever opened its turn, nor does any tag.
 * A reply or tell that is only an ellipsis shows only as the whole answer in a turn the user wrote.
 * `answered`: the user answered a question while the turn ran, which the items may leave out.
 * `turnReplies`: all the turn said, when `items` are only part of it, so a tell reads the same wherever it is rebuilt.
 */
export function shownWakeItems(items: readonly ConversationItem[], outcome: Outcome | undefined, daemonTurns: ReadonlySet<string>, answered = false, facts?: TurnFacts, turnReplies: readonly ConversationItem[] = items): readonly ConversationItem[] {
	const hidden = hidesReply(items, daemonTurns, facts);
	const visible = items.filter((item) => !hidden(item) && !isPlaceholderTell(item)).map((item) => withWholeText(withoutTag(item), turnReplies));
	const said = visible.length === items.length && visible.every((item, index) => item === items[index]) ? items : visible;
	const turnId = items.find((item) => item.turnId)?.turnId;
	if (!turnId || !daemonTurns.has(turnId)) return said;
	const own = said.some(isYours) || Boolean(outcome && accountFailure(outcome));
	const reaction = said.find(isReaction);
	const answer = own ? fromUserSteer(withoutRepeatedQuestion(said, answered), items, outcome)
		: said.filter((item) => isOrchestratorMessage(item) || isSlackRecord(item) || isPosted(item) || (reaction && isSpoken(item) && followsReaction(item, reaction)));
	const replies = answer.flatMap((item) => (item.kind === "message" && item.role === "assistant" ? [oneSpaced(item.text)] : []));
	const shown = answer.flatMap((item) => tellBeyondReplies(item, replies) ?? []);
	return shown.length === items.length && shown.every((item, index) => item === items[index]) ? items : shown;
}

/**
 * What a turn planned, out of a list the agent keeps across turns.
 *
 * Claude re-sends its whole task list into every turn that touches it, so a new
 * prompt's list opens with the steps the last prompt already finished. Those are
 * the earlier turn's work, and its own plan shows them. Each turn keeps the rest:
 * the steps it added, and any it inherited unfinished. A turn that only re-sent
 * finished steps planned nothing of its own.
 *
 * Matched by count, not by text alone: prompts reuse step names ("Print the
 * file"), and each step the earlier turn finished accounts for one copy only, so
 * a later turn's own step of the same name stays. A step the daemon marks worked
 * stays too: this turn reopened and finished it again, which the final copies
 * alone cannot show.
 */
export function turnOwnPlan(plan: ConversationPlan, previous: ConversationPlan | undefined): ConversationPlan | undefined {
	if (!previous) return plan;
	const finishedBefore = new Map<string, number>();
	for (const step of previous.steps) {
		if (step.status === "completed") finishedBefore.set(step.text, (finishedBefore.get(step.text) ?? 0) + 1);
	}
	if (finishedBefore.size === 0) return plan;
	const steps = plan.steps.filter((step) => {
		const carried = step.status === "completed" ? finishedBefore.get(step.text) ?? 0 : 0;
		if (carried === 0) return true;
		// The carried copy either way; a reopened one still shows.
		finishedBefore.set(step.text, carried - 1);
		return Boolean(step.worked);
	});
	if (steps.length === plan.steps.length) return plan;
	return steps.length ? { ...plan, steps } : undefined;
}

/**
 * The plan each turn shows, by turn id, as the chat's groupByTurn derives it: in
 * the chat's order, a list kept across turns loses the steps earlier work
 * finished, work no turn holds included, and a copy no later turn holds is left
 * out. A turn with none of its items here ran before the loaded ones.
 */
export function ownTurnPlans({ items, turns }: Pick<ConversationSnapshot, "items" | "turns">): Map<string, ConversationPlan | undefined> {
	const spanning = new Set(turns.filter((turn) => turn.plan?.spansTurns && turn.plan.steps.length).map((turn) => turn.id));
	const firstSequence = new Map<string, number>();
	let lastSpanningSequence = -1;
	for (const item of items) {
		if (!item.turnId) continue;
		if (!firstSequence.has(item.turnId)) firstSequence.set(item.turnId, item.sequence);
		if (spanning.has(item.turnId)) lastSpanningSequence = Math.max(lastSpanningSequence, item.sequence);
	}
	const sources: { at: number; turnId?: string; plan: ConversationPlan }[] = turns.flatMap((turn) =>
		turn.plan?.steps.length ? [{ at: turn.anchorSequence ?? firstSequence.get(turn.id) ?? -1, turnId: turn.id, plan: turn.plan }] : []);
	for (const item of items) {
		if (item.turnId || item.kind !== "activity" || item.activityKind !== "plan" || !item.detail?.spansTurns) continue;
		if (item.detail.superseded && item.sequence >= lastSpanningSequence) continue;
		const plan = activityPlan(item);
		if (plan) sources.push({ at: item.sequence, plan });
	}
	sources.sort((a, b) => a.at - b.at);
	const last = sources.findLastIndex((source) => source.turnId !== undefined && source.plan.spansTurns);
	const own = new Map<string, ConversationPlan | undefined>();
	let previous: ConversationPlan | undefined;
	sources.forEach(({ turnId, plan }, index) => {
		if (turnId === undefined) {
			previous = plan;
		} else if (!plan.spansTurns) {
			own.set(turnId, plan);
		} else if (!plan.superseded || index < last) {
			own.set(turnId, turnOwnPlan(plan, previous));
			previous = plan;
		}
	});
	return own;
}

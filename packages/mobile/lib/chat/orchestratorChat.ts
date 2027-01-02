// What an orchestrator's chat shows once its machine runs Orchestrator V2.
// Pure (no React Native), so the rules are unit-tested.
//
// A V2 orchestrator is woken by its workers, reminders and routines. The daemon
// opens a turn for each wake with a prompt the user never wrote, and the
// orchestrator's reply to it is for its own bookkeeping. What it decided to tell
// the user arrives as one `orchestrator_message` activity on that turn: a tell
// (a message, whose opening is also its notification) or a digest (a few lines
// it held back). The chat shows the user's own turns whole, and of each wake turn only
// that message. A reply marked for the digest never shows.
import { automationOf, isRelayedMention } from "./automationMessages";
import { isPullRequestWatch } from "../../../shared/chat/pull-request-automation";
import { digestLines, isEmptyTell, isPlaceholderText, openQuestionAt, opensWithHiddenTag, withoutWakeTag } from "../../../shared/chat/wake-tags";
import { botReplyOf } from "./botMentions";
import { SLACK_NEEDED_EVENT, slackPlaceOf, type SlackSent, slackSentOf } from "../../../shared/chat/slack";
import { activityStepLabel } from "../../../shared/chat/activity-summary";
import { workingPhrase, type WorkingPhrase } from "../../../shared/orchestrator/working-phrase";
import { followsReaction, isReactionSteer } from "../../../shared/chat/reaction";
import { answeredQuestionRequestId, isHumanSteer as isSteeredByUser } from "./timelineModel";
import type { ControllerState, ConversationActivity, ConversationItem, ConversationMessage, ConversationTurn } from "./types";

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
	const items = Array.isArray(record.items) ? digestLines(record.items.map(text)).filter(Boolean) : [];
	const headline = text(record.text) || text(item.summary);
	if (!headline && items.length === 0) return undefined;
	const detail = text(record.detail);
	// Recorded before AO left out an ellipsis the reply opened with.
	if (detail && isPlaceholderText(headline)) return { kind: record.kind === "digest" ? "digest" : "tell", text: withoutWakeTag(`${headline}\n\n${detail}`), items };
	return { kind: record.kind === "digest" ? "digest" : "tell", text: withoutWakeTag(headline), ...(detail ? { detail } : {}), items };
}

/** Everything it says, as the bubbles show it. */
export function orchestratorMessageText({ text, detail, items }: OrchestratorMessage): string {
	return [text, items.map((line) => `- ${line.replace(/\n+/g, " ")}`).join("\n"), detail].filter(Boolean).join("\n\n");
}

const trimmedTells = new WeakMap<ConversationItem, ConversationItem>();

/** A message without the opening `replies` already say, or undefined when they say all of it. The same item each time, so its row holds still. */
function beyondReplies(item: ConversationItem, replies: readonly string[]): ConversationItem | undefined {
	const told = orchestratorMessageOf(item);
	if (!told || item.kind !== "activity") return item;
	const said = (part: string) => replies.some((reply) => reply.includes(squash(part)));
	if (![told.text.replace(/…$/, ""), ...told.items].every(said)) return item;
	const parts = told.detail?.split("\n\n") ?? [];
	const from = parts.findIndex((part) => !said(part));
	if (from < 0) return undefined;
	const rest = parts.slice(from).join("\n\n");
	const cached = trimmedTells.get(item);
	if (cached && orchestratorMessageOf(cached)?.text === rest) return cached;
	const trimmed: ConversationItem = { ...item, detail: { ...item.detail, orchestratorMessage: { kind: told.kind, text: rest } } };
	trimmedTells.set(item, trimmed);
	return trimmed;
}

/** What was recorded in the chat for the user: a tell, a digest or a mentioned orchestrator's answer. */
export function isOrchestratorMessage(item: ConversationItem): boolean {
	return orchestratorMessageOf(item) !== undefined || botReplyOf(item) !== undefined;
}

/** A message the orchestrator sent in Slack because the user asked. */
export function slackSentIn(item: ConversationItem): SlackSent | undefined {
	return item.kind === "activity" && item.detail?.event === "slack_sent" ? slackSentOf(item.detail.slackSent) : undefined;
}

/** A message the orchestrator sent in Slack, or could not send before Slack is set up. */
function isSlackRecord(item: ConversationItem): boolean {
	return slackSentIn(item) !== undefined || (item.kind === "activity" && item.detail?.event === SLACK_NEEDED_EVENT);
}

/** Where in Slack the user wrote this message or steer to the orchestrator's bot, if they did. */
function slackPlaceIn(item: ConversationItem): string | undefined {
	return slackPlaceOf(item.kind === "message" ? item : item.detail?.event === "steer" ? item.detail : {});
}

export function isFromSlack(item: ConversationItem): boolean {
	return slackPlaceIn(item) !== undefined;
}

const slackPlaceName = (place: string) => (place === "me" ? "a Slack direct message" : place ? `${place} in Slack` : "a Slack channel");

/** The line over a message or steer from Slack. */
export function fromSlackLabel(item: ConversationItem): string | undefined {
	const place = slackPlaceIn(item);
	return place === undefined ? undefined : `From ${slackPlaceName(place)} · answers go there too`;
}

/** The line under a question that was answered in Slack. */
export function answeredInSlackLabel({ inputResponse }: ConversationActivity): string | undefined {
	return inputResponse?.action === "accept" && inputResponse.slackPlace !== undefined ? `Answered from ${slackPlaceName(inputResponse.slackPlace)}` : undefined;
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

/** Nothing has been said or asked in the chat yet beyond the note that asks for its hello. */
export function onlyGreetingNote(items: readonly ConversationItem[]): boolean {
	return items.every((item) => item.kind === "message" ? isGreetingNote(item) : item.activityKind !== "user_input" && item.activityKind !== "approval");
}

/** An empty chat whose orchestrator is still on its way: its agent is starting, or its hello is being written. */
export function isSettingUp(controller: ControllerState, turns: readonly ConversationTurn[]): boolean {
	return controller === "connecting" || turns.some((turn) => turn.state === "running" || turn.state === "queued");
}

/** AO Cloud sends pull request feedback as GitHub; it reads as it is. */
const CLOUD_PULL_REQUEST_SENDER = "GitHub";

/** A reply the orchestrator tagged for the digest or as silent. The daemon digests, tells or logs it, so the chat never shows it. */
export function isDigestReply(item: ConversationItem): boolean {
	return item.kind === "message" && item.role === "assistant" && opensWithHiddenTag(item.text, item.streaming);
}

/** A reply that is only an ellipsis: how an agent ends a turn nobody waits on, or what it writes before its reply. */
const isPlaceholderReply = (item: ConversationItem) =>
	item.kind === "message" && item.role === "assistant" && isPlaceholderText(item.text, item.streaming);

/** A tell recorded from such a reply, before the daemon learned to leave one out. */
function isPlaceholderTell(item: ConversationItem): boolean {
	const told = orchestratorMessageOf(item);
	if (!told || item.kind !== "activity") return false;
	const recorded = item.detail?.orchestratorMessage as { text?: unknown; detail?: unknown; items?: unknown } | undefined;
	if (told.kind === "digest" && Array.isArray(recorded?.items) && recorded.items.length > 0) return told.items.length === 0;
	return isEmptyTell([text(recorded?.text) || told.text, text(recorded?.detail)].filter(Boolean).join("\n\n"));
}

const untagged = new WeakMap<ConversationItem, ConversationItem>();

function withoutTag(item: ConversationItem): ConversationItem {
	if (item.kind !== "message" || item.role !== "assistant") return item;
	const text = withoutWakeTag(item.text);
	if (text === item.text) return item;
	const shown = untagged.get(item) ?? { ...item, text };
	untagged.set(item, shown);
	return shown;
}

/** A pull request event, or another action AO sends as itself: it reads as what it is, never as a wake. */
function isSentAutomation(item: ConversationItem): boolean {
	return item.kind === "message" && item.origin === "automation" && automationOf(item) !== null && !isPullRequestWatch(automationOf(item));
}

/** A prompt AO wrote to open a turn: a wake, a batch of worker reports, a worker's message. */
export function isDaemonLead(item: ConversationItem | undefined): boolean {
	if (item?.kind !== "message" || item.role !== "user") return false;
	if (isUserWritten(item) || isGreetingNote(item) || isRelayedMention(item) || item.continuation) return false;
	if (item.senderLabel === CLOUD_PULL_REQUEST_SENDER || isSentAutomation(item)) return false;
	return item.origin === "daemon" || item.origin === "automation";
}

const SUBAGENT_NOTE = "The user doesn't see this message or your subagents.";
export const WORK_STEPS: ReadonlySet<string> = new Set(["command", "file_change", "mcp_tool", "ao_action", "approval", "user_input"]);

/** Only a wake the daemon tracks carries a key, and its answer reaches the chat as a message of its own. */
const WAKE_KEY = /^Why you woke: .*\nWake key: /;

/** AO's message bringing an orchestrator its subagents' results (the daemon's SubagentNote) in a turn no wake owns, so nothing tells its reply. */
function isSubagentResults(item: ConversationItem): boolean {
	return item.kind === "message" && item.role === "user" && item.origin === "automation" && item.text.includes(SUBAGENT_NOTE) && !WAKE_KEY.test(item.text);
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

/** The items where a turn crosses a V1/V2 line, so its rows on each side draw in their own version. */
export function orchestratorEraSeams(items: readonly ConversationItem[], eras: readonly boolean[]): Set<string> {
	const seams = new Set<string>();
	const last = new Map<string, boolean>();
	items.forEach((item, index) => {
		if (!item.turnId) return;
		const before = last.get(item.turnId);
		if (before !== undefined && before !== eras[index]) seams.add(item.id);
		last.set(item.turnId, eras[index]!);
	});
	return seams;
}

/** The turn failed on the user's account (a usage limit, a sign-in): the user has to see it. */
export function accountFailure(turn: ConversationTurn | undefined): boolean {
	return turn?.state === "failed" && Boolean(turn.usageLimit || turn.failureCode === "auth_required");
}

/** Something in the turn is the user's: their message, their steer, or a decision waiting on them. */
function isYours(item: ConversationItem): boolean {
	if (isUserWritten(item)) return true;
	if (item.kind !== "activity") return false;
	if (item.activityKind === "approval" || item.activityKind === "user_input") return true;
	return item.activityKind === "system" && item.detail?.event === "steer" && !isReactionSteer(item.detail) && !item.detail.senderSessionId;
}

/** A message the user wrote into a running turn, not a reaction or another sender's. */
export const isHumanSteer = (item: ConversationItem) => isSteeredByUser(item) && item.kind === "activity" && !isReactionSteer(item.detail);

const isReaction = (item: ConversationItem): item is ConversationActivity => isSteeredByUser(item) && item.kind === "activity" && isReactionSteer(item.detail);

const isSpoken = (item: ConversationItem) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "";

/** What each wake said before the user joined it, unless a message of theirs did and it ended with nothing said after: then its last words stay. */
function saidBeforeJoining(items: readonly ConversationItem[], daemonTurns: ReadonlySet<string>, turnById: ReadonlyMap<string, ConversationTurn>): ReadonlySet<ConversationItem> {
	const joined = new Map<string, { by: ConversationItem; before: ConversationItem[]; answered: boolean; messaged: boolean }>();
	const yours = new Set<string>();
	for (const item of items) {
		if (!item.turnId || !daemonTurns.has(item.turnId)) continue;
		// An answer given once the turn was already theirs, as after its own question, changes nothing.
		if (!joined.has(item.turnId) && isHumanSteer(item) && !(yours.has(item.turnId) && answeredQuestionRequestId(item))) joined.set(item.turnId, { by: item, before: [], answered: false, messaged: false });
		if (isYours(item)) yours.add(item.turnId);
	}
	const hidden = new Set<ConversationItem>();
	if (!joined.size) return hidden;
	const reached = new Set<string>();
	const reactions = items.filter(isReaction);
	const reacted = (item: ConversationItem) => reactions.some((reaction) => reaction.turnId === item.turnId && followsReaction(item, reaction));
	for (const item of items) {
		const turn = item.turnId ? joined.get(item.turnId) : undefined;
		if (!turn) continue;
		if (isHumanSteer(item)) {
			if (item === turn.by) reached.add(item.turnId!);
			turn.messaged ||= !answeredQuestionRequestId(item);
		} else if (reached.has(item.turnId!) || reacted(item)) turn.answered ||= (isSpoken(item) && !isDigestReply(item) && !isPlaceholderReply(item)) || (isOrchestratorMessage(item) && !isPlaceholderTell(item));
		else if (isSpoken(item)) turn.before.push(item);
	}
	for (const [turnId, { before, answered, messaged }] of joined) {
		const ended = !["queued", "running"].includes(turnById.get(turnId)?.state ?? "running");
		const kept = ended && messaged && !answered ? before.findLast((item) => !isDigestReply(item) && !isPlaceholderReply(item)) : undefined;
		for (const item of before) if (item !== kept) hidden.add(item);
	}
	return hidden;
}

/**
 * The chat as an Orchestrator V2 orchestrator's: in its stretches, the user's
 * own turns (without the prompts AO delivered on their side) and, of each turn
 * AO opened, only its tell or digest. Elsewhere the chat is unchanged.
 * `recorded` is the whole conversation: an answer drawn only under its question
 * is not in `items`, and still makes its turn one the user spoke in.
 */
export function orchestratorV2Items(items: readonly ConversationItem[], turns: readonly ConversationTurn[], tailV2 = true, recorded: readonly ConversationItem[] = items): ConversationItem[] {
	const eras = orchestratorEras(items, tailV2);
	const turnById = new Map(turns.map((turn) => [turn.id, turn]));
	// Read before anything is dropped: a hidden prompt would make a wake read as the user's.
	const daemonTurns = new Set<string>();
	const yourTurns = new Set(turns.filter((turn) => turn.hasHumanPrompt).map((turn) => turn.id));
	const seen = new Set<string>();
	const unread = new Set<string>();
	const replies = new Map<string, string[]>();
	const results = new Set<string>();
	const lastStep = new Map<string, number>();
	const lastReply = new Map<string, number>();
	// What a wake wrote after a question card the user had not answered repeats it; the daemon tells what is new in it.
	const asked = new Map<string, number>();
	for (const item of recorded) {
		const at = item.turnId ? openQuestionAt([item]) : undefined;
		if (at !== undefined) asked.set(item.turnId!, Math.max(at, asked.get(item.turnId!) ?? -1));
	}
	for (const item of recorded) {
		if (item.turnId && (isHumanSteer(item) || (item.kind === "activity" && item.detail?.event === "steer" && item.detail.authoredByUser && !isReactionSteer(item.detail)))) asked.delete(item.turnId);
	}
	for (const item of items) {
		if (!item.turnId) continue;
		if (!seen.has(item.turnId)) {
			seen.add(item.turnId);
			// Its prompt can be on a page not loaded yet: the turn says who opened it.
			const promptLoaded = item.kind === "message" && item.role === "user";
			if (promptLoaded ? isDaemonLead(item) : turnById.get(item.turnId)?.hasEventPrompt && !turnById.get(item.turnId)?.userPrompted) daemonTurns.add(item.turnId);
			if (promptLoaded && isSubagentResults(item)) results.add(item.turnId);
			if (!promptLoaded) unread.add(item.turnId);
		} else if (unread.has(item.turnId) && item.kind === "message" && item.role === "user") {
			unread.delete(item.turnId);
			if (!isDaemonLead(item)) daemonTurns.delete(item.turnId);
			if (isSubagentResults(item)) results.add(item.turnId);
		}
		if (item.kind === "message" && item.role === "assistant" && !isDigestReply(item) && !isPlaceholderReply(item) && item.text.trim()) lastReply.set(item.turnId, Math.max(item.sequence, lastReply.get(item.turnId) ?? -1));
	}
	for (const item of recorded) if (item.turnId && isYours(item)) yourTurns.add(item.turnId);
	for (const item of results.size ? recorded : []) {
		if (item.turnId && item.kind === "activity" && WORK_STEPS.has(item.activityKind)) lastStep.set(item.turnId, Math.max(item.sequence, lastStep.get(item.turnId) ?? -1));
	}
	// A completed subagent result that ends with an answer after its last step shows as the user's own turns do: nothing else tells it.
	for (const turnId of results) {
		if (turnById.get(turnId)?.state === "completed" && (lastReply.get(turnId) ?? -1) > (lastStep.get(turnId) ?? -1)) daemonTurns.delete(turnId);
	}
	const reactions = recorded.filter(isReaction);
	const reacted = (item: ConversationItem, from = -1) => reactions.some((reaction) => reaction.turnId === item.turnId && reaction.sequence > from && followsReaction(item, reaction));
	const repeatsQuestion = (item: ConversationItem) => {
		const from = item.turnId && daemonTurns.has(item.turnId) ? asked.get(item.turnId) : undefined;
		return from !== undefined && item.kind === "message" && item.role === "assistant" && item.sequence > from && !reacted(item, from);
	};
	const wakeOnly = (turnId: string | undefined) => Boolean(turnId && daemonTurns.has(turnId) && !yourTurns.has(turnId) && !accountFailure(turnById.get(turnId)));
	const writtenTurns = new Set(items.flatMap((item) => (isUserWritten(item) && item.turnId && !daemonTurns.has(item.turnId) ? [item.turnId] : [])));
	for (const turn of turns) if ((turn.hasHumanPrompt || turn.userPrompted) && !daemonTurns.has(turn.id)) writtenTurns.add(turn.id);
	const lastSaid = new Map(lastReply);
	for (const item of items) if (item.turnId && isOrchestratorMessage(item) && !isPlaceholderTell(item)) lastSaid.set(item.turnId, Math.max(item.sequence, lastSaid.get(item.turnId) ?? -1));
	const open = new Set(turns.filter((turn) => turn.state === "running" || turn.state === "queued" || turn.savedOpen).map((turn) => turn.id));
	// In a turn the user wrote, a placeholder is their answer only once the turn ended with nothing said after it.
	const isLeftOut = (item: ConversationItem) => item.kind === "message" && item.turnId !== undefined && isPlaceholderReply(item) &&
		(item.streaming || open.has(item.turnId) || !writtenTurns.has(item.turnId) || (lastSaid.get(item.turnId) ?? -1) > item.sequence);
	const beforeYou = saidBeforeJoining(recorded, daemonTurns, turnById);
	for (const item of items) {
		if (item.turnId && item.kind === "message" && item.role === "assistant" && !isDigestReply(item) && !beforeYou.has(item) && !repeatsQuestion(item) && !(wakeOnly(item.turnId) && !reacted(item))) replies.set(item.turnId, [...(replies.get(item.turnId) ?? []), squash(withoutWakeTag(item.text))]);
	}
	// A wake shown whole shows its replies, and its tell is usually the last of them again.
	const unsaid = (item: ConversationItem) => item.turnId && daemonTurns.has(item.turnId) ? beyondReplies(item, replies.get(item.turnId) ?? []) : item;
	const shown = items.filter((item, index) => {
		// The context reset the move made is folded into its line (it sits just before it).
		const next = items[index + 1];
		if (next && orchestratorEraMarker(next) === "v2" && item.kind === "activity" && item.detail?.event === "context.reset") return false;
		if (!eras[index]) return true;
		if (item.kind === "message" && item.role === "user" && !isUserWritten(item) && !isSentAutomation(item) && !isRelayedMention(item)) return false;
		if (isDigestReply(item) || isPlaceholderTell(item) || beforeYou.has(item)) return false;
		if (isLeftOut(item)) return false;
		if (wakeOnly(item.turnId) && !isOrchestratorMessage(item) && !isSlackRecord(item)) return isSpoken(item) && reacted(item);
		return !repeatsQuestion(item) && unsaid(item) !== undefined;
	});
	// A wake that failed on the account before any work has nothing but its hidden
	// prompt. A blank reply, which draws nothing, keeps the turn for its failure.
	const drawn = new Set(shown.map((item) => item.turnId));
	const kept = new Set(shown);
	const list = items.flatMap((item, index): ConversationItem[] => {
		if (kept.has(item)) return [eras[index] ? withoutTag(unsaid(item) ?? item) : item];
		if (!eras[index] || item.kind !== "message" || !item.turnId || drawn.has(item.turnId)) return [];
		if (!daemonTurns.has(item.turnId) || !accountFailure(turnById.get(item.turnId))) return [];
		drawn.add(item.turnId);
		return [blankReply(item)];
	});
	// The user waits for the reply to an answer from the moment the agent has it, so its running turn says it is working.
	const given = new Set(items);
	for (const item of tailV2 ? recorded : []) {
		if (!item.turnId || drawn.has(item.turnId) || given.has(item) || turnById.get(item.turnId)?.state !== "running" || !isYours(item) || !answeredQuestionRequestId(item)) continue;
		drawn.add(item.turnId);
		list.push(blankReply(item));
	}
	return list;
}

function blankReply({ id, turnId, sequence, revision, createdAt }: ConversationItem): ConversationMessage {
	return { kind: "message", id, turnId, sequence, revision, role: "assistant", origin: "provider", text: "", streaming: false, createdAt };
}

/** A turn that is only the orchestrator's message: drawn as that message, without the turn's status and actions. */
export function isBareOrchestratorTurn(items: readonly ConversationItem[]): boolean {
	return items.length > 0 && items.every((item) => isOrchestratorMessage(item) || isSlackRecord(item));
}

/**
 * Whether an orchestrator's chat draws an item. Like the desktop's bubbles, it
 * shows what is said (replies, steers, questions, errors and notices) and what
 * waits on the user, never the steps of the work: its face says what it is
 * doing instead. A compaction under way is said there too.
 */
export function saidInOrchestratorChat(item: ConversationItem): boolean {
	if (item.kind === "message") return item.role === "user" || item.text.trim() !== "";
	if (item.activityKind === "error" || item.activityKind === "user_input") return true;
	if (item.activityKind === "approval") return item.status === "pending";
	// The workers it started; one a routine runs in is hidden everywhere.
	if (item.activityKind === "ao_action") return item.detail?.routine !== true;
	if (item.activityKind === "plan") return false;
	return item.detail?.event !== undefined && !compactionUnderWay(item);
}

export type StartedWorker = { sessionId: string; projectId?: string; name?: string; harness?: string };

/** The worker a recorded spawn started, for its card; a subagent and a routine's hidden worker have none. */
export function startedWorkerOf(item: ConversationItem): StartedWorker | undefined {
	if (item.kind !== "activity" || item.activityKind !== "ao_action" || item.status !== "completed") return undefined;
	const { action, targetSessionId, subagent, routine, displayName, harness } = (item.detail ?? {}) as Record<string, unknown>;
	const sessionId = text(targetSessionId);
	if (action !== "session.spawned" || !sessionId || subagent === true || routine === true) return undefined;
	return { sessionId, name: text(displayName) || undefined, harness: text(harness) || undefined };
}

function compactionUnderWay(item: ConversationItem): boolean {
	return item.kind === "activity" && item.detail?.event === "compaction" && item.status === "running";
}

const WORKING_WORDS: Record<WorkingPhrase, string> = {
	thinking: "Thinking",
	reading: "Reading the code",
	searching: "Looking for it",
	editing: "Making the change",
	checking: "Checking that it works",
	installing: "Setting things up",
	saving: "Saving the work",
	openingPr: "Opening a pull request",
	web: "Looking it up online",
	waiting: "Waiting for the session",
	working: "Working on it",
	you: "Waiting on you",
};

/** What an orchestrator says it is doing beside its face, and whether it only waits, so the face rests. */
export function orchestratorWorkingWords(items: readonly ConversationItem[], { step, blocked, writing }: { step?: ConversationActivity; blocked: boolean; writing: boolean }): { text: string; resting: boolean } {
	if (items.some(compactionUnderWay)) return { text: "Compacting conversation", resting: false };
	const label = step ? activityStepLabel(step) : undefined;
	const phrase = blocked ? "you" : workingPhrase(step ? { kind: step.activityKind, icon: label?.icon, verb: label?.verb } : undefined, writing ? undefined : "Thinking") ?? "working";
	return { text: WORKING_WORDS[phrase], resting: phrase === "waiting" || phrase === "you" };
}

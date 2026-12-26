// What an orchestrator's chat shows once its machine runs Orchestrator V2.
// Pure (no React Native), so the rules are unit-tested.
//
// A V2 orchestrator is woken by its workers, reminders and routines. The daemon
// opens a turn for each wake with a prompt the user never wrote, and the
// orchestrator's reply to it is for its own bookkeeping. What it decided to tell
// the user arrives as one `orchestrator_message` activity on that turn: a tell
// (a short message, more under "Show more") or a digest (a few lines it held
// back). The chat shows the user's own turns whole, and of each wake turn only
// that message. A reply marked for the digest never shows.
import { botReplyOf } from "./botMentions";
import { activityStepLabel } from "../../../shared/chat/activity-summary";
import { workingPhrase, type WorkingPhrase } from "../../../shared/orchestrator/working-phrase";
import type { ControllerState, ConversationActivity, ConversationItem, ConversationTurn } from "./types";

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

/** What was recorded in the chat for the user: a tell, a digest or a mentioned orchestrator's answer. */
export function isOrchestratorMessage(item: ConversationItem): boolean {
	return orchestratorMessageOf(item) !== undefined || botReplyOf(item) !== undefined;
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

const DIGEST_MARKER = "[digest]";

/**
 * A reply the orchestrator marked for the digest (the daemon's DigestMarker, in
 * any case, inside any Markdown marks). The daemon digests or drops it, so the
 * chat never shows it; while it streams, a start that may become the marker counts.
 */
export function isDigestReply(item: ConversationItem): boolean {
	if (item.kind !== "message" || item.role !== "assistant") return false;
	const lead = item.text.replace(/^[\s*_>#~`-]+/, "").slice(0, DIGEST_MARKER.length).toLowerCase();
	return lead === DIGEST_MARKER || (item.streaming && lead !== "" && DIGEST_MARKER.startsWith(lead));
}

/** A prompt AO wrote to open a turn: a wake, a batch of worker reports, a worker's message. */
export function isDaemonLead(item: ConversationItem | undefined): boolean {
	if (item?.kind !== "message" || item.role !== "user") return false;
	if (isUserWritten(item) || isGreetingNote(item) || item.continuation) return false;
	if (item.senderLabel === CLOUD_PULL_REQUEST_SENDER) return false;
	return item.origin === "daemon" || item.origin === "automation";
}

const SUBAGENT_NOTE = "The user doesn't see this message or your subagents.";
const WORK_STEPS: ReadonlySet<string> = new Set(["command", "file_change", "mcp_tool", "ao_action", "approval", "user_input"]);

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
	return isUserSteer(item);
}

function isUserSteer(item: ConversationItem): boolean {
	return item.kind === "activity" && item.activityKind === "system" && item.detail?.event === "steer" && !item.detail.senderSessionId;
}

function isFinishedWake(item: ConversationItem): boolean {
	return item.kind === "activity" && item.activityKind === "mcp_tool" && item.status === "completed" && /\bfinish_wake\b/.test(item.summary);
}

/**
 * The chat as an Orchestrator V2 orchestrator's: in its stretches, the user's
 * own turns (without the prompts AO delivered on their side) and, of each turn
 * AO opened, only its tell or digest. Elsewhere the chat is unchanged.
 */
export function orchestratorV2Items(items: readonly ConversationItem[], turns: readonly ConversationTurn[], tailV2 = true, steps: readonly ConversationItem[] = items): ConversationItem[] {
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
	// finish_wake already says all the user hears of a wake, so what follows it, which Claude Code asks for when a turn
	// ends without text, is left out. In a wake the user's message joined it can be their answer.
	const finished = new Map<string, number>();
	for (const item of steps) {
		if (item.turnId && isFinishedWake(item)) finished.set(item.turnId, item.sequence);
	}
	for (const item of items) {
		if (item.turnId && isUserSteer(item)) finished.delete(item.turnId);
	}
	const afterFinish = (item: ConversationItem) => item.kind === "message" && item.role === "assistant" && item.sequence > (finished.get(item.turnId ?? "") ?? Infinity);
	for (const item of items) {
		if (!item.turnId) continue;
		if (!seen.has(item.turnId)) {
			seen.add(item.turnId);
			// Its prompt can be on a page not loaded yet: the turn says who opened it.
			const promptLoaded = item.kind === "message" && item.role === "user";
			if (promptLoaded ? isDaemonLead(item) : turnById.get(item.turnId)?.hasEventPrompt) daemonTurns.add(item.turnId);
			if (promptLoaded && isSubagentResults(item)) results.add(item.turnId);
			if (!promptLoaded) unread.add(item.turnId);
		} else if (unread.has(item.turnId) && item.kind === "message" && item.role === "user") {
			unread.delete(item.turnId);
			if (!isDaemonLead(item)) daemonTurns.delete(item.turnId);
			if (isSubagentResults(item)) results.add(item.turnId);
		}
		if (isYours(item)) yourTurns.add(item.turnId);
		if (item.kind === "message" && item.role === "assistant" && !isDigestReply(item) && !afterFinish(item)) replies.set(item.turnId, [...(replies.get(item.turnId) ?? []), squash(item.text)]);
		if (item.kind === "message" && item.role === "assistant" && !isDigestReply(item) && item.text.trim()) lastReply.set(item.turnId, Math.max(item.sequence, lastReply.get(item.turnId) ?? -1));
	}
	for (const item of results.size ? steps : []) {
		if (item.turnId && item.kind === "activity" && WORK_STEPS.has(item.activityKind)) lastStep.set(item.turnId, Math.max(item.sequence, lastStep.get(item.turnId) ?? -1));
	}
	// A completed subagent result that ends with an answer after its last step shows as the user's own turns do: nothing else tells it.
	for (const turnId of results) {
		if (turnById.get(turnId)?.state === "completed" && (lastReply.get(turnId) ?? -1) > (lastStep.get(turnId) ?? -1)) daemonTurns.delete(turnId);
	}
	// A wake shown whole shows its replies, and its tell is usually the last of them again.
	const repeatsReply = (item: ConversationItem) => {
		const told = orchestratorMessageOf(item);
		const said = (item.turnId ? replies.get(item.turnId) : undefined) ?? [];
		if (!told) return false;
		// Routine results it passes on are in no reply, so they keep it.
		return [told.text, told.detail, ...told.items].every((part) => !part || said.some((reply) => reply.includes(squash(part))));
	};
	const shown = items.filter((item, index) => {
		// The context reset the move made is folded into its line (it sits just before it).
		const next = items[index + 1];
		if (next && orchestratorEraMarker(next) === "v2" && item.kind === "activity" && item.detail?.event === "context.reset") return false;
		if (!eras[index]) return true;
		if (item.kind === "message" && item.role === "user" && !isUserWritten(item)) return false;
		if (isDigestReply(item)) return false;
		const turnId = item.turnId;
		if (turnId && daemonTurns.has(turnId) && !yourTurns.has(turnId) && !accountFailure(turnById.get(turnId))) return isOrchestratorMessage(item);
		if (turnId && daemonTurns.has(turnId) && (afterFinish(item) || repeatsReply(item))) return false;
		return true;
	});
	// A wake that failed on the account before any work has nothing but its hidden
	// prompt. A blank reply, which draws nothing, keeps the turn for its failure.
	const drawn = new Set(shown.map((item) => item.turnId));
	const kept = new Set(shown);
	const list = items.flatMap((item, index): ConversationItem[] => {
		if (kept.has(item)) return [item];
		if (!eras[index] || item.kind !== "message" || !item.turnId || drawn.has(item.turnId)) return [];
		if (!daemonTurns.has(item.turnId) || !accountFailure(turnById.get(item.turnId))) return [];
		drawn.add(item.turnId);
		return [{ kind: "message", id: item.id, turnId: item.turnId, sequence: item.sequence, revision: item.revision, role: "assistant", origin: "provider", text: "", streaming: false, createdAt: item.createdAt }];
	});
	return list.length === shown.length ? shown : list;
}

/** A turn that is only the orchestrator's message: drawn as that message, without the turn's status and actions. */
export function isBareOrchestratorTurn(items: readonly ConversationItem[]): boolean {
	return items.length > 0 && items.every(isOrchestratorMessage);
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

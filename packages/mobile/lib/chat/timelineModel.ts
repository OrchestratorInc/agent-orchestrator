import { reactionOf } from "./messageReactions";
import { botReplyOf, replacedBotNotices } from "./botMentions";
import type {
	ActivityDetail,
	ConversationActivity,
	ConversationItem,
	ConversationMessage,
	ConversationSnapshot,
	ConversationPlan,
	ConversationTurn,
} from "./types";
import { samePullRequest, type PullRequestRef } from "../../../shared/chat/pull-request-automation";
import { pullRequestFeedbackOf } from "./automationMessages";
import { isOrchestratorPlumbing } from "../../../shared/chat/activity-step";
import { indexSplitReplies } from "../../../shared/chat/split-replies";
import { summarizeRun } from "../../../shared/chat/activity-summary";
import { summarizeAOActions } from "./aoActions";

export type ConversationGroup = {
	key: string;
	turnId?: string;
	anchor: number;
	replyStart?: number;
	items: ConversationItem[];
	turn?: ConversationTurn;
	/** The turn's plan when this turn should show it; see attachCurrentPlans. */
	plan?: ConversationPlan;
	/** The group opens at a steer, not at the turn's prompt (see splitAtSteers). */
	continuesTurn?: boolean;
	/**
	 * False on the part of a turn a later steer cut off: its `turn` is a settled
	 * view of just that stretch, and the turn's actions, diff and plan draw under
	 * the last part. Unset on groups that are not a turn.
	 */
	endsTurn?: boolean;
	/**
	 * The daemon's record of the turn, which `turn` only presents: a part a later
	 * steer cut off reads as settled while the real turn may still run, and its
	 * rows' statuses follow the real one (settledTurnItems).
	 */
	sourceTurn?: ConversationTurn;
};

export type ActivityNode = {
	activity: ConversationActivity;
	children: ActivityNode[];
};

export type ConversationTimelineRenderPlan =
	| { kind: "empty"; groups: [] }
	| { kind: "list"; groups: ConversationGroup[] };

export type QueuedConversationMessage = { turnId: string; message: ConversationMessage };

/** Queued turns, except a starting session's opening brief, which reads as sent. */
function queuedTurnIds(snapshot: ConversationSnapshot, openingTurnId?: string): Set<string> {
	const ids = new Set(snapshot.turns.filter((turn) => turn.state === "queued").map((turn) => turn.id));
	if (openingTurnId) ids.delete(openingTurnId);
	return ids;
}

/**
 * Queued prompts stay next to the composer until they are actually dispatched.
 * `openingTurnId` names a starting session's brief: it sits in the timeline
 * above the setup checklist instead, as on the desktop.
 */
export function queuedConversationMessages(snapshot: ConversationSnapshot, openingTurnId?: string): QueuedConversationMessage[] {
	const queued = queuedTurnIds(snapshot, openingTurnId);
	for (const turn of snapshot.turns) if (turn.steering) queued.delete(turn.id);
	return snapshot.items.flatMap((item) =>
		item.kind === "message" &&
		item.role === "user" &&
		item.origin === "human" &&
		item.turnId &&
		queued.has(item.turnId) &&
		!reactionOf(item)
			? [{ turnId: item.turnId, message: item }]
			: [],
	);
}

const INPUT_ANSWER_PREFIX = "input-answer:";

/** The request id of the question a message or steer answers, when the daemon sent it as that answer. */
export function answeredQuestionRequestId(item: ConversationItem): string | undefined {
	const clientMessageId = item.kind === "message"
		? item.role === "user" ? item.clientMessageId : undefined
		: isSteerItem(item) ? item.detail?.clientMessageId : undefined;
	if (!clientMessageId?.startsWith(INPUT_ANSWER_PREFIX)) return undefined;
	return clientMessageId.slice(INPUT_ANSWER_PREFIX.length).replace(/^retry:\d+:/, "");
}

/** Request ids of the questions whose answer still waits in the queue behind the running turn. */
export function queuedAnswerRequestIds(snapshot: ConversationSnapshot, openingTurnId?: string): Set<string> {
	return new Set(queuedConversationMessages(snapshot, openingTurnId).flatMap(({ message }) => answeredQuestionRequestId(message) ?? []));
}

/**
 * Keep conversation signal while removing provider telemetry/noise. A queued
 * turn's PR review comments and failing CI stay: they draw as the PR's line
 * that says it goes "after this turn", as on the desktop.
 */
export function readableConversationItems(snapshot: ConversationSnapshot, openingTurnId?: string, botReplies = false): ConversationItem[] {
	const replaced = botReplies ? replacedBotNotices(snapshot.items) : undefined;
	const plannedTurns = new Set(snapshot.turns.filter((turn) => turn.plan?.steps.length).map((turn) => turn.id));
	const queued = queuedTurnIds(snapshot, openingTurnId);
	const askingTurns = new Set(snapshot.items.flatMap((item) => item.kind === "activity" && item.activityKind === "user_input" && item.status === "pending" ? [item.turnId ?? ""] : []));
	// A delivered answer reads under its question, once; one that failed, was cancelled or was edited in the queue keeps its own row.
	const questions = new Set(snapshot.items.flatMap((item) => (item.kind === "activity" && item.activityKind === "user_input" && item.requestId ? [item.requestId] : [])));
	const undelivered = new Set(snapshot.turns.filter((turn) => turn.state === "failed" || turn.state === "cancelled").map((turn) => turn.id));
	const edited = new Set(snapshot.items.flatMap((item) => ((item.kind === "message" ? item.revision > 0 : item.detail?.answerEdited) ? answeredQuestionRequestId(item) ?? [] : [])));
	const shownUnderQuestion = (item: ConversationItem) => {
		const answers = answeredQuestionRequestId(item);
		return Boolean(answers && questions.has(answers) && !edited.has(answers) && !(item.turnId && undelivered.has(item.turnId)));
	};
	const readable = snapshot.items.filter((item) => !item.turnId || !queued.has(item.turnId) || pullRequestFeedbackOf(item) !== undefined || (botReplies && botReplyOf(item) !== undefined)).filter((item) => !shownUnderQuestion(item)).filter((item) => item.kind === "message" || (
		item.activityKind !== "usage" &&
		item.activityKind !== "reasoning" &&
		// Claude reports the same question as a tool call too; the pending question is it.
		!(item.activityKind === "mcp_tool" && item.detail?.providerToolName === "AskUserQuestion" && (item.status === "pending" || item.status === "running") && askingTurns.has(item.turnId ?? "")) &&
		// The model picker already names the model that answered.
		item.detail?.event !== "model.rerouted" &&
		// Without its bubble, a mentioned bot's progress would read as stuck.
		!(replaced ? replaced.has(item.id) : botReplyOf(item)?.status === "working") &&
		!(item.activityKind === "plan" && item.turnId && plannedTurns.has(item.turnId)) &&
		// An older copy of a list that spans turns; a later turn or run carries it.
		!(item.activityKind === "plan" && item.detail?.superseded) &&
		// The agent reading Orchestrator's own guides or `ao --help` is plumbing,
		// not work the reader asked for.
		!isOrchestratorPlumbing(item)
	));
	return placeCarried(readable, carriedTurns(snapshot));
}

type Carrier = { turnId: string; steer?: ConversationActivity };
const NO_CARRIED: ReadonlyMap<string, Carrier> = new Map();

/** Turns another turn answered, except where that turn's row is missing or would fold the message away. */
export function carriedTurns(snapshot: ConversationSnapshot): ReadonlyMap<string, Carrier> {
	const deliveries = snapshot.batchedDeliveries;
	if (!deliveries?.length) return NO_CARRIED;
	const turns = new Set(snapshot.turns.map((turn) => turn.id));
	const steers = new Map(deliveries.some((delivery) => delivery.steerActivityId)
		? snapshot.items.flatMap((item) => item.kind === "activity" && isHumanSteer(item) ? [[item.id, item] as const] : [])
		: []);
	const carried = new Map<string, Carrier>();
	for (const { turnId, deliveredWithTurnId, steerActivityId } of deliveries) {
		if (!turns.has(deliveredWithTurnId)) continue;
		const steer = steerActivityId ? steers.get(steerActivityId) : undefined;
		if (steerActivityId && steer?.turnId !== deliveredWithTurnId) continue;
		carried.set(turnId, { turnId: deliveredWithTurnId, steer });
	}
	return carried;
}

function placeCarried(items: ConversationItem[], carried: ReadonlyMap<string, Carrier>): ConversationItem[] {
	if (!carried.size) return items;
	const leads = new Map<string, ConversationItem>();
	for (const item of items) {
		if (item.kind === "message" && item.role === "user" && item.turnId && !leads.has(item.turnId)) leads.set(item.turnId, item);
	}
	const shown = new Set(items);
	const after = new Map<ConversationItem, ConversationItem[]>();
	const moved = new Set<ConversationItem>();
	for (const item of items) {
		const carrier = item.turnId ? carried.get(item.turnId) : undefined;
		const lead = carrier && (carrier.steer ?? leads.get(carrier.turnId));
		if (!lead || !shown.has(lead)) continue;
		moved.add(item);
		const block = after.get(lead);
		if (block) block.push(item);
		else after.set(lead, [item]);
	}
	for (const [lead, block] of after) {
		const sent = lead.kind === "activity" ? lead.detail?.providerInputSourceTurnIds : undefined;
		if (!sent) continue;
		const place = (item: ConversationItem) => {
			const index = sent.indexOf(item.turnId ?? "");
			return index < 0 ? sent.length : index;
		};
		block.sort((left, right) => place(left) - place(right));
	}
	return items.flatMap((item) => moved.has(item) ? [] : [item, ...(after.get(item) ?? [])]);
}

function drawnTurnId(item: ConversationItem, carried: ReadonlyMap<string, Carrier>): string | undefined {
	return item.turnId && (carried.get(item.turnId)?.turnId ?? item.turnId);
}

export function groupIndexOfTurn(groups: readonly ConversationGroup[], turnId: string): number {
	return groups.findIndex((group) => group.items.some((item) => item.turnId === turnId));
}

/**
 * A turn remains one readable exchange even when queued-message sequencing
 * interleaves it with the turn currently running. This is presentation grouping
 * over daemon-owned sequence/turn identities, never inferred lifecycle state.
 *
 * `seams` names the items an older page was joined above (see nextPageSeams).
 * Each one starts a row, grouped as it was before that page came, so the rows
 * a person was reading keep their keys and contents and the page's rows go
 * in above them as rows of their own.
 */
export function groupConversationByTurn(
	snapshot: ConversationSnapshot,
	items = readableConversationItems(snapshot),
	seams: ReadonlySet<string> = NO_SEAMS,
): ConversationGroup[] {
	const turns = new Map(snapshot.turns.map((turn) => [turn.id, turn]));
	const carried = carriedTurns(snapshot);
	const byTurn = new Map<string, ConversationGroup>();
	const groups: ConversationGroup[] = [];
	// A turn keeps the place of its first item, one that is not drawn too (a wake's hidden prompt).
	const firstSequence = new Map<string, number>();
	for (const item of snapshot.items) if (item.turnId && !firstSequence.has(item.turnId)) firstSequence.set(item.turnId, item.sequence);
	// A turn's rows above a seam, each with when the rows below it begin.
	const cutAt = new Map<ConversationGroup, string>();
	for (const item of items) {
		const seam = seams.has(item.id);
		const turnId = drawnTurnId(item, carried);
		if (!turnId) {
			const previous = groups.at(-1);
			if (previous && !previous.turnId && !seam) previous.items.push(item);
			else groups.push({ key: `loose-${item.sequence}`, anchor: item.sequence, items: [item] });
			continue;
		}
		const existing = byTurn.get(turnId);
		if (existing && !seam) existing.items.push(item);
		else {
			// The first loaded item can move backward when an older page arrives. The
			// durable turn identity cannot, so use it as the React/FlatList key and
			// preserve expanded rows and scroll measurements across pagination.
			const turn = turns.get(turnId);
			const group = { key: `turn-${turnId}`, turnId, anchor: existing?.anchor ?? turn?.anchorSequence ?? firstSequence.get(turnId) ?? item.sequence, items: [item], turn } satisfies ConversationGroup;
			if (existing) cutAt.set(existing, item.createdAt);
			byTurn.set(turnId, group);
			groups.push(group);
		}
	}
	// The turn's key stays with its newest rows, which were loaded first; rows a
	// page put above a seam are keyed by their own first item.
	for (const group of cutAt.keys()) group.key = `${group.key}@${group.items[0].id}`;
	groups.sort((left, right) => left.anchor - right.anchor);
	// The plan draws under the turn's last rows, below any seam.
	attachCurrentPlans(cutAt.size ? groups.filter((group) => !cutAt.has(group)) : groups);
	const parts = groupChildWork(groups, snapshot.hasMoreBefore).flatMap((group) => splitAtSteers(group, cutAt.get(group)));
	const replyStartFor = indexSplitReplies(snapshot.items);
	for (const part of parts) part.replyStart = replyStartFor(part.items);
	return mergeQueuedPullRequestFeedback(parts);
}

function childLaunchId({ turn, items }: ConversationGroup): string | undefined {
	const first = items[0];
	if (first.kind !== "activity" || first.detail?.childTurn !== true) return undefined;
	const id = first.detail.parentProviderItemId;
	if (!id || turn?.state !== "completed" || turn.hasHumanPrompt || turn.hasEventPrompt || turn.rolledBack) return undefined;
	if (turn.plan || turn.diff?.files.length || turn.artifacts?.length || turn.errorMessage || turn.usageLimit) return undefined;
	const onlySteps = items.every((item) => item.kind === "activity" && item.detail?.childTurn === true &&
		item.detail.parentProviderItemId === id && item.detail.event === undefined &&
		(item.activityKind === "command" || item.activityKind === "mcp_tool" || item.activityKind === "file_change"));
	return onlySteps ? id : undefined;
}

function groupChildWork(groups: ConversationGroup[], hasMoreBefore: boolean): ConversationGroup[] {
	const children = new Map<ConversationGroup, string>();
	for (const group of groups) {
		const id = childLaunchId(group);
		if (id) children.set(group, id);
	}
	if (!children.size) return groups;
	const launches = new Map<string, ConversationActivity | null>();
	for (const group of groups) {
		for (const item of group.items) {
			if (item.kind !== "activity" || item.activityKind !== "mcp_tool" || !item.providerItemId || item.detail?.childTurn) continue;
			launches.set(item.providerItemId, launches.has(item.providerItemId) ? null : item);
		}
	}
	const abovePage: ConversationGroup[] = [];
	const steps = new Map<ConversationItem, ConversationItem[]>();
	const remaining: ConversationGroup[] = [];
	for (const group of groups) {
		const id = children.get(group);
		const launch = id && launches.get(id);
		if (launch) {
			const work = steps.get(launch) ?? [];
			work.push(...group.items);
			steps.set(launch, work);
		} else if (id && hasMoreBefore && !launches.has(id)) {
			abovePage.push(group);
		} else {
			remaining.push(group);
		}
	}
	for (const group of remaining) {
		if (!group.items.some((item) => steps.has(item))) continue;
		group.items = group.items.flatMap((item) => {
			const work = steps.get(item);
			return work ? [item, ...work] : item;
		});
	}
	return [...abovePage, ...remaining];
}

const NO_SEAMS: ReadonlySet<string> = new Set();

/**
 * Where older pages joined the loaded items: the item that was first, and
 * each turn's first loaded item (`heads`).
 */
export type PageSeams = { first?: string; heads?: ReadonlySet<string>; seams: ReadonlySet<string> };

/**
 * The seams after the items change. When an older page lands, the item that
 * was first is now further down: it becomes a seam, where a row must start so
 * the rows below it keep their keys and contents (groupConversationByTurn).
 * Otherwise a page could join the oldest row, which renamed it (a loose run is
 * keyed by its first item) or moved its key onto the new rows (a turn whose
 * steer was still unloaded), and the list lost its place: Android showed a
 * blank screen until the next scroll. So is each turn's first loaded item
 * that the page put earlier items of the same turn above: turns interleaved
 * by queued messages can each be partly loaded, and the page's items would
 * join the rows below. Seams whose item left the list (another branch, a
 * fresh first page) are dropped. The same object while nothing changed.
 */
export function nextPageSeams(previous: PageSeams, items: readonly ConversationItem[], carried: ReadonlyMap<string, Carrier> = NO_CARRIED): PageSeams {
	const first = items[0]?.id;
	const heads = turnHeads(items, carried);
	if (first === previous.first) return sameIds(heads, previous.heads) ? previous : { ...previous, heads };
	const present = new Set(items.map((item) => item.id));
	const seams = new Set([...previous.seams].filter((id) => present.has(id)));
	if (previous.first !== undefined && present.has(previous.first)) seams.add(previous.first);
	for (const id of previous.heads ?? []) if (present.has(id) && !heads.has(id)) seams.add(id);
	return { first, heads, seams: sameIds(seams, previous.seams) ? previous.seams : seams };
}

/** The first item of each turn among the items. */
function turnHeads(items: readonly ConversationItem[], carried: ReadonlyMap<string, Carrier>): ReadonlySet<string> {
	const turns = new Set<string>();
	const heads = new Set<string>();
	for (const item of items) {
		const turnId = drawnTurnId(item, carried);
		if (!turnId || turns.has(turnId)) continue;
		turns.add(turnId);
		heads.add(item.id);
	}
	return heads;
}

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string> | undefined): boolean {
	return right !== undefined && left.size === right.size && [...left].every((id) => right.has(id));
}

/**
 * The newest group that is not a queued turn: where the conversation's live
 * edge is. The only queued turns the timeline draws are PR feedback waiting
 * behind the running turn ("after this turn"), and they sort after it; the
 * turn a send started is still the newest row the person is reading.
 */
export function newestLiveGroupIndex(groups: ReadonlyArray<Pick<ConversationGroup, "turn">>, nextTurnId?: string): number {
	for (let index = groups.length - 1; index >= 0; index--) {
		const turn = groups[index]!.turn;
		if (turn?.state !== "queued" || turn.id === nextTurnId) return index;
	}
	return groups.length - 1;
}

/**
 * Queued turns that hold only one PR's review comments or failing CI, back to
 * back, as one group. The daemon queues each comment that arrives while the
 * agent works as its own turn, so a review round would stack one line per
 * comment under the working row; as one group its messages draw as one line
 * whose counts grow in place. The group keeps the first turn's key, so the
 * line stays where it is.
 */
function mergeQueuedPullRequestFeedback(groups: ConversationGroup[]): ConversationGroup[] {
	// The PR every item of the group is feedback for; none when any is not, or
	// is for another PR (the same number in another repository is another PR).
	const pullRequestOf = (group: ConversationGroup) => {
		if (group.turn?.state !== "queued" || group.items.length === 0) return undefined;
		const prs = group.items.map((item) => pullRequestFeedbackOf(item));
		const [first] = prs;
		return first && prs.every((pr) => pr && samePullRequest(pr, first)) ? first : undefined;
	};
	const merged: ConversationGroup[] = [];
	let runPullRequest: PullRequestRef | undefined;
	for (const group of groups) {
		const pullRequest = pullRequestOf(group);
		const previous = merged.at(-1);
		if (pullRequest && runPullRequest && samePullRequest(pullRequest, runPullRequest) && previous) {
			merged[merged.length - 1] = { ...previous, items: [...previous.items, ...group.items] };
			continue;
		}
		merged.push(group);
		runPullRequest = pullRequest;
	}
	return merged.length === groups.length ? groups : merged;
}

/**
 * A steer is the person speaking, so it opens a new visual turn even though the
 * provider keeps running the same one, as on the desktop: the work before it
 * settles into its own "Worked for" row instead of folding the steer away with
 * it, and the steer starts a fresh Working row and reply. Only the last part
 * carries the real turn's live state, outcome, actions and plan. A steer another
 * session or a labelled automation sent stays in the work (isAutomationSteer).
 */
function splitAtSteers(group: ConversationGroup, cutAt?: string): ConversationGroup[] {
	const turn = group.turn;
	if (!turn) return [group];
	if (turn.state === "queued") return [{ ...group, endsTurn: true, sourceTurn: turn }];
	// Rows above a page's seam (`cutAt`, when the rows below it begin) end where
	// the turn goes on below, settled like a part a steer ends. They begin at
	// their own first item, so loading still older rows above them changes
	// nothing in them.
	const ends = cutAt === undefined;
	const starts: number[] = [];
	let segmentHasWork = false;
	for (let index = 0; index < group.items.length; index += 1) {
		const item = group.items[index];
		if (isHumanSteer(item)) {
			if (index === 0 || segmentHasWork) {
				starts.push(index);
				segmentHasWork = false;
			}
			continue;
		}
		if (!isHumanItem(item) && !isEmptyAssistantPlaceholder(item)) {
			segmentHasWork = true;
		}
	}
	if (starts.length === 0) {
		return [ends
			? { ...group, endsTurn: true, sourceTurn: turn }
			: { ...group, turn: segmentTurn(turn, false, group.items[0].createdAt, cutAt), endsTurn: false, sourceTurn: turn }];
	}
	// A loaded page can open on a steer, the prompt above it not loaded yet. That
	// part is the steer's, keyed and timed by it, so loading the prompt later
	// adds the opening part above it and moves no part's key.
	const bounds = starts[0] === 0 ? [...starts, group.items.length] : [0, ...starts, group.items.length];
	const opens = (from: number) => from === 0 && starts[0] !== 0;
	const startedAt = (from: number) => !opens(from) ? group.items[from].createdAt : ends ? turn.startedAt ?? turn.requestedAt : group.items[0].createdAt;
	return bounds.slice(0, -1).map((from, index) => {
		const to = bounds[index + 1];
		const items = group.items.slice(from, to);
		const last = to === group.items.length && ends;
		const part: ConversationGroup = {
			key: opens(from) ? group.key : `${group.key}:steer:${steerKey(items[0])}`,
			turnId: group.turnId,
			anchor: index === 0 ? group.anchor : items[0].sequence,
			items,
			turn: segmentTurn(turn, last, startedAt(from), last ? undefined : to === group.items.length ? cutAt : startedAt(to)),
			endsTurn: last,
			sourceTurn: turn,
		};
		if (!opens(from)) part.continuesTurn = true;
		if (last && group.plan) part.plan = group.plan;
		return part;
	});
}

/**
 * The derived turn views, per source turn object. A part's view is the same
 * object for as long as its turn record is, so useStableGroups keeps the part
 * and its memoized render while another turn streams.
 */
const segmentTurns = new WeakMap<ConversationTurn, Map<string, ConversationTurn>>();

function segmentTurn(turn: ConversationTurn, last: boolean, startedAt: string | undefined, endedAt: string | undefined): ConversationTurn {
	const key = last ? `last\u0000${startedAt}` : `${startedAt}\u0000${endedAt}`;
	let views = segmentTurns.get(turn);
	if (!views) segmentTurns.set(turn, views = new Map());
	let view = views.get(key);
	if (!view) {
		view = last
			? { ...turn, startedAt }
			: { id: turn.id, state: "completed", requestedAt: turn.requestedAt, startedAt, completedAt: endedAt, hasHumanPrompt: turn.hasHumanPrompt };
		views.set(key, view);
	}
	return view;
}

/**
 * What a steer's part is keyed by: the send's own key when the steer carries
 * one, so the part keeps its row when the timeline's early copy of a steer just
 * sent (ChatTimeline's optimistic item) gives way to the real one.
 */
function steerKey(item: ConversationItem): string {
	return item.kind === "activity" && typeof item.detail?.clientMessageId === "string" && item.detail.clientMessageId ? item.detail.clientMessageId : item.id;
}

/** A steer the person typed: not one another session or a labelled automation sent. */
export function isHumanSteer(item: ConversationItem): boolean {
	return item.kind === "activity" && isSteerItem(item) && !isAutomationSteer(item.detail);
}

/**
 * Whether another agent sent this steer: an AO session that names itself, or an
 * automation with a label (a Cloud orchestrator's message steered into a busy
 * worker names only its label). As on the desktop's SteerMessage. Such a steer
 * stays in the work, and its row is drawn as its sender's.
 */
export function isAutomationSteer(detail: ActivityDetail | undefined): boolean {
	return Boolean(detail?.senderSessionId?.trim()) || (detail?.origin === "automation" && Boolean(detail.senderDisplayName?.trim()));
}

/**
 * Gives each turn group the plan it should show, as the desktop does: the turn's
 * plan, unless the daemon marked it superseded. That is an older copy of a list the
 * agent keeps across turns (Claude's task list), which a later turn or run carries.
 */
function attachCurrentPlans(groups: ConversationGroup[]): void {
	for (const group of groups) {
		const plan = group.turn?.plan;
		if (plan?.steps.length && !plan.superseded) group.plan = plan;
	}
}

export type TurnItemPartition = {
	/** Settled turns fold their work behind a "Worked for" header; a running turn shows it inline. */
	settled: boolean;
	/** Only the prompt that opened the turn sits above the status row. */
	prompt: ConversationItem[];
	/** The work between prompt and answer: tool calls, interim prose, later steers. */
	work: ConversationItem[];
	/** Errors and system warnings, which stay readable after the work folds away. */
	notices: ConversationItem[];
	/** The agent's last non-empty reply, shown below the folded work. */
	final: ConversationItem[];
};

function isSteerItem(item: ConversationItem): boolean {
	return item.kind === "activity" && item.activityKind === "system" && item.detail?.event === "steer";
}

function isEmptyAssistantPlaceholder(item: ConversationItem): boolean {
	return item.kind === "message" && item.role === "assistant" && item.text.trim() === "";
}

function isHumanItem(item: ConversationItem): boolean {
	return (item.kind === "message" && item.role === "user") || isSteerItem(item);
}

function isNoticeItem(item: ConversationItem): boolean {
	if (item.kind !== "activity") return false;
	if (item.activityKind === "error") return true;
	return item.detail?.event !== undefined && !isSteerItem(item) && item.detail.event !== "compaction" && item.activityKind !== "plan";
}

/** Blank assistant messages are the only items the timeline draws nothing for;
 * approval and user-input cards always render, so they fold with the work. */
function rendersNothing(item: ConversationItem): boolean {
	return item.kind === "message" && item.role === "assistant" && item.text.trim() === "";
}

/**
 * A finished turn's items as the timeline draws them. Older daemons store the
 * provider's failure notice ("You've hit your 5-hour limit…") again as a running
 * row each time the agent restarts and replays its history, after the turn has
 * long ended, so it would spin forever and repeat. On a finished turn nothing
 * runs: a leftover running row shows the status the daemon gives such rows when
 * the turn settles, a notice that restates the turn's own error is dropped (the
 * turn's outcome already says it), and replayed copies of a notice show once.
 */
export function settledTurnItems(items: ConversationItem[], turn: ConversationTurn | undefined): ConversationItem[] {
	if (!turn || turn.state === "running" || turn.state === "queued") return items;
	const turnError = turn.state === "failed" ? turn.errorMessage?.trim() : undefined;
	const notices = new Set<string>();
	const settled: ConversationItem[] = [];
	for (const item of items) {
		if (item.kind !== "activity") {
			settled.push(item);
			continue;
		}
		if (item.detail?.event === "provider.failure") {
			const summary = String(item.summary ?? "").trim();
			if (turnError && summary === turnError) continue;
			// A replay repeats the whole notice; one that shares only the title is new.
			const key = [summary, item.detail.category ?? "", item.detail.severity ?? "", item.detail.text ?? ""].join("\u0000");
			if (notices.has(key)) continue;
			notices.add(key);
		}
		settled.push(item.status === "running" ? { ...item, status: settledActivityStatus(turn.state) } : item);
	}
	return settled;
}

/** The daemon's terminalActivityStatus: what a settling turn writes over a running row. */
function settledActivityStatus(state: ConversationTurn["state"]): ConversationActivity["status"] {
	if (state === "completed" || state === "recovered") return "completed";
	if (state === "interrupted") return "cancelled";
	return "failed";
}

/**
 * Split one turn's items for the Working / Worked presentation, matching desktop.
 * A running turn keeps its work inline under a live "Working" row; once the turn
 * settles the work folds behind "Worked for", leaving the final reply and any
 * notices visible. Queued turns (and turns with no daemon record) stay flat.
 */
export function partitionTurnItems(items: ConversationItem[], turn: ConversationTurn | undefined, replyStart?: number): TurnItemPartition | undefined {
	if (!turn || turn.state === "queued") return undefined;
	const settled = turn.state !== "running";
	const visible = items.filter((item) => !isEmptyAssistantPlaceholder(item));
	const firstWork = visible.findIndex((item) => !isHumanItem(item));
	const leading = firstWork < 0 ? visible.length : firstWork;
	const prompt = visible.slice(0, leading);
	const rest = visible.slice(leading);
	if (!settled) return { settled, prompt, work: rest, notices: [], final: [] };
	let final: ConversationItem[] = [];
	for (let index = rest.length - 1; index >= 0; index -= 1) {
		const item = rest[index];
		if (item.kind === "message" && item.role === "assistant" && item.text.trim() !== "") {
			let start = index;
			while (replyStart !== undefined && start > 0 && rest[start - 1].sequence >= replyStart) start--;
			final = rest.splice(start, index - start + 1);
			break;
		}
	}
	const notices = rest.filter(isNoticeItem);
	const work = rest.filter((item) => !isNoticeItem(item) && !rendersNothing(item));
	return { settled, prompt, work, notices, final };
}

/**
 * Where a visible setup checklist renders: inside the turn that carries the
 * opening brief, or on its own at the live edge when no loaded turn does. It
 * must never go undrawn, because while it shows the screen suppresses the
 * failure and resume banners, and a failed start's Retry lives in it.
 */
export function startupPlacement(groups: ReadonlyArray<Pick<ConversationGroup, "turnId">>, openingTurnId: string | undefined, visible: boolean): "turn" | "standalone" | "none" {
	if (!visible) return "none";
	return openingTurnId && groups.some((group) => group.turnId === openingTurnId) ? "turn" : "standalone";
}

/**
 * The conversation in reading order, oldest first, on both platforms. The list
 * is never inverted: Android's text-selection toolbar needs untransformed
 * screen coordinates, and iOS 26's navigation bar blurs the list's top edge,
 * which an inverted list turns into its composer end.
 */
export function conversationTimelineRenderPlan(
	snapshot: ConversationSnapshot,
	items = readableConversationItems(snapshot),
	seams?: ReadonlySet<string>,
): ConversationTimelineRenderPlan {
	const groups = groupConversationByTurn(snapshot, items, seams);
	return groups.length === 0 ? { kind: "empty", groups: [] } : { kind: "list", groups };
}

/**
 * Human prompts the daemon can branch before and resend edited, mirroring the
 * desktop's gate: an idle controller, a settled turn, and either the binding's
 * first prompt, a native fork point, or replayable history. `reconstructed`
 * names prompts whose earlier context would be replayed rather than forked.
 */
export function editableHumanTurns(snapshot: ConversationSnapshot): { editable: Set<string>; reconstructed: Set<string> } {
	const editable = new Set<string>();
	const reconstructed = new Set<string>();
	if (snapshot.controller.state !== "ready") return { editable, reconstructed };
	const settled = new Set(snapshot.turns
		.filter((turn) => turn.state === "completed" || turn.state === "interrupted" || turn.state === "failed")
		.map((turn) => turn.id));
	const prompts = snapshot.items.filter((item): item is ConversationMessage =>
		item.kind === "message" && item.role === "user" && item.origin === "human" && Boolean(item.turnId));
	const firstTurnId = prompts.find((item) => item.editAvailable)?.turnId;
	const forkAfter = snapshot.nativeForkAvailableAfterSequence ?? 0;
	const canFork = snapshot.capabilities?.includes("fork") === true;
	const canReplay = snapshot.capabilities?.includes("prompt_replay") === true && snapshot.capabilities.includes("embedded_context");
	for (const item of prompts) {
		const turnId = item.turnId as string;
		if (!item.editAvailable || !settled.has(turnId)) continue;
		const first = !snapshot.hasMoreBefore && turnId === firstTurnId;
		const nativeFork = canFork && forkAfter > 0 && item.sequence > forkAfter;
		if (!first && !nativeFork && !canReplay) continue;
		editable.add(turnId);
		if (!first && !nativeFork) reconstructed.add(turnId);
	}
	return { editable, reconstructed };
}

/** Whether two editable-turn results name the same turns, so a caller can keep the older identity. */
export function sameEditableTurns(
	a: ReturnType<typeof editableHumanTurns> | undefined,
	b: ReturnType<typeof editableHumanTurns> | undefined,
): boolean {
	if (!a || !b) return a === b;
	const same = (x: ReadonlySet<string>, y: ReadonlySet<string>) => x.size === y.size && [...x].every((id) => y.has(id));
	return same(a.editable, b.editable) && same(a.reconstructed, b.reconstructed);
}

/**
 * Whether two runs of activities are the same objects in the same order. A
 * live read keeps every unchanged activity's object (reuseUnchangedRows), but
 * each render groups them into a new array, so a run is compared by its
 * members: only the runs a read changed render again.
 */
export function sameActivities(a: ReadonlyArray<ConversationActivity>, b: ReadonlyArray<ConversationActivity>): boolean {
	return a === b || (a.length === b.length && a.every((activity, index) => activity === b[index]));
}

export function canRollbackTurn(snapshot: ConversationSnapshot, turn: ConversationTurn): boolean {
	return snapshot.controller.state !== "hibernated" && snapshot.capabilities?.includes("rollback") === true &&
		!snapshot.turns.some((candidate) => candidate.state === "running" || candidate.state === "queued") &&
		turn.state !== "running" && turn.state !== "queued" &&
		Boolean(turn.providerTurnId) &&
		!turn.rolledBack;
}

export function activityStartsExpanded(activity: ConversationActivity): boolean {
	const detail = activity.detail;
	const liveBody = activity.status === "running" && Boolean(
		detail?.output || detail?.result || detail?.error || detail?.patchOutput,
	);
	return activity.status === "failed" || liveBody;
}

/**
 * Reconstruct provider-owned nested agent work without inventing new lifecycle
 * state. Unknown parents and malformed cycles remain visible as roots.
 */
export function activityHierarchy(activities: ConversationActivity[]): ActivityNode[] {
	const byProvider = new Map<string, ActivityNode>();
	const nodes = activities.map((activity) => {
		const node = { activity, children: [] } satisfies ActivityNode;
		if (activity.providerItemId) byProvider.set(activity.providerItemId, node);
		return node;
	});
	const roots: ActivityNode[] = [];
	for (const node of nodes) {
		const parentId = node.activity.detail?.parentProviderItemId;
		const parent = parentId ? byProvider.get(parentId) : undefined;
		if (parent && !activityCycle(node, parent, byProvider)) parent.children.push(node);
		else roots.push(node);
	}
	return roots;
}

export function countActivityNodes(nodes: ActivityNode[]): number {
	return nodes.reduce((count, node) => count + 1 + countActivityNodes(node.children), 0);
}

export function activityNodesRunning(nodes: ActivityNode[]): boolean {
	return nodes.some((node) => node.activity.status === "running" || activityNodesRunning(node.children));
}

/**
 * What a compaction row says, in the desktop's words: under way, could not run
 * (with why, or that it was stopped), or done with what it freed and how full
 * the context is now.
 */
export function compactionLine(activity: ConversationActivity): string {
	if (activity.status === "running") return "Compacting conversation";
	if (activity.status === "failed" || activity.status === "cancelled") {
		const reason = activity.detail?.error || (activity.status === "cancelled" ? "Stopped" : "");
		return reason ? `Couldn't compact conversation · ${reason}` : "Couldn't compact conversation";
	}
	if (activity.detail?.restartsFromSummary) return activity.summary;
	const reclaimed = activity.detail?.tokensReclaimed;
	const after = activity.detail?.tokensAfter;
	const window = activity.detail?.contextWindow;
	return `Compacted conversation${reclaimed ? ` · −${formatTokens(reclaimed)}` : ""}${after && window ? ` · ${Math.round((after / window) * 100)}% full` : ""}`;
}

function formatTokens(value: number): string { return value >= 1_000 ? `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k` : String(value); }

/**
 * The one line a run of tool calls folds into, worded as the desktop words it:
 * "Read 4 files · Searched for 2 patterns", "Ran 6 tool calls · 2 files changed".
 */
export function summarizeActivities(activities: ConversationActivity[]): string {
	return summarizeRun(activities, { summarizeActions: summarizeAOActions });
}

function activityCycle(node: ActivityNode, parent: ActivityNode, byProvider: Map<string, ActivityNode>): boolean {
	const visited = new Set<ActivityNode>([node]);
	let current: ActivityNode | undefined = parent;
	while (current) {
		if (visited.has(current)) return true;
		visited.add(current);
		const parentId: string | undefined = current.activity.detail?.parentProviderItemId;
		current = parentId ? byProvider.get(parentId) : undefined;
	}
	return false;
}

import { appI18n } from "../../i18n/instance";
import { isSessionLink } from "../../lib/session-links";
import { isWebLink } from "../../lib/external-link-policy";
import type { ActivityStatus, ConversationActivity, ConversationItem } from "../../types/conversation";
import { aoClaimShownBy, aoKillShownBy, pullRequestRepo, runsAOSpawn } from "./activity-step";

export type ActivityDisplayState = "running" | "success" | "failed" | "cancelled" | "recovered" | "pending";

export type ActivityDisplayDescriptor = {
	label: string;
	labelKey: string;
	state: ActivityDisplayState;
	batchPolicy: "ordinary" | "boundary";
	href?: string;
	linkLabelKey?: "chat.action.openSession" | "chat.action.openPullRequest";
	operationId?: string;
	ariaLabel: string;
};

const ACTION_LABELS = {
	"session.spawned": "chat.action.session.spawned",
	"session.terminated": "chat.action.session.terminated",
	"session.renamed": "chat.action.session.renamed",
	"session.restored": "chat.action.session.restored",
	"session.agent_switched": "chat.action.session.agent_switched",
	"pull_request.claimed": "chat.action.pull_request.claimed",
	"pull_request.created": "chat.action.pull_request.created",
} as const;

type AOActionName = keyof typeof ACTION_LABELS;

const COUNT_KEYS = {
	"session.spawned": "chat.action.count.session.spawned",
	"session.terminated": "chat.action.count.session.terminated",
	"session.renamed": "chat.action.count.session.renamed",
	"session.restored": "chat.action.count.session.restored",
	"session.agent_switched": "chat.action.count.session.agent_switched",
	"pull_request.claimed": "chat.action.count.pull_request.claimed",
	"pull_request.created": "chat.action.count.pull_request.created",
} as const;

export function isAOActionName(value: string): value is AOActionName {
	return Object.prototype.hasOwnProperty.call(ACTION_LABELS, value);
}

export function aoActionName(activity: ConversationActivity): string {
	const action = activity.detail?.action;
	return typeof action === "string" ? action : "";
}

function actionLabelKey(activity: ConversationActivity) {
	const action = aoActionName(activity);
	if (action === "session.restored" && activity.status !== "completed") return "chat.action.session.restoreAttempt";
	return isAOActionName(action) ? ACTION_LABELS[action] : "chat.action.unknown";
}

export function summarizeAOActions(activities: ConversationActivity[]): string {
	const groups = new Map<string, ConversationActivity[]>();
	for (const activity of activities) {
		const name = aoActionName(activity);
		const group = groups.get(name);
		if (group) group.push(activity);
		else groups.set(name, [activity]);
	}
	return Array.from(groups, ([name, group]) => {
		const count = group.length;
		if (count === 1) return appI18n.t(actionLabelKey(group[0]!));
		if (name === "session.restored" && group.some((item) => item.status !== "completed")) {
			return appI18n.t("chat.action.session.restoreAttempts", { total: count });
		}
		return appI18n.t(isAOActionName(name) ? COUNT_KEYS[name] : "chat.action.performed", { count });
	}).join(" · ");
}

export function describeConversationActivity(activity: ConversationActivity): ActivityDisplayDescriptor | undefined {
	if (activity.activityKind !== "ao_action") return undefined;
	const labelKey = actionLabelKey(activity);
	const label = appI18n.t(labelKey);
	const rawHref = safeActionHref(activity.detail?.href);
	const sourceSessionId = text(activity.detail?.sourceSessionId);
	const targetSessionId = text(activity.detail?.targetSessionId);
	const pointsToSelf = Boolean(sourceSessionId) && sourceSessionId === targetSessionId;
	const href = rawHref && !(pointsToSelf && isSessionLink(rawHref)) ? rawHref : undefined;
	const state = displayState(activity.status);
	const operationId = text(activity.detail?.operationId);
	const ariaLabel = [label, statusLabel(state), text(activity.detail?.displayName)].filter(Boolean).join(", ");
	return {
		label,
		labelKey,
		state,
		batchPolicy: "ordinary",
		href,
		linkLabelKey: href ? (isSessionLink(href) ? "chat.action.openSession" : "chat.action.openPullRequest") : undefined,
		operationId,
		ariaLabel,
	};
}

/**
 * Legacy turn-less session renames written before human UI renames stopped being
 * recorded as chat actions. Pre-change rows always targeted their own session
 * with a self-pointing `ao://sessions/...` link; new agent renames either omit
 * `href` (self-rename) or carry `sourceSessionId !== targetSessionId` (spawn
 * parent renaming its child), so turn-less agent renames remain visible.
 */
export function isStandaloneSessionRename(item: ConversationItem): boolean {
	if (item.kind !== "activity" || item.activityKind !== "ao_action" || item.turnId || aoActionName(item) !== "session.renamed") {
		return false;
	}
	const sourceSessionId = text(item.detail?.sourceSessionId);
	const targetSessionId = text(item.detail?.targetSessionId);
	const href = safeActionHref(item.detail?.href);
	return Boolean(sourceSessionId) && sourceSessionId === targetSessionId && Boolean(href && isSessionLink(href));
}

export function isHiddenSessionAction(item: ConversationItem): boolean {
	if (isStandaloneSessionRename(item)) return true;
	if (item.kind !== "activity" || item.activityKind !== "ao_action" || item.status !== "failed" || aoActionName(item) !== "session.restored") return false;
	const error = text(item.detail?.error);
	return error === "This session moved to the cloud. Open it there." ||
		/^restore .+: session: moved to another computer: continues on .+ as .+$/.test(error);
}

export function isOrdinaryActivity(item: ConversationItem): boolean {
	return item.kind === "activity"
		&& item.activityKind !== "approval"
		&& item.activityKind !== "user_input"
		&& item.activityKind !== "error"
		&& item.activityKind !== "reasoning"
		&& item.detail?.event === undefined;
}

export type ActionDetails = {
	worker?: string;
	pullRequest?: { number?: number; title: string };
	notes: string[];
};

/** What an action's row names under it. A finished, failed, cancelled or running state reads on the row itself. */
export function actionDetails(activity: ConversationActivity): ActionDetails {
	const detail = activity.detail;
	const notes: string[] = [];
	if (!detail) return { notes };
	const previousName = text(detail.previousDisplayName);
	const name = text(detail.displayName);
	const worker = previousName && name && previousName !== name ? `${previousName} -> ${name}` : name || undefined;
	const previousHarness = text(detail.previousHarness);
	const harness = text(detail.harness);
	if (previousHarness && harness && previousHarness !== harness) notes.push(`${previousHarness} -> ${harness}`);
	const title = text(detail.prTitle);
	const number = typeof detail.prNumber === "number" && detail.prNumber > 0 ? detail.prNumber : undefined;
	const pullRequest = title || number ? { number, title } : undefined;
	const state = displayState(activity.status);
	if (state === "recovered" || state === "pending") notes.push(statusLabel(state));
	const error = text(detail.error);
	if (error && detail.action === "session.agent_switched") {
		notes.push(appI18n.t("agentSwitch.switchFailed"));
	} else if (error) notes.push(error);
	return { worker, pullRequest, notes };
}

function displayState(status: ActivityStatus): ActivityDisplayState {
	switch (status) {
		case "running":
			return "running";
		case "completed":
			return "success";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "recovered":
			return "recovered";
		case "pending":
		case "resolved":
			return "pending";
		default:
			return "pending";
	}
}

function statusLabel(state: ActivityDisplayState): string {
	switch (state) {
		case "running":
			return appI18n.t("chat.action.status.running");
		case "success":
			return appI18n.t("chat.action.status.completed");
		case "failed":
			return appI18n.t("chat.action.status.failed");
		case "cancelled":
			return appI18n.t("chat.action.status.cancelled");
		case "recovered":
			return appI18n.t("chat.action.status.recovered");
		case "pending":
			return appI18n.t("chat.action.status.pending");
		default:
			return appI18n.t("chat.action.status.pending");
	}
}

function safeActionHref(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const href = value.trim();
	if (isSessionLink(href)) return href;
	if (!isWebLink(href)) return undefined;
	try {
		const url = new URL(href);
		if (url.protocol !== "https:" || url.username || url.password) return undefined;
		return url.toString();
	} catch {
		return undefined;
	}
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function isFailedSpawnRecord(activity: ConversationActivity): boolean {
	return activity.activityKind === "ao_action" && activity.status === "failed" && activity.detail?.action === "session.spawned";
}

function isFailedSpawnCommand(activity: ConversationActivity): boolean {
	return activity.activityKind === "command" && activity.status === "failed" && runsAOSpawn(activity.detail?.command ?? activity.summary);
}

/** A failed `ao spawn` call that carries the daemon's reason, as {@link mergeFailedSpawns} leaves it. */
export function isSpawnFailure(activity: ConversationActivity): boolean {
	return isFailedSpawnCommand(activity) && Boolean(text(activity.detail?.error));
}

/**
 * A failed spawn whose own step says why: the daemon's record of it, or the `ao spawn`
 * call once it carries that record's reason. A failed call with no record beside it (an
 * older daemon, or the record landed in another run) has only its exit code to show.
 */
export function isFailedSpawn(activity: ConversationActivity): boolean {
	return isFailedSpawnRecord(activity) || isSpawnFailure(activity);
}

/**
 * A spawn that failed reads as one step: its `ao spawn` call, carrying the reason
 * the daemon gave. The daemon's failed spawn record would repeat it as a row of
 * its own, and the call's exit code would count it again as "exited" beside the
 * "failed" record. A call starts before the daemon records how it ended, so each
 * failed record, in sequence order, joins the last failed call before it that no
 * earlier record took, or the nearest one when none started before it. Two failed
 * spawns in one run so keep their own reasons. A record with no call beside it keeps
 * its own row.
 */
export function mergeFailedSpawns(activities: ConversationActivity[]): ConversationActivity[] {
	const records = activities.filter(isFailedSpawnRecord).sort(bySequence);
	if (records.length === 0) return activities;
	const calls = activities.filter(isFailedSpawnCommand).sort(bySequence);
	const reasons = new Map<string, string>();
	const merged = new Set<string>();
	for (const record of records) {
		const open = calls.filter((call) => !reasons.has(call.id));
		const call = open.findLast((candidate) => candidate.sequence < record.sequence)
			?? open.reduce<ConversationActivity | undefined>((nearest, candidate) =>
				!nearest || Math.abs(candidate.sequence - record.sequence) < Math.abs(nearest.sequence - record.sequence) ? candidate : nearest, undefined);
		if (!call) continue;
		reasons.set(call.id, text(record.detail?.error));
		merged.add(record.id);
	}
	if (merged.size === 0) return activities;
	return activities
		.filter((activity) => !merged.has(activity.id))
		.map((activity) => {
			const reason = reasons.get(activity.id);
			if (reason === undefined) return activity;
			// The daemon's reason replaces the bare exit code, so the call reads and counts as failed.
			// A record with no reason leaves the call's own error in place.
			return { ...activity, detail: { ...activity.detail, exitCode: undefined, error: reason || text(activity.detail?.error) || undefined } };
		});
}

const bySequence = (a: ConversationActivity, b: ConversationActivity) => a.sequence - b.sequence;

/** A call its row reads as unfinished ("Terminating …"), as stepTense does. */
const UNFINISHED: ReadonlySet<ActivityStatus> = new Set(["failed", "cancelled", "recovered"]);

/**
 * An `ao session kill` call already reads "Terminated <id>", so the daemon's record of
 * the same termination would only repeat it. A failed record stays: it carries the reason.
 * So does the record of a call that failed, was cancelled or was recovered, which reads
 * as unfinished, and of a call whose row names another program (`Ran cleanup`), which
 * shows no kill. `turn` holds every item of the turn when `items` is only part of it.
 */
export function dropRepeatedTerminations<T extends ConversationItem>(items: T[], turn: readonly ConversationItem[] = items): T[] {
	if (!items.some((item) => terminatedTarget(item))) return items;
	const killed = new Set(turn.flatMap((item) => {
		if (item.kind !== "activity" || item.activityKind !== "command" || UNFINISHED.has(item.status)) return [];
		const shown = aoKillShownBy(item);
		return shown ? [shown] : [];
	}));
	if (killed.size === 0) return items;
	const kept = items.filter((item) => {
		const target = terminatedTarget(item);
		return !target || !killed.has(target);
	});
	return kept.length === items.length ? items : kept;
}

type Claim = { failed: boolean; number: number; repo?: string; session?: string };

/** The claim an `ao session claim-pr` call's row shows, once the call has ended. */
function claimShownBy(item: ConversationItem): Claim | undefined {
	if (item.kind !== "activity" || item.activityKind !== "command" || (item.status !== "completed" && item.status !== "failed")) return undefined;
	const claim = aoClaimShownBy(item);
	return claim && { failed: item.status === "failed", number: Number(claim.number), repo: claim.repo, session: claim.session };
}

function claimRecorded(item: ConversationItem): Claim | undefined {
	if (item.kind !== "activity" || item.activityKind !== "ao_action" || item.detail?.action !== "pull_request.claimed") return undefined;
	if (item.status !== "completed" && item.status !== "failed") return undefined;
	const number = item.detail.prNumber;
	if (typeof number !== "number" || number <= 0) return undefined;
	return { failed: item.status === "failed", number, repo: pullRequestRepo(text(item.detail.href)), session: text(item.detail.targetSessionId) || undefined };
}

/** The request a failed claim's record is named for, which the call that made it prints. */
function failedClaimRequest(record: ConversationActivity): string | undefined {
	return /^failed:claim:(.+)$/.exec(text(record.detail?.operationId))?.[1];
}

/**
 * Whether `record` only repeats what `call`'s row shows: the same pull request, with the
 * same outcome, for the same session when the call names one. A call that gives a bare
 * number names no repository to compare. A failed record repeats only the call that printed
 * its request, so a failure the call did not make keeps its row and its reason.
 */
function repeatsCall(record: ConversationActivity, call: ConversationActivity): boolean {
	const made = claimShownBy(call);
	const kept = claimRecorded(record);
	if (!made || !kept || made.failed !== kept.failed || made.number !== kept.number) return false;
	if (made.repo && made.repo !== kept.repo) return false;
	if (made.session && kept.session && made.session !== kept.session) return false;
	if (!kept.failed) return true;
	const request = failedClaimRequest(record);
	return Boolean(request) && text(call.detail?.output).includes(request!);
}

/**
 * The daemon's claim records in `items` that only repeat a call in `calls`. An `ao session
 * claim-pr` call already reads "Claimed PR #12", and a failed one opens onto the daemon's
 * reason. `calls` holds the calls the chat draws: a record with no call drawn keeps its row.
 */
export function repeatedClaims(items: readonly ConversationItem[], calls: readonly ConversationItem[]): ReadonlySet<ConversationItem> {
	const repeated = new Set<ConversationItem>();
	const records = items.filter((item): item is ConversationActivity => claimRecorded(item) !== undefined);
	if (records.length === 0) return repeated;
	const made = calls.filter((call): call is ConversationActivity => claimShownBy(call) !== undefined);
	for (const record of records) if (made.some((call) => repeatsCall(record, call))) repeated.add(record);
	return repeated;
}

function terminatedTarget(item: ConversationItem): string | undefined {
	if (item.kind !== "activity" || item.activityKind !== "ao_action" || item.status !== "completed" || item.detail?.action !== "session.terminated") return undefined;
	return text(item.detail.targetSessionId) || undefined;
}

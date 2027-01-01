import { answerRow, inputAnswerText } from "../chat/input-answer";
import { fromAsideOf, parseEventMentions, isExcerptSnapshot } from "./conversation-content";
import type {
	ActivityKind,
	ActivityDetail,
	ConversationActivity,
	ConversationItem,
	ConversationMessage,
	ConversationPlan,
	ConversationSnapshot,
	ConversationTurn,
	ConversationUsage,
	DiffFile,
	FileChange,
	PlanStep,
	QuickReply,
	TurnQuickReplies,
	CloudSession,
	CloudClientEvent,
	CloudAttachment,
	ConversationContentSummary,
	SessionEndedBy,
	TurnStoppedBy,
} from "./conversation-types";
import { cloudSessionScriptsEnded, groupScriptRuns, parseScriptStepPayload, SCRIPT_STEP_EVENT, type ScriptRun } from "./script-runs";
import { CLOUD_AGENT_NAMES } from "./agents";
import { cloudPullRequestAutomation, type PullRequestAutomation } from "../chat/pull-request-automation";
import { isSlackMessageId, SLACK_NEEDED_EVENT, slackSentOf } from "../chat/slack";
import { sameSentence, usageLimitSentence } from "../chat/usage-limit";
import { cloudTurnFailureMessage } from "../chat/cloud-turn-failure";
type Payload = Record<string, unknown>;
type FileChangeFile = FileChange;
type SystemEventDetail = ActivityDetail;
type OrchestratorMessageDetail = {
	kind: "tell" | "digest";
	text: string;
	detail?: string;
	items?: string[];
};

type ChatFileReference = {
	path: string;
};
const ASIDE_REPLY_EVENT = "chat.aside_reply";
const ASIDE_STATE_EVENTS = new Set([
	"chat.aside_created",
	"chat.aside_resolved",
	"chat.aside_reopened",
	"chat.aside_reply_edited",
	"chat.aside_reply_deleted",
	"chat.aside_deleted",
]);
const TURN_OUTCOME_EVENTS = new Set(["chat.turn_completed", "chat.turn_interrupted", "chat.turn_aborted"]);
/** Another conversation branch is shown: an answered message was edited, or the person switched version. */
export const CHAT_BRANCH_ACTIVATED_EVENT = "chat.branch_activated";
const STEER_EVENTS = new Set(["chat.turn_steer_requested", "chat.turn_steered", "chat.turn_steer_failed"]);
const CHAT_COMPACTED_EVENT = "chat.compacted";
const QUEUED_STEER_STALE_MS = 90000;
/** What an approval asks to do, when the worker names it: wording differs for a file change and a command. */
const APPROVAL_SUBJECT_KINDS: readonly ActivityKind[] = ["command", "file_change", "mcp_tool"];
// Provider payloads are not renderer types: drop display fields that are not strings.
const STRING_FIELDS = new Set([
	"text",
	"command",
	"rawCommand",
	"cwd",
	"reason",
	"providerToolName",
	"providerTitle",
	"server",
	"toolName",
	"namespace",
	"error",
	"progress",
	"explanation",
	"message",
	"url",
]);
function cloudAgentLabel(harness: string): string {
	return CLOUD_AGENT_NAMES[harness as keyof typeof CLOUD_AGENT_NAMES] ?? harness;
}
function turnIdOf(event: CloudClientEvent): string | undefined {
	const id = eventPayload(event).turnId;
	return typeof id === "string" && id !== "" ? id : undefined;
}
function asideIdOf(event: CloudClientEvent): string | undefined {
	const id = eventPayload(event).asideId;
	return typeof id === "string" && id !== "" ? id : undefined;
}
// A step the user stopped reads as stopped, as it does locally; one whose
// turn ended any other way has no known outcome.
export function unfinishedCloudActivityStatus(state: ConversationTurn["state"] | undefined): ConversationActivity["status"] {
	return state === "interrupted" ? "cancelled" : "recovered";
}

function safeDetail(raw: Payload): ActivityDetail {
	const detail: ActivityDetail = { ...raw };
	for (const key in detail) if (STRING_FIELDS.has(key) && detail[key] !== undefined && typeof detail[key] !== "string") delete detail[key];
	if (Array.isArray(raw.steps)) {
		detail.steps = raw.steps.filter(
			(
				step,
			): step is {
				text: string;
				status: "pending" | "in_progress" | "completed";
			} => !!step && typeof step === "object" && typeof (step as Payload).text === "string" && ["pending", "in_progress", "completed"].includes((step as Payload).status as string),
		);
	} else delete detail.steps;
	if (Array.isArray(raw.files)) {
		detail.files = raw.files.flatMap((file): FileChange[] => {
			if (!file || typeof file !== "object" || typeof (file as Payload).path !== "string") return [];
			const value = file as Payload;
			const status = ["added", "modified", "deleted", "renamed"].includes(value.status as string) ? (value.status as FileChange["status"]) : "modified";
			return [
				{
					path: value.path as string,
					status,
					...(typeof value.oldPath === "string" ? { oldPath: value.oldPath } : {}),
					...(typeof value.oldText === "string" ? { oldText: value.oldText } : {}),
					...(typeof value.newText === "string" ? { newText: value.newText } : {}),
					...(typeof value.wholeFile === "boolean" ? { wholeFile: value.wholeFile } : {}),
					...(typeof value.patchTruncated === "boolean" ? { patchTruncated: value.patchTruncated } : {}),
					additions: typeof value.additions === "number" && Number.isFinite(value.additions) ? value.additions : 0,
					deletions: typeof value.deletions === "number" && Number.isFinite(value.deletions) ? value.deletions : 0,
					patch: typeof value.patch === "string" ? value.patch : undefined,
				},
			];
		});
	} else delete detail.files;
	return detail;
}
function isFormSchema(raw: unknown): raw is NonNullable<ActivityDetail["schema"]> {
	if (!raw || typeof raw !== "object") return false;
	const { properties } = raw as Payload;
	return (
		properties === undefined ||
		(properties !== null && typeof properties === "object" && Object.values(properties).every((property) => property !== null && typeof property === "object"))
	);
}
export function eventPayload(event: CloudClientEvent): Payload {
	return event.payload && typeof event.payload === "object" ? (event.payload as Payload) : {};
}
export function eventAttachments(event: CloudClientEvent): CloudAttachment[] {
	const listed = eventPayload(event).attachments;
	if (!Array.isArray(listed)) return [];
	return listed.flatMap((item: unknown) => {
		if (!item || typeof item !== "object") return [];
		const { id, fileName, contentType, size } = item as Record<string, unknown>;
		return typeof id === "string" && typeof fileName === "string" && typeof contentType === "string" && typeof size === "number" ? [{ id, fileName, contentType, size }] : [];
	});
}
export function eventText(event: CloudClientEvent): string | undefined {
	const text = eventPayload(event).text;
	return typeof text === "string" && text.trim() !== "" ? text : undefined;
}
export function assistantDeltaText(payload: Payload, harness: string): string | undefined {
	const text = payload.text;
	if (typeof text !== "string" || !text) return;
	// Older Cloud workers persisted this Codex CLI status as assistant text.
	if (harness === "codex" && text.trim() === "Reading additional input from stdin...") return;
	return text;
}
/** chat.turn_steer_requested, chat.turn_steered, chat.turn_steer_failed: the queued turn whose message the steer carries. */
export function queuedSteerTurnID(event: CloudClientEvent): string | undefined {
	if (event.type !== "chat.turn_steer_requested" && event.type !== "chat.turn_steered" && event.type !== "chat.turn_steer_failed") return undefined;
	const queuedTurnID = eventPayload(event).queuedTurnId;
	return typeof queuedTurnID === "string" && queuedTurnID ? queuedTurnID : undefined;
}
/** Who a steer is from: the orchestrator's reads as its message did, anyone else's as the person's. */
function steerOrigin(payload: ReturnType<typeof eventPayload>): {
	origin: string;
	senderDisplayName?: string;
	senderSessionId?: string;
	senderProjectId?: string;
	pullRequestEvent?: PullRequestAutomation;
} {
	if (payload.origin === "automation" && typeof payload.senderSessionId === "string" && payload.senderSessionId) {
		// Another agent's message (the orchestrator's, a worker's report) steered in: drawn as that agent's row.
		return {
			origin: "automation",
			senderSessionId: payload.senderSessionId,
			...(typeof payload.senderProjectId === "string" && payload.senderProjectId ? { senderProjectId: payload.senderProjectId } : {}),
			...(typeof payload.senderDisplayName === "string" && payload.senderDisplayName ? { senderDisplayName: payload.senderDisplayName } : {}),
		};
	}
	if (payload.origin === "automation") {
		// Pull request feedback steered into the running turn draws as its event.
		const pullRequestEvent = cloudPullRequestAutomation(payload.automation);
		return {
			origin: "automation",
			...(typeof payload.senderLabel === "string" && payload.senderLabel ? { senderDisplayName: payload.senderLabel, senderLabel: payload.senderLabel } : {}),
			...(pullRequestEvent ? { pullRequestEvent } : {}),
		};
	}
	return { origin: "human" };
}
export function queuedSteerStale(requested: CloudClientEvent, now: number | undefined): boolean {
	return now !== undefined && Date.parse(requested.createdAt) + QUEUED_STEER_STALE_MS <= now;
}
export function steerKey(event: CloudClientEvent): string | undefined {
	if (!STEER_EVENTS.has(event.type)) return undefined;
	const id = eventPayload(event).clientMessageId;
	return queuedSteerTurnID(event) ?? (typeof id === "string" && id ? id : undefined);
}
export function cloudPlan(detail: Record<string, unknown>): ConversationPlan | undefined {
	const raw = detail.plan;
	if (!raw || typeof raw !== "object") return undefined;
	const plan = raw as Record<string, unknown>;
	if (!Array.isArray(plan.steps)) return undefined;
	const steps = plan.steps.flatMap((value): PlanStep[] => {
		if (!value || typeof value !== "object") return [];
		const step = value as Record<string, unknown>;
		if (typeof step.text !== "string") return [];
		const status = step.status === "in_progress" || step.status === "completed" ? step.status : "pending";
		return [{ text: step.text, status, ...(step.worked === true ? { worked: true } : {}) }];
	});
	return {
		steps,
		...(typeof plan.explanation === "string" && plan.explanation.trim() !== "" ? { explanation: plan.explanation } : {}),
		...(plan.spansTurns === true ? { spansTurns: true } : {}),
	};
}
/** The replies an orchestrator offered with its message, or undefined when there are not enough to pick from. */
function cloudQuickReplies(detail: Record<string, unknown>, sequence: number): TurnQuickReplies | undefined {
	if (!Array.isArray(detail.replies)) return undefined;
	const replies = detail.replies.flatMap((value): QuickReply[] => {
		const { label, text, recommended } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
		if (typeof label !== "string" || !label || typeof text !== "string" || !text) return [];
		return [{ label, text, ...(recommended === true ? { recommended: true } : {}) }];
	});
	return replies.length < 2 ? undefined : { replies: replies.slice(0, 4), sequence };
}
/** What a V2 orchestrator told the user, or their "While you were away" summary, as the control plane recorded it. */
function cloudOrchestratorMessage(raw: unknown): OrchestratorMessageDetail | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const { kind, text, detail, items } = raw as Record<string, unknown>;
	if ((kind !== "tell" && kind !== "digest") || typeof text !== "string" || !text) return undefined;
	const lines = kind === "digest" && Array.isArray(items) ? items.filter((item): item is string => typeof item === "string" && item !== "") : [];
	return { kind, text, ...(typeof detail === "string" && detail ? { detail } : {}), ...(lines.length > 0 ? { items: lines } : {}) };
}
type BotReplyDetail = {
	name: string;
	projectId: string;
	sessionId: string;
	status: "answered" | "needs_input" | "failed";
	text: string;
	mention: string;
	reason?: "not_delivered";
	private?: boolean;
};
/** What became of an orchestrator this chat mentioned, or undefined when it is not one. */
function cloudBotReply(raw: unknown): BotReplyDetail | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const { name, projectId, sessionId, status, text, mention, reason, private: hidden } = raw as Record<string, unknown>;
	if (typeof name !== "string" || !name || typeof projectId !== "string" || typeof mention !== "string" || !mention) return undefined;
	if (status !== "answered" && status !== "needs_input" && status !== "failed") return undefined;
	return {
		name,
		projectId,
		sessionId: typeof sessionId === "string" ? sessionId : "",
		status,
		text: typeof text === "string" ? text : "",
		mention,
		...(reason === "not_delivered" ? { reason } : {}),
		...(hidden === true ? { private: true } : {}),
	};
}
export function cloudUsage(detail: Record<string, unknown>): ConversationUsage | undefined {
	const raw = detail.usage;
	if (!raw || typeof raw !== "object") return undefined;
	const usage = raw as Record<string, unknown>;
	const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
	if (typeof usage.contextUsed !== "number") return undefined;
	return {
		contextUsed: count(usage.contextUsed),
		contextWindow: count(usage.contextWindow),
		inputTokens: count(usage.inputTokens),
		outputTokens: count(usage.outputTokens),
		cachedTokens: count(usage.cachedTokens),
		totalTokens: count(usage.totalTokens),
		...(typeof usage.cost === "number" ? { cost: usage.cost } : {}),
		...(typeof usage.currency === "string" ? { currency: usage.currency } : {}),
	};
}
export function cloudTurnDiff(patch: string): (DiffFile & {
	patch: string;
})[] {
	const files: (DiffFile & {
		patch: string;
	})[] = [];
	let current:
		| (DiffFile & {
				patch: string;
		  })
		| undefined;
	let inHunk = false;
	for (const line of patch.replace(/\n$/, "").split("\n")) {
		if (line.startsWith("diff --git ")) {
			if (current) files.push(current);
			const path = line.match(/^diff --git a\/.+ b\/(.+)$/)?.[1];
			current = path ? { path, status: "modified", additions: 0, deletions: 0, patch: line + "\n" } : undefined;
			inHunk = false;
		} else if (current) {
			current.patch += line + "\n";
			if (line.startsWith("new file mode")) current.status = "added";
			else if (line.startsWith("deleted file mode")) current.status = "deleted";
			else if (line.startsWith("rename from ")) {
				current.status = "renamed";
				current.oldPath = line.slice(12);
			} else if (line.startsWith("rename to ")) {
				current.status = "renamed";
				current.path = line.slice(10);
			} else if (!inHunk && line.startsWith("+++ b/")) current.path = line.slice(6);
			else if (line.startsWith("@@")) inHunk = true;
			else if (inHunk && line.startsWith("+")) current.additions++;
			else if (inHunk && line.startsWith("-")) current.deletions++;
		}
	}
	if (current) files.push(current);
	return files;
}
function projectSetupFailure(payload: Payload): SystemEventDetail["setupFailure"] {
	const text = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
	const groups = Array.isArray(payload.groups) ? payload.groups.filter((group): group is string => typeof group === "string") : [];
	const failure = {
		command: text(payload.command),
		user: text(payload.user),
		groups: groups.length > 0 ? groups : undefined,
		dir: text(payload.dir),
		logPath: text(payload.logPath),
	};
	return Object.values(failure).some((value) => value !== undefined) ? failure : undefined;
}
function projectSetupActivity(event: CloudClientEvent): ConversationActivity {
	const payload = eventPayload(event);
	const status = payload.status === "succeeded" || payload.status === "timed_out" ? payload.status : "failed";
	const step = typeof payload.step === "number" && payload.step > 0 ? payload.step : undefined;
	const exitCode = typeof payload.exitCode === "number" ? payload.exitCode : undefined;
	const durationMs = typeof payload.durationMs === "number" ? payload.durationMs : undefined;
	const output = typeof payload.output === "string" && payload.output.trim() !== "" ? payload.output : undefined;
	const hint = typeof payload.hint === "string" && payload.hint.trim() !== "" ? payload.hint : undefined;
	return {
		kind: "activity",
		id: `cloud-project-setup-${event.sequence}`,
		sequence: event.sequence,
		revision: 1,
		activityKind: "system",
		status: status === "succeeded" ? "completed" : "failed",
		summary: status === "succeeded" ? "Setup passed" : status === "timed_out" ? "Setup timed out" : "Setup failed",
		detail: {
			event: "workspace.setup",
			setupStatus: status,
			setupStep: step,
			exitCode,
			durationMs,
			output,
			setupFailure: projectSetupFailure(payload),
			setupHint: hint,
		},
		createdAt: event.createdAt,
	};
}
function agentSwitchedActivity(event: CloudClientEvent): ConversationActivity | undefined {
	const payload = eventPayload(event) as Record<string, unknown>;
	const text = (key: string) => {
		const value = payload[key];
		return typeof value === "string" && value ? value : undefined;
	};
	const sourceHarness = text("sourceHarness");
	const targetHarness = text("targetHarness");
	if (!sourceHarness || !targetHarness) return undefined;
	return {
		kind: "activity",
		id: `cloud-agent-switched-${event.sequence}`,
		sequence: event.sequence,
		revision: 1,
		activityKind: "system",
		status: "completed",
		summary: `Switched from ${cloudAgentLabel(sourceHarness)} to ${cloudAgentLabel(targetHarness)}`,
		detail: {
			event: "provider_switch",
			sourceHarness,
			targetHarness,
			sourceModel: text("sourceModel"),
			targetModel: text("targetModel"),
			targetEffort: text("targetReasoningEffort"),
		},
		createdAt: event.createdAt,
	};
}
/**
 * Who ended the session, from a chat.turn_interrupted's endedBy: the orchestrator,
 * the viewer, another person, or nobody known (absent, or a kind this desktop does
 * not know).
 */
export function sessionEndedBy(endedBy: unknown, viewerUserId: string | undefined): SessionEndedBy {
	if (!endedBy || typeof endedBy !== "object") return { kind: "unknown" };
	const { kind, userId, name } = endedBy as {
		kind?: unknown;
		userId?: unknown;
		name?: unknown;
	};
	if (kind === "orchestrator") return { kind: "orchestrator" };
	if (kind === "automation") return { kind: "automation" };
	if (kind !== "user") return { kind: "unknown" };
	return personActor(userId, name, viewerUserId);
}
/**
 * Who stopped the turn, from a chat.turn_interrupted's stoppedBy: the viewer or
 * another person, or undefined when it names nobody this desktop can read (absent,
 * malformed, or a kind it does not know), which keeps the plain Stop line.
 */
export function turnStoppedBy(stoppedBy: unknown, viewerUserId: string | undefined): TurnStoppedBy | undefined {
	if (!stoppedBy || typeof stoppedBy !== "object") return undefined;
	const { kind, userId, name } = stoppedBy as {
		kind?: unknown;
		userId?: unknown;
		name?: unknown;
	};
	if (kind !== "user" || typeof userId !== "string" || userId === "") return undefined;
	return personActor(userId, name, viewerUserId);
}
function personActor(
	userId: unknown,
	name: unknown,
	viewerUserId: string | undefined,
):
	| {
			kind: "you";
	  }
	| {
			kind: "user";
			name?: string;
	  } {
	if (viewerUserId && userId === viewerUserId) return { kind: "you" };
	const trimmed = typeof name === "string" ? name.trim() : "";
	return trimmed ? { kind: "user", name: trimmed } : { kind: "user" };
}
/** A message "Also send to agent" sent carries its thread: drawn as a card, not its text. */
function fromAsideItem(payload: Payload): Pick<ConversationMessage, "fromAside"> {
	const thread = fromAsideOf(payload as Record<string, unknown>);
	if (!thread) return {};
	return {
		fromAside: {
			asideId: thread.asideId,
			...(thread.quote ? { quote: thread.quote } : {}),
			...(thread.anchorExcerpt ? { anchorExcerpt: thread.anchorExcerpt } : {}),
			...(thread.requestText ? { requestText: thread.requestText } : {}),
			// A framed send says how many comments it covers; an older one doesn't.
			...(thread.commentCount !== undefined || thread.requestText !== undefined || thread.sinceSent ? { framed: true } : {}),
			...(thread.sinceSent ? { sinceSent: true, ...(thread.previouslySentAt ? { previouslySentAt: thread.previouslySentAt } : {}) } : {}),
			...(thread.commentCount !== undefined ? { commentCount: thread.commentCount } : {}),
			...(thread.omittedComments ? { omittedComments: thread.omittedComments } : {}),
			comments: thread.comments.map(({ authorName, text }) => ({ authorName, text })),
		},
	};
}
/**
 * The people and teams a message or steer named, as its event recorded them,
 * for drawing chips, and the aside it started (a dashed box with the aside icon).
 */
function mentionsOf(payload: Payload): {
	mentions?: ReturnType<typeof parseEventMentions>;
	asideId?: string;
} {
	const mentions = parseEventMentions(payload.mentions);
	const asideId = typeof payload.asideId === "string" && payload.asideId !== "" ? payload.asideId : undefined;
	return { ...(mentions.length > 0 ? { mentions } : {}), ...(asideId ? { asideId } : {}) };
}
/**
 * The name to show on a prompt in a shared session: another participant's,
 * never the viewer's own, and nothing for a message no person sent.
 */
export function promptAuthorName(payload: Payload, viewerUserId: string | undefined): string | undefined {
	if (!viewerUserId || typeof payload.authorUserId !== "string" || payload.authorUserId === viewerUserId) return undefined;
	return typeof payload.authorName === "string" && payload.authorName.trim() !== "" ? payload.authorName.trim() : undefined;
}
function eventContent(payload: Payload): ConversationContentSummary[] | undefined {
	if (!Array.isArray(payload.content)) return undefined;
	const content = payload.content.flatMap((value): ConversationContentSummary[] => {
		if (!value || typeof value !== "object") return [];
		const block = value as Record<string, unknown>;
		const number = (field: unknown) => (typeof field === "number" ? field : undefined);
		const text = (field: unknown) => (typeof field === "string" ? field : undefined);
		const snapshot = isExcerptSnapshot(block.snapshot) ? block.snapshot : undefined;
		if (block.type === "excerpt" && (typeof block.text === "string" || snapshot?.badgeOnly === true)) {
			return [
				{
					type: "excerpt",
					text: text(block.text) ?? "",
					comment: text(block.comment),
					annotationId: text(block.annotationId),
					annotationOrder: number(block.annotationOrder),
					sourceConversationId: text(block.sourceConversationId),
					sourceMessageId: text(block.sourceMessageId),
					sourceRevision: number(block.sourceRevision),
					snapshot,
				},
			];
		}
		const reference = block.fileReference;
		if (block.type === "file_reference" && reference && typeof reference === "object" && typeof (reference as ChatFileReference).path === "string") {
			return [{ type: "file_reference", fileReference: reference as ChatFileReference, annotationId: text(block.annotationId), annotationOrder: number(block.annotationOrder) }];
		}
		return [];
	});
	return content.length > 0 ? content : undefined;
}
/** An empty typed text is not recorded, so a message with captures and no display text was only the captures, and one with neither only its files. */
function shownMessageText(payload: Payload, text: string | undefined, automation: boolean, hasContent: boolean): string {
	const displayText = typeof payload.displayText === "string" ? payload.displayText : undefined;
	if (automation) return displayText ?? text ?? "";
	if (hasContent) return displayText ?? "";
	if (payload.content === undefined && displayText) return displayText;
	return text ?? "";
}
/**
 * Whether the items show any of the conversation: a message, or a step of one
 * of its turns. Session and pull request updates, comments between people and
 * an edit whose message is not loaded show none of it.
 */
export function showsConversation(items: readonly { kind: string; turnId?: string }[]): boolean {
	return items.some((item) => item.kind === "message" || item.turnId !== undefined);
}
/**
 * Puts the control plane's hold of a turn at its agent's own usage limit on that
 * turn: its reset, whether it runs again on its own, and why it could not. Only a
 * held turn is offered Resume and auto-resume (the chat's limit strip); a usage
 * limit the control plane does not hold shows as a failure only. A reset that
 * belongs to an account the session left is not shown, so the strip offers Resume.
 */
function cloudHeldUsageLimit(
	session: CloudSession,
	turns: ReadonlyMap<string, ConversationTurn>,
	humanMessages: ReadonlyMap<string, ConversationMessage>,
): ConversationTurn | undefined {
	const hold = session.agentUsageLimit;
	const turn = hold ? turns.get(hold.turnId) : undefined;
	if (!hold || turn?.state !== "failed") return undefined;
	turn.usageLimit = {
		autoResume: hold.autoResume && !hold.accountChanged,
		...(hold.resetsAt && !hold.accountChanged ? { resetsAt: hold.resetsAt } : {}),
		...(hold.resumeError ? { resumeError: hold.resumeError } : {}),
	};
	// The control plane runs the same turn again, its prompt as it was.
	turn.providerTurnId = turn.id;
	if (humanMessages.has(turn.id)) turn.hasHumanPrompt = true;
	else turn.hasEventPrompt = true;
	return turn;
}
/**
 * Records on a turn the artifacts its agent created or edited, from the
 * session's artifact.changed events the agent's own sync appended, as local
 * Chat's turn.artifacts: they become the turn's artifact cards.
 */
function addTurnArtifacts(turn: ConversationTurn, payload: unknown) {
	const change = payload as {
		agent?: unknown;
		changed?: unknown;
		added?: unknown;
	};
	if (change.agent !== true || !Array.isArray(change.changed)) return;
	const added = new Set(Array.isArray(change.added) ? change.added.filter((path): path is string => typeof path === "string") : []);
	const artifacts = turn.artifacts ?? [];
	for (const path of change.changed) {
		if (typeof path !== "string" || path === "") continue;
		const status = added.has(path) ? "added" : "modified";
		const known = artifacts.find((artifact) => artifact.path === path);
		if (!known) artifacts.push({ path, status });
	}
	if (artifacts.length > 0) turn.artifacts = artifacts;
}
export function cloudInputActivity(event: CloudClientEvent, turnID: string | undefined, orchestrator: boolean): ConversationActivity | undefined {
	const payload = eventPayload(event) as Record<string, unknown>;
	const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
	const mode = payload.mode === "url" ? "url" : payload.mode === "form" ? "form" : undefined;
	if (!requestId || !mode) return undefined;
	const message = typeof payload.message === "string" ? payload.message : undefined;
	const schema = mode === "form" && payload.schema && typeof payload.schema === "object" ? (payload.schema as Record<string, unknown>) : undefined;
	if (mode === "form" && !isFormSchema(schema)) return undefined;
	return {
		kind: "activity",
		id: `cloud-input-${requestId}`,
		// An async question stays open after its turn; an orchestrator's keeps its place in it, as on the desktop.
		turnId: payload.async === true && !orchestrator ? undefined : turnID,
		sequence: event.sequence,
		revision: 1,
		activityKind: "user_input",
		status: "pending",
		summary: message || "Agent question",
		requestId,
		detail: {
			inputMode: mode,
			...(payload.async === true ? { inputAsync: true, askedInTurnId: turnID } : {}),
			message,
			...(schema ? { schema } : {}),
			...(mode === "url" && typeof payload.url === "string" ? { url: payload.url } : {}),
		},
		createdAt: event.createdAt,
	} as ConversationActivity;
}
function settledCloudActivityStatus(status: unknown): ConversationActivity["status"] {
	return status === "completed" || status === "failed" || status === "cancelled" ? status : "running";
}
function scriptRunActivity(run: ScriptRun, createdAt: string): ConversationActivity {
	return {
		kind: "activity",
		id: "cloud-script-run-" + run.runId,
		sequence: run.firstSequence,
		revision: run.lastSequence,
		activityKind: "system",
		status: run.status === "running" ? "running" : run.status === "failed" ? "failed" : "completed",
		summary: run.phase === "cleanup" ? "Cleanup" : "Setup",
		detail: { event: "workspace.script.run", scriptRun: run },
		createdAt,
	};
}
export type CloudSnapshotOptions = {
	partial?: boolean;
	/** Turns on conversation branches not shown (getChatBranches): an edit made on the desktop left them. */
	hiddenTurnIds?: ReadonlySet<string>;
	/** When the snapshot is read, for steers of queued messages left unanswered too long. */
	now?: number;
};
/**
 * The chat of a Cloud session from its events. `partial`: the events are the
 * newest part of the history (older pages load on demand), so the first of
 * them is not the session's first.
 */
export function cloudConversationSnapshot(
	session: CloudSession,
	events: readonly CloudClientEvent[],
	viewerUserId?: string,
	{ partial = false, hiddenTurnIds, now }: CloudSnapshotOptions = {},
): ConversationSnapshot {
	const turns = new Map<string, ConversationTurn>();
	/** Each turn's outcome, or its first event before it has one: which turn is the latest. */
	const turnEnds = new Map<string, number>();
	const assistants = new Map<string, ConversationMessage>();
	let lastAssistant: { scope: string; item: string; attempt: number; steer: number; message: ConversationMessage } | undefined;
	let lastActivity: ConversationActivity | undefined;
	const repliesByTurn = new Map<string, ConversationMessage[]>();
	/** Steers each turn has taken so far, in event order; see the assistant reply key. */
	const steers = new Map<string, number>();
	const lastAnswer = new Map<string, number>();
	const earlierPlans = new Map<string, ConversationActivity>();
	// Replies that only restate the failure their attempt ended in, with that failure, by turn, oldest first.
	const restatedFailures = new Map<
		string,
		{
			message: ConversationMessage;
			failure: string;
		}[]
	>();
	const approvals = new Map<string, ConversationActivity>();
	const inputs = new Map<string, ConversationActivity>();
	const retries = new Map<ConversationActivity, number>();
	// The last event that updated an answer or a step: its timeline sequence stays where it began.
	const lastUpdated = new WeakMap<ConversationItem, number>();
	// The latest turn that ran: agent artifact changes belong to it, also
	// those that sync just after it ends (the worker never holds a turn's end
	// for its artifact sync), until the next turn starts. A page of history
	// that begins inside a turn knows it only by that turn's output.
	let liveTurn: string | undefined;
	let lastOutputTurn: string | undefined;
	const activities = new Map<string, ConversationActivity>();
	const turnPatches = new Map<
		string,
		(DiffFile & {
			patch: string;
		})[]
	>();
	const steerableTurns = new Set<string>();
	const items: ConversationItem[] = [];
	const retryResumed = (retry: ConversationActivity, through: number) =>
		items.some(
			(item) =>
				item.turnId === retry.turnId &&
				(lastUpdated.get(item) ?? item.sequence) > through &&
				item !== retry &&
				!(item.kind === "message" && item.role === "user") &&
				!(item.kind === "activity" && (item.activityKind === "error" || item.detail?.event === "provider.failure")),
		);
	// A person's message by its turn, for an edit made while it was queued.
	const humanMessages = new Map<string, ConversationMessage>();
	const deliveredAnswers = new Set<string>();
	for (const event of events) {
		if (event.type !== "chat.user_message" && event.type !== "chat.turn_steered") continue;
		const id = eventPayload(event).clientMessageId;
		if (typeof id === "string" && id.startsWith("input-answer:")) deliveredAnswers.add(id);
	}
	const pendingSteers = new Map<string, CloudClientEvent>();
	// Which turns' prompts and starts are loaded, to tell a turn that ended
	// before the agent started on it from one that ran.
	const promptedTurns = new Set<string>();
	const startedTurns = new Set<string>();
	const turnStartSequences = new Map<string, number>();
	// Which turns an agent has taken: the worker reports a turn's capabilities
	// once its agent opened the turn, before the agent's first output. A worker
	// can take a turn while it still checks out the project, so a start alone is
	// not the agent working. capabilityTurns tells a worker that reports them
	// from an older one that never does.
	const agentTurns = new Set<string>();
	const capabilityTurns = new Set<string>();
	// Which worker (its epoch) took each turn, and the workers whose agent has
	// opened a turn: a later turn on such a worker finds the project set up
	// and the agent running, so it is the agent's from its start, as before.
	// Only a worker's first turn (a new session, a restore, a wake) waits.
	const turnEpochs = new Map<string, number>();
	const agentEpochs = new Set<number>();
	let currentEpoch: number | undefined;
	// Queued messages the person deleted (turn_interrupted of reason deleted).
	const withdrawnTurns = new Set<string>();
	let usage: ConversationUsage | undefined;
	// Live Setup and Cleanup logs. A run with step events replaces the older
	// one-line workspace.setup summary the worker still sends after it; workers
	// that predate step events keep that summary row.
	const scriptRuns = new Map(groupScriptRuns(events, { sessionEnded: cloudSessionScriptsEnded(session) }).map((run) => [run.runId, run]));
	const placedRuns = new Set<string>();
	const unclaimedSetupRuns = [...scriptRuns.values()].filter((run) => run.phase === "setup");
	// The session's first prompt is recorded before its Setup runs, so the turn
	// it opens is anchored ahead of Setup and Setup would read after the reply.
	// A Setup that ran before any turn started sits just above that prompt.
	// Without the session's start loaded, the first prompt here is not its first.
	const firstTurnStart = events.find((event) => event.type === "chat.turn_started")?.sequence ?? Infinity;
	// A turn whose prompt is above the loaded events began before every prompt
	// here (a prompt queued while it ran sits inside it, ahead of its later
	// events): it sorts before them, in the order of its first loaded event.
	const windowStart = events[0]?.sequence ?? 0;
	const windowSpan = (events.at(-1)?.sequence ?? 0) - windowStart + 2;
	const firstPrompt = partial ? undefined : events.find((event) => event.type === "chat.user_message")?.sequence;
	const runSequence = (run: ScriptRun) =>
		run.phase === "setup" && firstPrompt !== undefined && firstPrompt < run.firstSequence && run.firstSequence < firstTurnStart ? firstPrompt - 0.5 : run.firstSequence;
	// A steer's aside is anchored on the event its request returned
	// (chat.turn_steer_requested); its chat.turn_steered finds it by clientMessageId.
	const steerAsides = new Map<string, string>();
	for (const event of events) {
		if (event.type !== "chat.turn_steer_requested") continue;
		const asideId = asideIdOf(event);
		const key = eventPayload(event).clientMessageId;
		if (asideId && typeof key === "string" && key !== "") steerAsides.set(key, asideId);
	}
	let compactedAt: string | undefined;
	const hiddenRetrySources = new Set<string>();
	for (const event of events) {
		const payload = eventPayload(event);
		const turnID = typeof payload.turnId === "string" && payload.turnId !== "" ? payload.turnId : undefined;
		// Comments are between people: they show in the comment pane, never in the conversation.
		if (event.type === ASIDE_REPLY_EVENT || ASIDE_STATE_EVENTS.has(event.type)) continue;
		// A branch not shown leaves the conversation, as a local chat's does. A retry there still
		// used up its failed turn's one retry, which the control plane would answer with it again.
		if (hiddenTurnIds?.size && hiddenTurnIds.has(turnID ?? "")) {
			const retryOf = event.type === "chat.user_message" ? payload.retryOfTurnId : undefined;
			if (typeof retryOf === "string") hiddenRetrySources.add(retryOf);
			continue;
		}
		if (event.type === CHAT_BRANCH_ACTIVATED_EVENT) continue;
		if (event.type === CHAT_COMPACTED_EVENT) {
			compactedAt = event.createdAt;
			items.push({
				kind: "activity",
				id: `cloud-compaction-${event.sequence}`,
				sequence: event.sequence,
				revision: 1,
				activityKind: "system",
				status: "completed",
				summary: "Compacted: the agent restarts from a summary",
				detail: { event: "compaction", restartsFromSummary: true },
				createdAt: event.createdAt,
			});
			continue;
		}
		if (event.type === "chat.user_message_edited") {
			// The edit of a message still queued: it reads as edited, in place,
			// and starts nothing of its own. One whose message is not loaded has
			// it rewritten already when that page loads.
			const edited = humanMessages.get(turnID ?? "");
			const text = payload.text;
			if (edited && typeof text === "string") {
				const attachments = eventAttachments(event);
				edited.text = text;
				delete edited.content;
				// An edited thread send (an older app could edit one) is its new text,
				// not the thread its card showed.
				delete edited.fromAside;
				delete edited.continuation;
				delete edited.senderSessionId;
				delete edited.senderProjectId;
				delete edited.senderDisplayName;
				if (attachments.length > 0) edited.cloudAttachments = attachments;
				else delete edited.cloudAttachments;
				edited.revision += 1;
			}
			continue;
		}

		let currentTurn = turnID ? turns.get(turnID) : undefined;
		// A turn ends at its own outcome; a late event naming it (a steer that failed after it) does not move that.
		if (turnID && (TURN_OUTCOME_EVENTS.has(event.type) || !currentTurn)) turnEnds.set(turnID, event.sequence);
		if (turnID && !currentTurn) {
			// A turn starts with its prompt. One whose first event here is any
			// other began before the loaded events (a page starts inside the
			// turn a later prompt queued in, or inside a very long one): it had
			// started.
			const startedEarlier = partial && event.type !== "chat.user_message" && event.type !== "chat.turn_started";
			const promptAbove = partial && event.type !== "chat.user_message";
			currentTurn = {
				...(startedEarlier
					? { id: turnID, state: "running", requestedAt: event.createdAt, startedAt: event.createdAt }
					: { id: turnID, state: "queued", requestedAt: event.createdAt }),
				...(promptAbove ? { anchorSequence: windowStart - 1 + (event.sequence - windowStart + 1) / windowSpan } : {}),
			};
			turns.set(turnID, currentTurn);
			// Its start is above the loaded events, and so is whatever its agent did.
			if (startedEarlier) agentTurns.add(turnID);
		}
		if (turnID && event.type === "chat.user_message") {
			promptedTurns.add(turnID);
			/** chat.user_message: the failed turn a retry sends again. */
			const retryOf = payload.retryOfTurnId;
			if (typeof retryOf === "string") currentTurn!.retryOfTurnId = retryOf;
			if (payload.origin !== "automation") currentTurn!.hasHumanPrompt = true;
			/** chat.user_message from a parked agent's own background work, which a retry cannot send again. */
			else if (!payload.agentWake) currentTurn!.hasEventPrompt = true;
		}
		/** worker.connected and worker.ready: the epoch of the worker that connected. */
		if (event.type === "worker.connected" || event.type === "worker.ready") {
			const epoch = payload.epoch;
			if (typeof epoch === "number") currentEpoch = epoch;
		}
		if (event.type === "artifact.changed") {
			const owner = liveTurn ?? lastOutputTurn;
			const turn = owner ? turns.get(owner) : undefined;
			if (turn && turn.state !== "queued") addTurnArtifacts(turn, payload);
			continue;
		}
		if (turnID && (event.type === "chat.assistant_delta" || event.type === "chat.activity")) lastOutputTurn = turnID;
		if (turnID && event.type === "chat.turn_started") {
			liveTurn = turnID;
			const turn = currentTurn!;
			turn.state = "running";
			turn.startedAt = event.createdAt;
			turnStartSequences.set(turnID, event.sequence);
			delete turn.usageLimit;
			if (turn.plan?.steps.length && !turn.plan.earlier) {
				// The attempt that made the plan is over. Its plan stays where it ended, until this attempt sends one.
				const row: ConversationActivity = {
					kind: "activity",
					id: `cloud-earlier-plan-${turnID}`,
					turnId: turnID,
					sequence: event.sequence,
					revision: event.sequence,
					activityKind: "plan",
					status: "completed",
					summary: "Plan",
					detail: { event: "plan", steps: turn.plan.steps, explanation: turn.plan.explanation, earlier: true },
					createdAt: event.createdAt,
				};
				earlierPlans.set(turnID, row);
				items.push(row);
				turn.plan = { ...turn.plan, earlier: true };
			}
			startedTurns.add(turnID);
			// A worker took it: the agent was given the message, so a failure is
			// one a retry may send again (retryTurn refuses any other).
			turn.providerTurnId = turnID;
			// A new attempt (a retry, a new worker) waits for its own agent.
			agentTurns.delete(turnID);
			/** chat.turn_started: the epoch of the worker that took the turn. */
			const epoch = payload.workerEpoch;
			if (typeof epoch === "number") {
				turnEpochs.set(turnID, epoch);
				// The worker that took a turn is connected, unless a newer one
				// connected since: a page that begins after the connection still
				// knows the current worker.
				if (currentEpoch === undefined || epoch > currentEpoch) currentEpoch = epoch;
			} else turnEpochs.delete(turnID);
			continue;
		}
		if (turnID && event.type === "chat.turn_capabilities") {
			agentTurns.add(turnID);
			const epoch = turnEpochs.get(turnID);
			if (epoch !== undefined) agentEpochs.add(epoch);
			capabilityTurns.add(turnID);
			if (payload.steering === true) steerableTurns.add(turnID);
			continue;
		}
		if (turnID && !agentTurns.has(turnID) && (event.type === "chat.assistant_delta" || event.type === "chat.activity" || event.type === "chat.approval_requested")) {
			agentTurns.add(turnID);
			const epoch = turnEpochs.get(turnID);
			if (epoch !== undefined) agentEpochs.add(epoch);
		}
		if (event.type === "chat.assistant_delta") {
			const text = assistantDeltaText(payload, session.harness);
			if (!text) continue;
			const { itemId: itemID, attempt } = payload;
			const steered = turnID ? (steers.get(turnID) ?? 0) : 0;
			const replyScope = turnID ?? `event-${event.sequence}`;
			const itemKey = typeof itemID === "string" ? itemID : "reply";
			const attemptId = typeof attempt === "number" && attempt > 1 ? attempt : 1;
			// A worker may name its reply items the same on every attempt of a turn, and each attempt's reply is its own.
			// Ahead of the turn, which never starts with it, so no item id can make two attempts' keys the same.
			const laterAttempt = attemptId > 1 ? `attempt-${attemptId}-` : "";
			const cached = lastAssistant?.scope === replyScope && lastAssistant.item === itemKey && lastAssistant.attempt === attemptId && lastAssistant.steer === steered;
			const key = cached ? "" : `${replyScope.length}:${replyScope}:${attemptId}:${steered}:${itemKey}`;
			const previous = cached ? lastAssistant!.message : assistants.get(key);
			if (previous && previous.sequence > (lastAnswer.get(replyScope) ?? -1)) {
				if (!cached) lastAssistant = { scope: replyScope, item: itemKey, attempt: attemptId, steer: steered, message: previous };
				previous.text += text;
				previous.streaming = true;
				previous.revision += 1;
				if (retries.size) lastUpdated.set(previous, event.sequence);
				continue;
			}
			const assistantKey = `${laterAttempt}${replyScope}:${itemKey}${steered ? `:steer-${steered}` : ""}`;
			const message: ConversationMessage = {
				kind: "message",
				id: previous ? `cloud-assistant-${assistantKey}:answer-${event.sequence}` : `cloud-assistant-${assistantKey}`,
				turnId: turnID,
				sequence: event.sequence,
				revision: 1,
				role: "assistant",
				origin: "provider",
				text,
				streaming: true,
				createdAt: event.createdAt,
			};
			assistants.set(key, message);
			lastAssistant = { scope: replyScope, item: itemKey, attempt: attemptId, steer: steered, message };
			const replies = repliesByTurn.get(replyScope);
			if (replies) replies.push(message);
			else repliesByTurn.set(replyScope, [message]);
			items.push(message);
			continue;
		}

		/**
		 * chat.turn_interrupted: why a turn ended before it started (deleted,
		 * interface_switch, steered), or session_ended for a turn its session's end cut
		 * off; chat.turn_aborted: author_cannot_write for a message the control plane
		 * did not run, usage_limit for a turn its agent's own usage limit stopped.
		 */
		if (turnID && (event.type === "chat.turn_completed" || event.type === "chat.turn_interrupted" || event.type === "chat.turn_aborted")) {
			const turn = currentTurn!;
			// Not running any more, but whether it completed, failed or was stopped is still to be read.
			if (payload.synthetic === true) {
				if (turn.state === "running" || turn.state === "queued") turn.state = "recovered";
				continue;
			}
			turn.state = event.type === "chat.turn_completed" ? "completed" : event.type === "chat.turn_interrupted" ? "interrupted" : "failed";
			turn.completedAt = event.createdAt;
			// The session ended under the turn: nobody stopped it. A control plane
			// that predates reasons sends none, which keeps reading as a Stop.
			if (event.type === "chat.turn_interrupted" && payload.reason === "session_ended") {
				turn.sessionEnded = sessionEndedBy(payload.endedBy, viewerUserId);
			} else {
				delete turn.sessionEnded;
			}
			// A person's Stop carries no reason; the control plane names who stopped
			// it, so a teammate's Stop does not read as the viewer's own.
			const stoppedBy = event.type === "chat.turn_interrupted" && payload.reason === undefined ? turnStoppedBy(payload.stoppedBy, viewerUserId) : undefined;
			if (stoppedBy) turn.stoppedBy = stoppedBy;
			else delete turn.stoppedBy;
			const error = payload.error;
			turn.errorMessage = typeof error === "string" ? error : undefined;
			// The cloud sends a quota refusal as its raw failure and never marks it,
			// so the turn is marked here: it then reads as a usage limit, with the
			// provider's sentence instead of the transport dump.
			const limit = turn.state === "failed" && turn.errorMessage ? usageLimitSentence(turn.errorMessage) : undefined;
			// A control plane that holds the turn at its agent's limit marks it, with the reset it read.
			const markedLimit = event.type === "chat.turn_aborted" && payload.reason === "usage_limit";
			/** chat.turn_aborted of reason usage_limit: when the limit resets, when the provider said. */
			const resetsAt = markedLimit ? payload.resetsAt : undefined;
			if (limit || markedLimit) {
				if (limit) turn.errorMessage = limit;
				turn.usageLimit = { autoResume: false, ...(typeof resetsAt === "string" ? { resetsAt } : {}) };
			} else if (turn.state === "failed" && turn.errorMessage) {
				// Any other failed ACP prompt shows the agent's own words, never the
				// worker's JSON-RPC envelope or the adapter's stderr.
				turn.errorMessage = cloudTurnFailureMessage(turn.errorMessage) || undefined;
			}
			const restated = restatedFailures.get(turnID) ?? [];
			for (const message of repliesByTurn.get(turnID) ?? []) {
				// The attempt is over, so its replies are whole; a later attempt streams its own.
				message.streaming = false;
				if (turn.state === "failed" && turn.errorMessage && !restated.some((entry) => entry.message === message) && sameSentence(message.text, turn.errorMessage)) {
					restated.push({ message, failure: turn.errorMessage });
				}
			}
			if (restated.length > 0) restatedFailures.set(turnID, restated);
			// No agent started on it: its prompt is loaded with no start after it
			// (a turn starts after its prompt), or it ended at attempt 0, never
			// claimed, which holds on a page without its prompt too.
			// The control plane marks a message it did not run (reason
			// author_cannot_write), which holds on a page holding only its end.
			const notRun = event.type === "chat.turn_aborted" && payload.reason === "author_cannot_write";
			const neverStarted = notRun || (!startedTurns.has(turnID) && (promptedTurns.has(turnID) || payload.attempt === 0));
			if (event.type === "chat.turn_interrupted" && (payload.reason === "deleted" || payload.reason === "steered")) {
				// Deleted: the person took the queued message back. Steered: it
				// went into the running turn instead, where its chat.turn_steered
				// row shows it.
				// The person took the queued message back: it leaves the
				// conversation, as a local chat drops a queued message deleted from
				// its dock. Any other ending (a switch to the terminal, an older
				// event, a reason this desktop does not know) keeps the person's
				// text, shown interrupted as local shows a queue its Stop ended.
				turn.state = "cancelled";
				delete turn.startedAt;
				withdrawnTurns.add(turnID);
			} else if (neverStarted) {
				// Ended before it ran: it did no work to time (a page without its
				// prompt took its first event for its start).
				delete turn.startedAt;
				if (event.type === "chat.turn_aborted") {
					// Refused when its turn came: not run, with the reason, rather than
					// a run that failed.
					turn.notRun = true;
					if (turn.errorMessage) {
						const reason = turn.errorMessage.replace(/^Not run:\s*/i, "");
						turn.errorMessage = reason.charAt(0).toUpperCase() + reason.slice(1);
					}
				}
			}
			continue;
		}

		if (event.type === "chat.approval_requested") {
			const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
			const summary = typeof payload.summary === "string" ? payload.summary : "Permission required";
			const decisions = Array.isArray(payload.decisions)
				? payload.decisions.filter(
						(
							value,
						): value is {
							id: string;
							label: string;
							kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
						} => Boolean(value && typeof value === "object" && typeof value.id === "string" && typeof value.label === "string"),
					)
				: [];
			if (requestId) {
				const activity: ConversationActivity = {
					kind: "activity",
					id: `cloud-approval-${requestId}`,
					turnId: turnID,
					sequence: event.sequence,
					revision: 1,
					activityKind: "approval",
					status: "pending",
					summary,
					requestId,
					decisions,
					detail: {
						method: "ACP session/request_permission",
						toolKind: typeof payload.toolKind === "string" ? payload.toolKind : undefined,
						subjectKind: APPROVAL_SUBJECT_KINDS.find((kind) => kind === payload.subjectKind),
					},
					createdAt: event.createdAt,
				};
				approvals.set(requestId, activity);
				items.push(activity);
			}
			continue;
		}
		if (event.type === "chat.approval_decided") {
			const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
			const activity = approvals.get(requestId);
			if (activity) {
				activity.status = "completed";
				activity.revision += 1;
				activity.detail = { ...activity.detail, decision: typeof payload.decision === "string" ? payload.decision : undefined };
			}
			continue;
		}
		if (event.type === "chat.input_requested") {
			const activity = cloudInputActivity(event, turnID, session.kind === "orchestrator");
			if (activity && !inputs.has(activity.requestId!)) {
				inputs.set(activity.requestId!, activity);
				items.push(activity);
			}
			continue;
		}
		if (event.type === "chat.input_resolved") {
			const activity = inputs.get(typeof payload.requestId === "string" ? payload.requestId : "");
			const answered = (
				payload as {
					action?: unknown;
				}
			).action;
			const action = answered === "accept" || answered === "decline" || answered === "cancel" ? answered : undefined;
			if (activity && action && !activity.inputResponse) {
				const content = (
					payload as {
						content?: unknown;
					}
				).content;
				activity.status = "resolved";
				activity.inputResponse =
					action === "accept" && content && typeof content === "object" && !Array.isArray(content) ? { action, content: content as Record<string, unknown> } : { action };
				if (typeof payload.slackPlace === "string") activity.inputResponse.slackPlace = payload.slackPlace;
				const id = activity.requestId!;
				if (activity.detail?.inputAsync && activity.inputResponse.content && !deliveredAnswers.has("input-answer:" + id)) {
					const text = inputAnswerText(activity.inputResponse.content, activity.detail.schema?.properties);
					if (text && currentTurn?.state === "running") {
						items.push(answerRow(id, text, turnID, event.sequence, event.createdAt));
						if (turnID) lastAnswer.set(turnID, event.sequence);
						lastAssistant = undefined;
					}
				}
				activity.revision += 1;
			}
			continue;
		}
		// What a V2 orchestrator told the user, what an orchestrator mentioned here answered, what it sent or could not send in Slack, where the chat changed between V1 and V2, and a subagent's start: none needs a turn.
		if (event.type === "chat.activity") {
			const value = (payload.activity ?? {}) as {
				id?: unknown;
				kind?: unknown;
				summary?: unknown;
				detail?: {
					event?: unknown;
					orchestratorMessage?: unknown;
					slackSent?: unknown;
					botReply?: unknown;
					action?: unknown;
					subagent?: unknown;
				};
			};
			const started = value.kind === "ao_action" && value.detail?.action === "session.spawned" && value.detail.subagent === true;
			const told = value.kind === "system" && value.detail?.event === "orchestrator_message" ? cloudOrchestratorMessage(value.detail.orchestratorMessage) : undefined;
			const switched = value.kind === "system" && (value.detail?.event === "orchestrator.v1" || value.detail?.event === "orchestrator.v2") ? value.detail.event : undefined;
			const answered = value.kind === "system" && value.detail?.event === "bot_reply" ? cloudBotReply(value.detail.botReply) : undefined;
			const slackSent = value.kind === "system" && value.detail?.event === "slack_sent" ? slackSentOf(value.detail.slackSent) : undefined;
			const slackNeeded = value.kind === "system" && value.detail?.event === SLACK_NEEDED_EVENT ? value.detail.event : undefined;
			if ((told || answered || switched || started || slackSent || slackNeeded) && typeof value.id === "string") {
				const key = `${turnID ?? "session"}:${value.id}`;
				if (activities.has(key)) continue;
				const activity: ConversationActivity = {
					kind: "activity",
					id: `cloud-activity-${key}`,
					...(turnID ? { turnId: turnID } : {}),
					sequence: event.sequence,
					revision: 1,
					activityKind: started ? "ao_action" : "system",
					status: "completed",
					summary: told?.text ?? (typeof value.summary === "string" ? value.summary : ""),
					detail: told ? { event: "orchestrator_message", orchestratorMessage: told } : answered ? { event: "bot_reply", botReply: answered } : slackSent ? { event: "slack_sent", slackSent } : started ? (value.detail as ConversationActivity["detail"]) : { event: switched ?? slackNeeded },
					createdAt: event.createdAt,
				};
				activities.set(key, activity);
				items.push(activity);
				continue;
			}
		}
		if (turnID && event.type === "chat.activity") {
			const raw = payload.activity;
			if (!raw || typeof raw !== "object") continue;
			const value = raw as Record<string, unknown>;
			if (typeof value.id !== "string" || typeof value.kind !== "string") continue;
			const rawDetail = value.detail && typeof value.detail === "object" ? (value.detail as Record<string, unknown>) : {};
			const detail: ActivityDetail = value.kind === "turn_plan" || value.kind === "usage" || value.kind === "turn_diff" ? rawDetail : safeDetail(rawDetail);
			if (value.kind === "quick_replies") {
				currentTurn!.quickReplies = cloudQuickReplies(rawDetail, event.sequence);
				continue;
			}
			// The worker re-sends the whole plan as it changes; the turn keeps the newest.
			if (value.kind === "turn_plan") {
				const plan = cloudPlan(detail);
				if (plan) {
					currentTurn!.plan = plan;
					const left = earlierPlans.get(turnID);
					if (left) items.splice(items.indexOf(left), 1);
					earlierPlans.delete(turnID);
				}
				continue;
			}
			if (value.kind === "plan" && detail.steps?.length) currentTurn!.plan = { explanation: detail.explanation, steps: detail.steps };
			if (value.kind === "usage") {
				usage = cloudUsage(detail) ?? usage;
				continue;
			}
			if (value.kind === "turn_diff") {
				if (typeof detail.diff === "string") {
					const files = cloudTurnDiff(detail.diff);
					currentTurn!.diff = { files, truncated: detail.truncated === true };
					turnPatches.set(turnID, files);
				}
				continue;
			}
			if (value.kind === "system" && detail.event === "provider.failure" && typeof value.summary === "string") {
				const key = `${turnID}:${value.id}`;
				let previous = activities.get(key);
				if (previous && value.status !== "completed" && (previous.status === "completed" || retryResumed(previous, retries.get(previous)!))) {
					previous.status = "completed";
					previous.revision++;
					previous = undefined;
				}
				if (previous) {
					previous.summary = value.summary;
					previous.detail = { event: "provider.failure", text: typeof detail.text === "string" ? detail.text : undefined };
					previous.status = value.status === "completed" ? "completed" : "running";
					previous.revision++;
					retries.set(previous, event.sequence);
					continue;
				}
				const activity: ConversationActivity = {
					kind: "activity",
					id: `cloud-activity-${key}`,
					turnId: turnID,
					sequence: event.sequence,
					revision: 1,
					activityKind: "system",
					status: value.status === "completed" ? "completed" : "running",
					summary: value.summary,
					detail: { event: "provider.failure", text: typeof detail.text === "string" ? detail.text : undefined },
					createdAt: event.createdAt,
				};
				activities.set(key, activity);
				retries.set(activity, event.sequence);
				items.push(activity);
				continue;
			}
			// The worker's one turn notice: the approval mode it ran in place of
			// one the turn's model does not offer. Only its words are kept, so a
			// worker row can never name a page or artifact this desktop would open.
			// A page the agent rendered (ao render, html_render) is the one
			// exception: the control plane records it, and it is framed only when
			// it names a render of this session, which the control plane serves.
			if (value.kind === "system") {
				const key = `${turnID}:${value.id}`;
				if (activities.has(key)) continue;
				const render = detail.event === "render" && detail.render && typeof detail.render === "object" ? (detail.render as Record<string, unknown>) : undefined;
				if (render) {
					const activity: ConversationActivity = {
						kind: "activity",
						id: `cloud-activity-${key}`,
						turnId: turnID,
						sequence: event.sequence,
						revision: 1,
						activityKind: "system",
						status: "completed",
						summary: typeof render.title === "string" ? render.title : "",
						detail: { event: "render", render },
						createdAt: event.createdAt,
					};
					activities.set(key, activity);
					items.push(activity);
					continue;
				}
				if (detail.event !== "approval_mode.substituted" || typeof value.summary !== "string") continue;
				const activity: ConversationActivity = {
					kind: "activity",
					id: `cloud-activity-${key}`,
					turnId: turnID,
					sequence: event.sequence,
					revision: 1,
					activityKind: "system",
					status: "completed",
					summary: value.summary,
					detail: { event: "approval_mode.substituted" },
					createdAt: event.createdAt,
				};
				activities.set(key, activity);
				items.push(activity);
				continue;
			}
			if (!["command", "file_change", "reasoning", "plan", "mcp_tool", "error"].includes(value.kind)) continue;
			const previous = lastActivity?.turnId === turnID && lastActivity.providerItemId === value.id ? lastActivity : activities.get(`${turnID}:${value.id}`);
			if (previous) lastActivity = previous;
			if (previous) {
				previous.status = settledCloudActivityStatus(value.status);
				previous.summary = typeof value.summary === "string" ? value.summary : previous.summary;
				previous.detail = { ...previous.detail, ...detail };
				if (typeof detail.textDelta === "string") previous.detail.text = (previous.detail.text ?? "") + detail.textDelta;
				if (typeof detail.outputDelta === "string") {
					previous.detail.output = (previous.detail.output ?? "") + detail.outputDelta;
					previous.detail.outputSource = "stream";
					previous.detail.outputMayBePartial = true;
				}
				previous.revision++;
				if (retries.size) lastUpdated.set(previous, event.sequence);
			} else {
				detail.text = typeof detail.textDelta === "string" ? detail.textDelta : detail.text;
				detail.output = typeof detail.outputDelta === "string" ? detail.outputDelta : typeof detail.output === "string" ? detail.output : undefined;
				const activity: ConversationActivity = {
					kind: "activity",
					id: `cloud-activity-${turnID}:${value.id}`,
					turnId: turnID,
					sequence: event.sequence,
					// The provider's own item id, which a subagent's steps name as their parent.
					providerItemId: value.id,
					revision: 1,
					activityKind: value.kind as ConversationActivity["activityKind"],
					status: settledCloudActivityStatus(value.status),
					summary: typeof value.summary === "string" ? value.summary : value.kind,
					detail,
					createdAt: event.createdAt,
				};
				activities.set(`${turnID}:${value.id}`, activity);
				lastActivity = activity;
				items.push(activity);
			}
			continue;
		}
		if (event.type === SCRIPT_STEP_EVENT) {
			const runId = parseScriptStepPayload(event.payload)?.runId;
			const run = runId ? scriptRuns.get(runId) : undefined;
			if (run && !placedRuns.has(run.runId)) {
				placedRuns.add(run.runId);
				const activity: ConversationActivity = { ...scriptRunActivity(run, event.createdAt), sequence: runSequence(run) };
				// Moved above the first prompt: insert it there too, so it leads a
				// prompt with no turn id (both then share one turn-less timeline
				// group, kept in item order) as well as one with a turn id.
				const before = activity.sequence < run.firstSequence ? items.findIndex((item) => item.sequence > activity.sequence) : -1;
				if (before >= 0) items.splice(before, 0, activity);
				else items.push(activity);
			}
			continue;
		}
		if (event.type === "session.model_unavailable") {
			const activity = settingNotice(event);
			if (activity) items.push(activity);
			continue;
		}
		if (event.type === "session.effort_unavailable" || event.type === "session.reviewer_model_unavailable") {
			const activity = settingNotice(event);
			if (activity) items.push(activity);
			continue;
		}
		if (event.type === "chat.agent_switched") {
			const activity = agentSwitchedActivity(event);
			if (!activity) continue;
			// A message sent while the switch ran was held for the new agent, which
			// answers it: the line goes above it, where a local switch (done before
			// the message is sent) draws it.
			const held = items.findIndex((item) => item.kind === "message" && item.role === "user" && item.turnId !== undefined && turns.get(item.turnId)?.state === "queued");
			if (held >= 0) {
				activity.sequence = items[held].sequence - 0.5;
				items.splice(held, 0, activity);
			} else {
				items.push(activity);
			}
			continue;
		}
		if (event.type === "workspace.setup") {
			// The newest setup run that began before this summary is the run it summarizes.
			let covering = -1;
			for (let index = 0; index < unclaimedSetupRuns.length; index++) {
				if (unclaimedSetupRuns[index].firstSequence < event.sequence) covering = index;
			}
			if (covering >= 0) {
				unclaimedSetupRuns.splice(covering, 1);
				continue;
			}
			items.push(projectSetupActivity(event));
			continue;
		}
		const steer = steerKey(event);
		if (steer) {
			if (event.type === "chat.turn_steer_requested") pendingSteers.set(steer, event);
			else pendingSteers.delete(steer);
		}
		const text = eventText(event);
		// A message of only files has no text.
		const attachments = event.type === "chat.user_message" || event.type === "chat.turn_steered" ? eventAttachments(event) : [];
		if (!text && attachments.length === 0) continue;
		if (event.type === "chat.user_message") {
			const automation = payload.origin === "automation";
			// A person's message with quotes or file captures reads as they typed it,
			// with the captures beside it; the agent got them inlined.
			const content = automation ? undefined : eventContent(payload);
			const senderSessionId = typeof payload.senderSessionId === "string" && payload.senderSessionId ? payload.senderSessionId : undefined;
			const senderProjectId = senderSessionId && typeof payload.senderProjectId === "string" ? payload.senderProjectId : undefined;
			const senderDisplayName = (automation || senderSessionId) && typeof payload.senderDisplayName === "string" ? payload.senderDisplayName : undefined;
			// A pull request event (failing CI, a review, merge conflicts) draws as that event.
			const pullRequestEvent = automation ? cloudPullRequestAutomation(payload.automation) : undefined;
			const message: ConversationMessage = {
				kind: "message",
				id: `cloud-event-${event.sequence}`,
				sequence: event.sequence,
				revision: 1,
				turnId: turnID,
				role: "user",
				origin: automation ? "automation" : "human",
				authorName: automation ? undefined : promptAuthorName(payload, viewerUserId),
				text: shownMessageText(payload, text, automation, content !== undefined),
				...(content ? { content } : {}),
				senderLabel: automation && typeof payload.senderLabel === "string" ? payload.senderLabel : undefined,
				senderSessionId,
				senderProjectId,
				senderDisplayName,
				// The note that asks a new orchestrator to open its chat, and a message from Slack, are known by this.
				...(typeof payload.clientMessageId === "string" && (automation || isSlackMessageId(payload.clientMessageId) || deliveredAnswers.has(payload.clientMessageId)) ? { clientMessageId: payload.clientMessageId } : {}),
				...(typeof payload.slackPlace === "string" ? { slackPlace: payload.slackPlace } : {}),
				...(automation ? {} : mentionsOf(payload)),
				...(automation ? {} : fromAsideItem(payload)),
				...(pullRequestEvent ? { pullRequestEvent } : {}),
				...(attachments.length > 0 ? { cloudAttachments: attachments } : {}),
				/** chat.user_message: a Continue after a Stop. */
				...(payload.continuation === true ? { continuation: true } : {}),
				streaming: false,
				delivery: "accepted",
				createdAt: event.createdAt,
			};
			items.push(message);
			if (!automation && turnID) humanMessages.set(turnID, message);
			continue;
		}
		if (!text && attachments.length === 0) continue;
		if (event.type === "chat.turn_steer_requested" || event.type === "chat.turn_steer_failed") continue;
		if (event.type === "chat.turn_steered") {
			if (turnID) steers.set(turnID, (steers.get(turnID) ?? 0) + 1);

			const clientMessageID = payload.clientMessageId;
			const steerMentions = mentionsOf(payload);
			// A steer of only files names them in its text, for a client that shows text alone.
			const queuedTurnID = queuedSteerTurnID(event);
			// A queued message reads as it did in the queue, not as the agent's text.
			const quoted = queuedTurnID ? humanMessages.get(queuedTurnID) : undefined;
			const quotedContent = quoted?.content?.length ? quoted.content : undefined;
			if (queuedTurnID && quoted?.clientMessageId?.startsWith("input-answer:")) withdrawnTurns.add(queuedTurnID);
			let steerText = text ?? "";
			if (quoted) steerText = quoted.text;
			else if (attachments.length > 0 && payload.displayText === "") steerText = "";
			const steerAside = steerMentions.asideId ?? (typeof clientMessageID === "string" ? steerAsides.get(clientMessageID) : undefined);
			items.push({
				kind: "activity",
				id: `cloud-steer-${steer ?? event.sequence}`,
				turnId: turnID,
				sequence: event.sequence,
				revision: 1,
				activityKind: "system",
				status: "completed",
				summary: `Steered: ${text ?? ""}`,
				detail: {
					event: "steer",
					queuedTurnId: queuedTurnID,
					text: steerText,
					...(attachments.length > 0 ? { cloudAttachments: attachments } : {}),
					...steerOrigin(payload),
					authorName: promptAuthorName(payload, viewerUserId),
					clientMessageId: quoted?.clientMessageId?.startsWith("input-answer:") || isSlackMessageId(quoted?.clientMessageId) ? quoted?.clientMessageId : typeof clientMessageID === "string" ? clientMessageID : undefined,
					...(quoted?.slackPlace ? { slackPlace: quoted.slackPlace } : {}),
					// Deleted while the agent was taking it: it got the message anyway.
					...(payload.deleteRequested === true ? { deliveredBeforeDelete: true } : {}),
					...steerMentions,
					...(steerAside ? { asideId: steerAside } : {}),
					...(quotedContent ? { content: quotedContent } : {}),
				},
				createdAt: event.createdAt,
			});
			continue;
		}
	}
	// A file change gets its patch from the turn's diff when the worker sent one.
	for (const activity of activities.values()) {
		if (activity.activityKind !== "file_change" || !activity.turnId || !Array.isArray(activity.detail?.files)) continue;
		const files = activity.detail.files;
		if (!files.every((file): file is FileChangeFile => typeof file === "object" && file !== null && "path" in file)) continue;
		const patches = turnPatches.get(activity.turnId) ?? [];
		activity.detail.files = files.map((file) => {
			const match = patches.find((patch) => patch.path === file.path);
			return match ? { ...file, patch: file.patch ?? match.patch } : file;
		});
	}
	// A retry settles once the agent carries on in its turn, or the turn ends, as local Chat's.
	for (const [retry, through] of retries) {
		if (retry.status !== "running" || !retry.turnId) continue;
		const turnState = turns.get(retry.turnId)?.state;
		// Only the agent's own progress counts: a later error or retry notice is not it carrying on.
		const resumed = retryResumed(retry, through);
		if (turnState === "running" && !resumed) continue;
		retry.status = turnState === "failed" && !resumed ? "failed" : "completed";
		retry.revision++;
	}
	for (const [retry, through] of retries) {
		if (retry.status !== "running") retry.id += `:${through}`;
	}
	for (const activity of activities.values()) {
		const turnState = activity.turnId ? turns.get(activity.turnId)?.state : undefined;
		if (activity.status === "running" && activity.turnId && turnState !== "running") {
			activity.status = unfinishedCloudActivityStatus(turnState);
			activity.revision++;
		}
	}
	for (const [turnId, replies] of repliesByTurn) {
		if (turns.get(turnId)?.state === "running") continue;
		for (const message of replies) message.streaming = false;
	}
	for (const input of inputs.values()) {
		if (input.status === "pending" && !input.detail?.inputAsync && input.turnId && turns.get(input.turnId)?.state !== "running") {
			input.status = "cancelled";
			input.revision += 1;
		}
	}
	for (const approval of approvals.values()) {
		if (approval.status === "pending" && approval.turnId && ["completed", "interrupted", "failed"].includes(turns.get(approval.turnId)?.state ?? "")) {
			approval.status = "cancelled";
			approval.revision += 1;
		}
	}
	const steering: ConversationActivity[] = [];
	const lastSequence = Math.floor(events.at(-1)?.sequence ?? 0);
	for (const [key, event] of pendingSteers) {
		const payload = eventPayload(event);
		const turnID = turnIdOf(event);
		const queuedTurnID = queuedSteerTurnID(event);
		const message = queuedTurnID ? humanMessages.get(queuedTurnID) : undefined;
		const answer = message?.clientMessageId?.startsWith("input-answer:");
		if (!turnID || turns.get(turnID)?.state !== "running" || (!answer && queuedSteerStale(event, now))) continue;
		if (queuedTurnID ? !message || turns.get(queuedTurnID)?.state !== "queued" : payload.origin === "automation") continue;
		if (message) {
			const queued = queuedTurnID ? turns.get(queuedTurnID) : undefined;
			if (queued) queued.steering = true;
		}
		const steerText = message ? message.text : (eventText(event) ?? "");
		steering.push({
			kind: "activity",
			id: `cloud-steer-${isSlackMessageId(message?.clientMessageId) ? key : (message?.clientMessageId ?? key)}`,
			turnId: turnID,
			sequence: answer ? event.sequence : lastSequence + 0.5 + steering.length / 1000,
			revision: 0,
			activityKind: "system",
			status: "completed",
			summary: steerText,
			detail: {
				event: "steer",
				pending: true,
				text: steerText,
				origin: "human",
				clientMessageId: message?.clientMessageId ?? key,
				...(message
					? { queuedTurnId: queuedTurnID, authorName: message.authorName, cloudAttachments: message.cloudAttachments, mentions: message.mentions, asideId: message.asideId, content: message.content }
					: mentionsOf(payload)),
			},
			createdAt: event.createdAt,
		});
	}
	for (const source of hiddenRetrySources) {
		const turn = turns.get(source);
		if (turn) turn.hasRetryAttempt = true;
	}
	// Each turn's state is the control plane's (see turnLifecycle.ts): a message
	// stays queued until a worker takes it, however the session looks.
	const orderedTurns = [...turns.values()];
	cloudHeldUsageLimit(session, turns, humanMessages);
	// A running turn no agent has taken yet (sent while the session starts, or
	// taken by a worker still checking out) reads as getting ready. A worker
	// that never reports capabilities finished a turn without them; its turns
	// read as running from their start, as before. That goes by worker: a newer
	// one that reports them still shows its own start. A turn whose worker is
	// not known (one too old to say) goes by every such turn.
	const silentEpochs = new Set<number>();
	let silentUnknownWorker = false;
	for (const turn of orderedTurns) {
		if (turn.state !== "completed" || !startedTurns.has(turn.id) || capabilityTurns.has(turn.id)) continue;
		const epoch = turnEpochs.get(turn.id);
		if (epoch === undefined) silentUnknownWorker = true;
		else silentEpochs.add(epoch);
	}
	for (const turn of orderedTurns) {
		if ((turn.state !== "running" && turn.state !== "queued") || agentTurns.has(turn.id)) continue;
		// A turn a worker took goes by that worker; one no worker has taken
		// yet, by the connected worker, if any (a paused session's worker is
		// gone, so its turn waits for the next one).
		const epoch = turnEpochs.get(turn.id) ?? (session.runtimeConnected ? currentEpoch : undefined);
		if (epoch === undefined ? silentUnknownWorker : silentEpochs.has(epoch) || agentEpochs.has(epoch)) continue;
		turn.agentPending = true;
	}
	const activeTurn = orderedTurns.find((turn) => turn.state === "running");
	// A cloud Claude worker also sends its quota refusal, or the API error that
	// failed the turn, as the turn's reply. A local turn has no reply there, only
	// the outcome carrying the sentence, so the echo is dropped and the two read
	// the same. A reply that says more than the failure stays.
	const echoesLimit = (item: ConversationItem) => {
		if (item.kind !== "message" || item.role !== "assistant" || !item.turnId) return false;
		const turn = turns.get(item.turnId);
		return Boolean(turn && (turn.usageLimit || turn.state === "failed") && turn.errorMessage && sameSentence(item.text, turn.errorMessage));
	};
	// Attempts that each ended in the same failure, or each at a usage limit, say it once, for the latest.
	const sameFailure = (a: string, b: string) => sameSentence(a, b) || Boolean(usageLimitSentence(a) && usageLimitSentence(b));
	const repeatedFailures = new Set<ConversationItem>(
		[...restatedFailures.values()].flatMap((restated) => {
			// An older event names no attempt, so a later attempt may have added to a reply noted here.
			const still = restated.filter(({ message, failure }) => sameSentence(message.text, failure));
			return still.filter((entry, index) => still.slice(index + 1).some((later) => sameFailure(entry.failure, later.failure))).map(({ message }) => message);
		}),
	);
	const hasFailure = orderedTurns.some((turn) => (turn.usageLimit || turn.state === "failed") && turn.errorMessage);
	// A withdrawn message shows nowhere: not its bubble, its files or its edits.
	const visible =
		withdrawnTurns.size || repeatedFailures.size || hasFailure
			? items.filter((item) => !(item.turnId && withdrawnTurns.has(item.turnId)) && !repeatedFailures.has(item) && !echoesLimit(item))
			: items;
	const timeline = steering.length ? [...visible, ...steering] : visible;
	if (steering.some((item) => item.sequence <= lastSequence)) timeline.sort((a, b) => a.sequence - b.sequence);
	return {
		conversationId: `cloud:${session.id}`,
		sessionId: session.id,
		harness: session.harness,
		mode: "chat",
		turns: orderedTurns,
		items: timeline,
		latestSequence: lastSequence,
		oldestSequence: events[0]?.sequence ?? 1,
		hasMoreBefore: partial,
		capabilities: activeTurn && steerableTurns.has(activeTurn.id) ? ["steer"] : [],
		continueTurnId: cloudContinueTurnId(orderedTurns, turnEnds),
		...(usage ? { usage } : {}),
		...(compactedAt ? { compactedAt } : {}),
	};
}

// By each turn's last event, not first: a partial page can load a later turn's queued prompt before an earlier turn's end.
export function cloudContinueTurnId(turns: readonly Pick<ConversationTurn, "id" | "state" | "startedAt">[], turnEnds: ReadonlyMap<string, number>): string {
	if (turns.some((turn) => turn.state === "queued" || turn.state === "running")) return "";
	let latest: (typeof turns)[number] | undefined;
	for (const turn of turns) {
		if (turn.state === "cancelled" || (turn.state === "interrupted" && turn.startedAt === undefined)) continue;
		if (!latest || (turnEnds.get(turn.id) ?? 0) >= (turnEnds.get(latest.id) ?? 0)) latest = turn;
	}
	return latest?.state === "interrupted" ? latest.id : "";
}

function settingNotice(event: CloudClientEvent): ConversationActivity | undefined {
	const payload = eventPayload(event);
	const effort = event.type === "session.effort_unavailable";
	const value = effort ? payload.effort : payload.model;
	if (typeof value !== "string" || !value.trim()) return undefined;
	return {
		kind: "activity",
		id: `${event.type === "session.model_unavailable" ? "cloud-model-unavailable" : "cloud-setting-unavailable"}-${event.sequence}`,
		sequence: event.sequence,
		revision: 1,
		activityKind: "system",
		status: "completed",
		summary: "",
		detail: { event: event.type, payload },
		createdAt: event.createdAt,
	};
}

import type {
	ActivityDetail,
	ActivityKind,
	ConversationActivity,
	ConversationItem,
	ConversationMessage,
	ConversationPlan,
	ConversationSnapshot,
	ConversationTurn,
	ConversationUsage,
	DecisionOption,
	ExcerptSnapshot,
	FileChange,
	MessageFile,
	PlanStep,
} from "../chat/types";
import { cloudAgentLabel } from "./agents";
import { effortLabel } from "../modelEffort";
import { sameSentence, usageLimitSentence } from "../chat/providerError";
import { cloudPullRequestAutomation, type PullRequestAutomation } from "../../../shared/chat/pull-request-automation";
import { accountMovedActivity, agentSwitchedActivity, placeAgentSwitched } from "./agentSwitch";
import { readInputResponse } from "../chat/inputResponse";
import { ORCHESTRATOR_MESSAGE_EVENT } from "../chat/orchestratorChat";
import { readCloudRenderRef } from "../chat/renderFrameModel";
import { QUEUED_STEER_STALE_MS } from "./queuedMessages";
import { cloudDelivery } from "./turnLifecycle";
import type { CloudClientEvent, CloudSession } from "./types";

// Projects a cloud session's durable chat events onto the phone's conversation
// model, so the existing timeline draws it. The projection follows the
// desktop's (frontend/src/renderer/components/chat/CloudSessionChatSurface.tsx
// toSnapshot) so a turn reads the same on both.

type Payload = Record<string, unknown>;

function payloadOf(event: CloudClientEvent): Payload {
	return event.payload && typeof event.payload === "object" ? event.payload as Payload : {};
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

function turnIdOf(event: CloudClientEvent): string | undefined {
	return str(payloadOf(event).turnId);
}

/** Keep only events newer than what is already held; the cursor never moves backwards. */
export function appendCloudEvents(existing: readonly CloudClientEvent[], incoming: readonly CloudClientEvent[]): CloudClientEvent[] {
	const last = existing.at(-1)?.sequence ?? 0;
	const fresh = incoming.filter((event) => event.sequence > last).sort((a, b) => a.sequence - b.sequence);
	return fresh.length ? [...existing, ...fresh] : existing as CloudClientEvent[];
}

/**
 * Both lists' events in sequence order, each once. The poll and the live
 * stream fill the same list, so either may already hold events the other is
 * about to add; a union never drops one because the other got further ahead.
 */
export function mergeCloudEvents(existing: readonly CloudClientEvent[], incoming: readonly CloudClientEvent[]): CloudClientEvent[] {
	const last = existing.at(-1)?.sequence ?? 0;
	if (incoming.every((event, index) => event.sequence > last && (index === 0 || event.sequence > incoming[index - 1].sequence))) {
		return incoming.length ? [...existing, ...incoming] : existing as CloudClientEvent[];
	}
	const bySequence = new Map<number, CloudClientEvent>();
	for (const event of existing) bySequence.set(event.sequence, event);
	let added = false;
	for (const event of incoming) {
		if (bySequence.has(event.sequence)) continue;
		bySequence.set(event.sequence, event);
		added = true;
	}
	return added ? [...bySequence.values()].sort((a, b) => a.sequence - b.sequence) : existing as CloudClientEvent[];
}

/** Split a unified git diff into per-file changes with counts. */
export function cloudTurnDiff(patch: string): FileChange[] {
	const files: FileChange[] = [];
	let current: (FileChange & { patch: string }) | undefined;
	let inHunk = false;
	for (const line of patch.replace(/\n$/, "").split("\n")) {
		if (line.startsWith("diff --git ")) {
			if (current) files.push(current);
			const path = line.match(/^diff --git a\/.+ b\/(.+)$/)?.[1];
			current = path ? { path, status: "modified", additions: 0, deletions: 0, patch: `${line}\n` } : undefined;
			inHunk = false;
		} else if (current) {
			current.patch += `${line}\n`;
			if (line.startsWith("new file mode")) current.status = "added";
			else if (line.startsWith("deleted file mode")) current.status = "deleted";
			else if (line.startsWith("rename from ")) { current.status = "renamed"; current.oldPath = line.slice(12); }
			else if (line.startsWith("rename to ")) { current.status = "renamed"; current.path = line.slice(10); }
			else if (line.startsWith("+++ b/")) current.path = line.slice(6);
			else if (line.startsWith("@@")) inHunk = true;
			else if (inHunk && line.startsWith("+")) current.additions++;
			else if (inHunk && line.startsWith("-")) current.deletions++;
		}
	}
	if (current) files.push(current);
	return files;
}

const ACTIVITY_KINDS = new Set<ActivityKind>(["command", "file_change", "reasoning", "plan", "mcp_tool"]);
/** Another conversation branch is shown: an answered message was edited, or the person switched version. */
export const CHAT_BRANCH_ACTIVATED_EVENT = "chat.branch_activated";
const ENDED = new Set(["chat.turn_completed", "chat.turn_interrupted", "chat.turn_aborted"]);
// Provider payloads are not renderer types: drop display fields that are not strings.
const STRING_FIELDS = ["text", "command", "rawCommand", "cwd", "reason", "providerToolName", "providerTitle", "server", "toolName", "namespace", "error", "progress", "explanation", "message", "url"];

function safeDetail(raw: Payload): ActivityDetail {
	const detail: ActivityDetail = { ...raw };
	for (const key of STRING_FIELDS) if (detail[key] !== undefined && typeof detail[key] !== "string") delete detail[key];
	if (Array.isArray(raw.steps)) {
		detail.steps = raw.steps.filter((step): step is { text: string; status: "pending" | "in_progress" | "completed" } =>
			!!step && typeof step === "object" && typeof (step as Payload).text === "string" && ["pending", "in_progress", "completed"].includes((step as Payload).status as string));
	} else delete detail.steps;
	if (Array.isArray(raw.files)) {
		detail.files = raw.files.flatMap((file): FileChange[] => {
			if (!file || typeof file !== "object" || typeof (file as Payload).path !== "string") return [];
			const value = file as Payload;
			const status = ["added", "modified", "deleted", "renamed"].includes(value.status as string) ? value.status as FileChange["status"] : "modified";
			return [{
				path: value.path as string, status,
				additions: typeof value.additions === "number" && Number.isFinite(value.additions) ? value.additions : 0,
				deletions: typeof value.deletions === "number" && Number.isFinite(value.deletions) ? value.deletions : 0,
				patch: typeof value.patch === "string" ? value.patch : undefined,
			}];
		});
	} else delete detail.files;
	return detail;
}

/** A worker's turn_plan activity as the turn's plan (the worker re-sends the whole plan as it changes). */
export function cloudPlan(detail: Payload): ConversationPlan | undefined {
	const raw = detail.plan;
	if (!raw || typeof raw !== "object") return undefined;
	const plan = raw as Payload;
	if (!Array.isArray(plan.steps)) return undefined;
	const steps = plan.steps.flatMap((value): PlanStep[] => {
		if (!value || typeof value !== "object") return [];
		const step = value as Payload;
		if (typeof step.text !== "string") return [];
		return [{ text: step.text, status: step.status === "in_progress" || step.status === "completed" ? step.status : "pending" }];
	});
	return {
		steps,
		...(typeof plan.explanation === "string" && plan.explanation.trim() ? { explanation: plan.explanation } : {}),
		...(plan.spansTurns === true ? { spansTurns: true } : {}),
	};
}

/** A worker's usage activity as the conversation's context use, or undefined when malformed. */
export function cloudUsage(detail: Payload): ConversationUsage | undefined {
	const raw = detail.usage;
	if (!raw || typeof raw !== "object") return undefined;
	const usage = raw as Payload;
	if (typeof usage.contextUsed !== "number") return undefined;
	const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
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

/** The files a chat.user_message event lists. */
function messageFiles(listed: unknown): MessageFile[] {
	if (!Array.isArray(listed)) return [];
	return listed.flatMap((item): MessageFile[] => {
		if (!item || typeof item !== "object") return [];
		const { id, fileName, contentType, size } = item as Payload;
		return typeof id === "string" && typeof fileName === "string" && typeof contentType === "string" && typeof size === "number"
			? [{ id, name: fileName, mimeType: contentType, size }] : [];
	});
}

/** Where in its message a quoted text sits, when the event says so. */
function excerptSnapshot(value: unknown): ExcerptSnapshot | undefined {
	const snapshot = value as Partial<ExcerptSnapshot> | null | undefined;
	return snapshot && typeof snapshot === "object" && snapshot.version === 1 && typeof snapshot.rawText === "string" ? snapshot as ExcerptSnapshot : undefined;
}

/** The quotes a person's message recorded (from the desktop): its transcript shows them beside what was typed. */
function messageQuotes(listed: unknown): ConversationMessage["content"] {
	if (!Array.isArray(listed)) return undefined;
	const quotes = listed.flatMap((value) => {
		if (!value || typeof value !== "object") return [];
		const block = value as Payload;
		return block.type === "excerpt" && typeof block.text === "string"
			? [{
				type: "excerpt", text: block.text, comment: str(block.comment), annotationId: str(block.annotationId),
				sourceMessageId: str(block.sourceMessageId), sourceRevision: typeof block.sourceRevision === "number" ? block.sourceRevision : undefined,
				snapshot: excerptSnapshot(block.snapshot),
			}]
			: [];
	});
	return quotes.length ? quotes : undefined;
}

/** What an approval asks to do, when the worker names it: wording differs for a file change and a command. */
const APPROVAL_SUBJECT_KINDS: readonly ActivityKind[] = ["command", "file_change", "mcp_tool"];

type ScriptRun = { id: string; phase: string; status: "running" | "completed" | "failed"; steps: number; total: number; command?: string; output?: string; firstSequence: number; lastSequence: number; createdAt: string };

function scriptRunActivity(run: ScriptRun): ConversationActivity {
	const phase = run.phase === "cleanup" ? "Cleanup" : "Setup";
	const summary = run.status === "running"
		? `${phase} running (${Math.min(run.steps, run.total)}/${run.total})`
		: run.status === "completed" ? `${phase} passed` : `${phase} failed`;
	return {
		kind: "activity", id: `cloud-script-run-${run.id}`, sequence: run.firstSequence, revision: run.lastSequence,
		activityKind: "command", status: run.status, summary,
		detail: { command: run.command, output: run.output, event: "workspace.script.run" },
		createdAt: run.createdAt,
	};
}

export type CloudSnapshotOptions = {
	/** The viewer's own model and settings for the composer (stored per session on the phone). */
	settings?: ConversationSnapshot["settings"];
	/**
	 * The events are the newest part of the history (older pages load on
	 * demand), so the first of them is not the session's first.
	 */
	partial?: boolean;
	/** The reader's control-plane user id: a prompt someone else sent in a shared session names them. */
	viewerUserId?: string;
	/** Turns on conversation branches not shown (getChatBranches): an edit made on the desktop left them. */
	hiddenTurnIds?: ReadonlySet<string>;
	/** When the snapshot is read, for steers of queued messages left unanswered too long. */
	now?: number;
};

function authorOf(payload: Payload, viewerUserId: string | undefined): { authorName?: string } {
	const name = promptAuthorName(payload as Record<string, unknown>, viewerUserId);
	return name ? { authorName: name } : {};
}

function orchestratorActivity(raw: unknown): Pick<ConversationActivity, "id" | "activityKind" | "summary" | "detail"> | undefined {
	const value = (raw && typeof raw === "object" ? raw : {}) as Payload;
	const id = str(value.id);
	const detail = (value.detail && typeof value.detail === "object" ? value.detail : {}) as Payload;
	const summary = str(value.summary) ?? "";
	if (id && value.kind === "ao_action" && detail.action === "session.spawned" && detail.subagent === true) return { id, activityKind: "ao_action", summary, detail: safeDetail(detail) };
	if (!id || value.kind !== "system") return undefined;
	if (detail.event === "orchestrator.v1" || detail.event === "orchestrator.v2") return { id, activityKind: "system", summary, detail: { event: detail.event } };
	if (detail.event !== ORCHESTRATOR_MESSAGE_EVENT || !detail.orchestratorMessage || typeof detail.orchestratorMessage !== "object") return undefined;
	const told = detail.orchestratorMessage as Payload;
	return { id, activityKind: "system", summary: str(told.text) ?? summary, detail: { event: ORCHESTRATOR_MESSAGE_EVENT, orchestratorMessage: told } };
}

function isFormSchema(raw: unknown): raw is NonNullable<ActivityDetail["schema"]> {
	if (!raw || typeof raw !== "object") return false;
	const { properties } = raw as Payload;
	return properties === undefined || (properties !== null && typeof properties === "object" && Object.values(properties).every((property) => property !== null && typeof property === "object"));
}

/** The name to show on a prompt in a shared session: another participant's, never the reader's own. */
export function promptAuthorName(payload: Record<string, unknown>, viewerUserId: string | undefined): string | undefined {
	if (!viewerUserId || typeof payload.authorUserId !== "string" || payload.authorUserId === viewerUserId) return undefined;
	return typeof payload.authorName === "string" && payload.authorName.trim() !== "" ? payload.authorName.trim() : undefined;
}

/**
 * The model a cloud session runs now, for its chat to name with nothing picked
 * on this phone: `currentModel` (its owner's Chat pick from any device, else
 * the model it launched with; "" for the agent's own default), as the desktop
 * reads it (cloudOrchestratorModel). Only a control plane that predates the
 * field leaves it out, and then the launch model stands in. Undefined is the
 * agent's default, which the chat names from its worker's list.
 */
export function cloudSessionModel(session: Pick<CloudSession, "model" | "currentModel">): string | undefined {
	const raw = Object.prototype.hasOwnProperty.call(session, "currentModel") ? session.currentModel : session.model;
	const model = raw?.trim() ?? "";
	return model && model.toLowerCase() !== "default" ? model : undefined;
}

/**
 * Whether the items show any of the conversation: a message, or a step of one
 * of its turns. Session and pull request updates, comments between people and
 * an edit whose message is not loaded show none of it (the desktop's
 * showsConversation).
 */
export function showsConversation(items: readonly ConversationItem[]): boolean {
	return items.some((item) => item.kind === "message" || item.turnId !== undefined);
}

/**
 * The conversation a cloud session's events describe.
 *
 * Turns come from the turn events; assistant text is concatenated per
 * turn and item; activities are merged by id; requests settle on their
 * decision or when their turn ends. The first queued turn is shown as running
 * when nothing else is, because the worker may take a moment to claim it.
 */
// Pull request feedback steered into the running turn draws as its event.
function steeredPullRequestEvent(payload: Payload): { pullRequestEvent?: PullRequestAutomation } {
	const pullRequestEvent = cloudPullRequestAutomation(payload.automation);
	return pullRequestEvent ? { pullRequestEvent } : {};
}

export function cloudConversationSnapshot(session: CloudSession, events: readonly CloudClientEvent[], options: CloudSnapshotOptions = {}): ConversationSnapshot {
	const turns = new Map<string, ConversationTurn>();
	const assistant = new Map<string, ConversationMessage>();
	/** Steers each turn has taken so far, in event order; see the assistant reply key. */
	const steers = new Map<string, number>();
	const requests = new Map<string, ConversationActivity>();
	const activities = new Map<string, ConversationActivity>();
	const patches = new Map<string, FileChange[]>();
	const steerable = new Set<string>();
	const steerRequests = new Map<string, string>();
	const withdrawn = new Set<string>();
	const runs = new Map<string, { run: ScriptRun; activity: ConversationActivity }>();
	const items: ConversationItem[] = [];
	/** Each turn's outcome, or its first event before it has one: which turn is the latest. */
	const turnEnds = new Map<string, number>();
	const hiddenRetrySources = new Set<string>();
	const prompts = new Map<string, ConversationMessage>();
	let compactedAt: string | undefined;
	let usage: ConversationUsage | undefined;
	const partial = options.partial === true;
	// A turn whose prompt is above the loaded events began before every prompt
	// here (a prompt queued while it ran sits inside it, ahead of its later
	// events): it sorts before them, in the order of its first loaded event.
	const windowStart = events[0]?.sequence ?? 0;
	const windowSpan = (events.at(-1)?.sequence ?? 0) - windowStart + 2;

	for (const event of events) {
		const payload = payloadOf(event);
		if (options.hiddenTurnIds?.has(turnIdOf(event) ?? "")) {
			// A retry on a hidden branch still used up its failed turn's one retry.
			const retryOf = event.type === "chat.user_message" ? str(payload.retryOfTurnId) : undefined;
			if (retryOf) hiddenRetrySources.add(retryOf);
			continue;
		}
		if (event.type === CHAT_BRANCH_ACTIVATED_EVENT) continue;
		if (event.type === "chat.compacted") {
			compactedAt = event.createdAt;
			items.push({
				kind: "activity", id: `cloud-compaction-${event.sequence}`, sequence: event.sequence, revision: 1,
				activityKind: "system", status: "completed", summary: "Compacted: the agent restarts from a summary",
				detail: { event: "compaction", restartsFromSummary: true }, createdAt: event.createdAt,
			});
			continue;
		}
		if (event.type === "chat.user_message_edited") {
			// A message still queued, rewritten in place. One not loaded yet comes already rewritten.
			const edited = prompts.get(turnIdOf(event) ?? "");
			if (edited && typeof payload.text === "string") {
				const files = messageFiles(payload.attachments);
				edited.text = payload.text;
				delete edited.content;
				delete edited.continuation;
				if (files.length) edited.files = files;
				else delete edited.files;
				edited.revision += 1;
			}
			continue;
		}
		if (event.type === "session.model_unavailable") {
			const model = str(payload.model)?.trim();
			if (!model) continue;
			const used = payload.reason === "plan" ? str(payload.usedModel) : undefined;
			const agent = cloudAgentLabel(str(payload.harness) ?? session.harness);
			items.push({
				kind: "activity", id: `cloud-model-unavailable-${event.sequence}`, sequence: event.sequence, revision: 1,
				activityKind: "system", status: "completed",
				summary: used ? `${model} isn't on your Google plan. Running ${used} instead.`
					: `${model} isn't available to your ${agent} account in the cloud, so this session uses the default model.`,
				detail: { event: "session.model_unavailable" }, createdAt: event.createdAt,
			});
			continue;
		}
		if (event.type === "session.effort_unavailable" || event.type === "session.reviewer_model_unavailable") {
			const model = str(payload.model)?.trim();
			const effort = str(payload.effort)?.trim();
			const account = `your ${cloudAgentLabel(str(payload.harness) ?? session.harness)} account in the cloud`;
			const isEffort = event.type === "session.effort_unavailable";
			if (isEffort ? !effort : !model) continue;
			const label = effortLabel(effort ?? "");
			items.push({
				kind: "activity", id: `cloud-setting-unavailable-${event.sequence}`, sequence: event.sequence, revision: 1,
				activityKind: "system", status: "completed",
				summary: !isEffort ? `${model} isn't available to ${account}, so reviews in this session use the default model.`
					: payload.role === "reviewer" ? `${label} effort isn't available for the reviewer's model on ${account}, so reviews use the model's default effort.`
						: `${label} effort isn't available for this session's model on ${account}, so it uses the model's default effort.`,
				detail: { event: "session.model_unavailable" }, createdAt: event.createdAt,
			});
			continue;
		}
		const turnId = turnIdOf(event);
		if (turnId && (ENDED.has(event.type) || !turnEnds.has(turnId))) turnEnds.set(turnId, event.sequence);
		if (turnId && !turns.has(turnId)) {
			// A turn starts with its prompt. One whose first event here is any other
			// began before the loaded events (a page starts inside the turn a later
			// prompt queued in, or inside a very long one): it had started.
			const startedEarlier = partial && event.type !== "chat.user_message" && event.type !== "chat.turn_started";
			const promptAbove = partial && event.type !== "chat.user_message";
			turns.set(turnId, {
				...(startedEarlier
					? { id: turnId, state: "running", requestedAt: event.createdAt, startedAt: event.createdAt }
					: { id: turnId, state: "queued", requestedAt: event.createdAt }),
				...(promptAbove ? { anchorSequence: windowStart - 1 + (event.sequence - windowStart + 1) / windowSpan } : {}),
			});
		}
		const turn = turnId ? turns.get(turnId) : undefined;
		const queuedTurnId = str(payload.queuedTurnId);
		if (queuedTurnId && event.type === "chat.turn_steer_requested") steerRequests.set(queuedTurnId, event.createdAt);
		else if (queuedTurnId && (event.type === "chat.turn_steered" || event.type === "chat.turn_steer_failed")) steerRequests.delete(queuedTurnId);

		// Who opened a turn, for an orchestrator's chat, whose own wakes are hidden.
		if (turn && event.type === "chat.user_message") {
			if (payload.origin !== "automation") turn.hasHumanPrompt = true;
			else if (!payload.agentWake) turn.hasEventPrompt = true;
			turn.retryOfTurnId = str(payload.retryOfTurnId);
		}
		if (turn && event.type === "chat.turn_started") {
			turn.state = "running";
			turn.startedAt = event.createdAt;
			// The agent was given the message, so a failure is one that can be sent again.
			turn.providerTurnId = turn.id;
			turn.completedAt = undefined;
			turn.errorMessage = undefined;
			turn.usageLimit = undefined;
			continue;
		}
		if (turn && event.type === "chat.turn_capabilities") {
			if (payload.steering === true) steerable.add(turn.id);
			continue;
		}
		if (turn && event.type === "chat.turn_interrupted" && (payload.reason === "deleted" || payload.reason === "steered")) {
			turn.state = "cancelled";
			turn.completedAt = event.createdAt;
			withdrawn.add(turn.id);
			continue;
		}
		if (turn && ENDED.has(event.type)) {
			turn.state = event.type === "chat.turn_completed" ? "completed" : event.type === "chat.turn_interrupted" ? "interrupted" : "failed";
			turn.completedAt = event.createdAt;
			turn.errorMessage = str(payload.error);
			// The cloud sends a quota refusal as its raw failure and never marks
			// it, so the turn is marked here: it then reads as a usage limit, with
			// the provider's sentence instead of the transport dump.
			const limit = turn.state === "failed" && turn.errorMessage ? usageLimitSentence(turn.errorMessage) : undefined;
			// A control plane that holds the turn at its agent's limit marks it, with the reset it read.
			const marked = event.type === "chat.turn_aborted" && payload.reason === "usage_limit";
			if (limit || marked) {
				if (limit) turn.errorMessage = limit;
				const resetsAt = marked ? str(payload.resetsAt) : undefined;
				turn.usageLimit = { autoResume: false, ...(resetsAt ? { resetsAt } : {}) };
			}
			continue;
		}
		if (event.type === "chat.approval_requested") {
			const requestId = str(payload.requestId);
			if (!requestId) continue;
			const decisions: DecisionOption[] = Array.isArray(payload.decisions)
				? payload.decisions.flatMap((value): DecisionOption[] => {
					const decision = value as Payload | null;
					if (!decision || typeof decision.id !== "string" || typeof decision.label !== "string") return [];
					return [typeof decision.kind === "string" && decision.kind ? { id: decision.id, label: decision.label, kind: decision.kind } : { id: decision.id, label: decision.label }];
				})
				: [];
			const activity: ConversationActivity = {
				kind: "activity", id: `cloud-approval-${requestId}`, turnId, sequence: event.sequence, revision: 1,
				activityKind: "approval", status: "pending", summary: str(payload.summary) ?? "Permission required",
				requestId, decisions, detail: {
					toolKind: str(payload.toolKind),
					subjectKind: APPROVAL_SUBJECT_KINDS.find((kind) => kind === payload.subjectKind),
					decisions,
				},
				createdAt: event.createdAt,
			};
			requests.set(requestId, activity);
			items.push(activity);
			continue;
		}
		if (event.type === "chat.approval_decided") {
			const activity = requests.get(str(payload.requestId) ?? "");
			if (activity) {
				activity.status = "resolved";
				activity.revision++;
				activity.detail = { ...activity.detail, decision: str(payload.decision) };
			}
			continue;
		}
		if (event.type === "chat.input_requested") {
			const requestId = str(payload.requestId);
			const inputMode = payload.mode === "form" || payload.mode === "url" ? payload.mode : undefined;
			const schema = inputMode === "form" && isFormSchema(payload.schema) ? payload.schema : undefined;
			if (!requestId || !inputMode || requests.has(requestId) || (inputMode === "form" && !schema)) continue;
			const message = str(payload.message);
			// An async question stays open after its turn; an orchestrator's keeps its place in it, as on the desktop.
			const activity: ConversationActivity = {
				kind: "activity", id: `cloud-input-${requestId}`, ...(payload.async === true && session.kind !== "orchestrator" ? {} : { turnId }), sequence: event.sequence, revision: 1,
				activityKind: "user_input", status: "pending", summary: message || "Agent question",
				requestId, detail: { inputMode, ...(payload.async === true ? { inputAsync: true } : {}), message, schema, url: inputMode === "url" ? str(payload.url) : undefined },
				createdAt: event.createdAt,
			};
			requests.set(requestId, activity);
			items.push(activity);
			continue;
		}
		if (event.type === "chat.input_resolved") {
			const activity = requests.get(str(payload.requestId) ?? "");
			const inputResponse = readInputResponse(payload);
			if (activity && inputResponse) {
				activity.status = "resolved";
				activity.revision++;
				activity.inputResponse = inputResponse;
			}
			continue;
		}
		if (event.type === "chat.activity") {
			// What a V2 orchestrator told the user, where the chat changed between V1 and V2, and a subagent's start: none needs a turn.
			const shown = orchestratorActivity(payload.activity);
			if (shown) {
				const key = `${turnId ?? "session"}:${shown.id}`;
				if (activities.has(key)) continue;
				const activity: ConversationActivity = {
					kind: "activity", id: `cloud-activity-${key}`, ...(turnId ? { turnId } : {}), sequence: event.sequence, revision: 1,
					activityKind: shown.activityKind, status: "completed", summary: shown.summary, detail: shown.detail, createdAt: event.createdAt,
				};
				activities.set(key, activity);
				items.push(activity);
				continue;
			}
		}
		if (turn && event.type === "chat.activity") {
			const raw = payload.activity;
			if (!raw || typeof raw !== "object") continue;
			const value = raw as Payload;
			const id = str(value.id);
			const kind = str(value.kind);
			if (!id || !kind) continue;
			const rawDetail = value.detail && typeof value.detail === "object" ? value.detail as Payload : {};
			if (kind === "turn_plan") {
				const plan = cloudPlan(rawDetail);
				if (plan) turn.plan = plan;
				continue;
			}
			if (kind === "usage") {
				usage = cloudUsage(rawDetail) ?? usage;
				continue;
			}
			if (kind === "turn_diff") {
				if (typeof rawDetail.diff === "string") {
					const files = cloudTurnDiff(rawDetail.diff);
					turn.diff = { files, truncated: rawDetail.truncated === true };
					patches.set(turn.id, files);
				}
				continue;
			}
			if (kind === "plan") {
				const detail = safeDetail(rawDetail);
				if (detail.steps?.length) turn.plan = { explanation: detail.explanation, steps: detail.steps };
			}
			const key = `${turn.id}:${id}`;
			if (kind === "system") {
				if (activities.has(key)) continue;
				// A page the agent rendered (ao render, html_render), which the control
				// plane records: loaded only when it names a render of this session.
				const render = readCloudRenderRef(rawDetail as ActivityDetail, session.orgId, session.id);
				if (render) {
					const page: ConversationActivity = {
						kind: "activity", id: `cloud-activity-${key}`, turnId: turn.id, sequence: event.sequence, revision: 1,
						activityKind: "system", status: "completed", summary: render.title, detail: { event: "render", render }, createdAt: event.createdAt,
					};
					activities.set(key, page);
					items.push(page);
					continue;
				}
				// The worker's turn notice (an approval mode it substituted). Only its words are kept.
				if (rawDetail.event !== "approval_mode.substituted" || typeof value.summary !== "string") continue;
				const notice: ConversationActivity = {
					kind: "activity", id: `cloud-activity-${key}`, turnId: turn.id, sequence: event.sequence, revision: 1,
					activityKind: "system", status: "completed", summary: value.summary, detail: { event: "approval_mode.substituted" }, createdAt: event.createdAt,
				};
				activities.set(key, notice);
				items.push(notice);
				continue;
			}
			if (!ACTIVITY_KINDS.has(kind as ActivityKind)) continue;
			const status = value.status === "completed" || value.status === "failed" ? value.status : "running";
			const detail = safeDetail(rawDetail);
			const previous = activities.get(key);
			if (previous) {
				previous.status = status;
				if (typeof value.summary === "string") previous.summary = value.summary;
				const merged: ActivityDetail = { ...previous.detail, ...detail };
				if (typeof rawDetail.textDelta === "string") merged.text = `${previous.detail?.text ?? ""}${rawDetail.textDelta}`;
				if (typeof rawDetail.outputDelta === "string") {
					merged.output = `${typeof previous.detail?.output === "string" ? previous.detail.output : ""}${rawDetail.outputDelta}`;
					merged.outputSource = "stream";
					merged.outputMayBePartial = true;
				}
				previous.detail = merged;
				previous.revision++;
			} else {
				const activity: ConversationActivity = {
					kind: "activity", id: `cloud-activity-${key}`, turnId: turn.id, sequence: event.sequence, revision: 1,
					// The provider's own item id, which a subagent's steps name as their parent.
					providerItemId: id,
					activityKind: kind as ActivityKind, status, summary: str(value.summary) ?? kind,
					detail: {
						...detail,
						text: typeof rawDetail.textDelta === "string" ? rawDetail.textDelta : detail.text,
						output: typeof rawDetail.outputDelta === "string" ? rawDetail.outputDelta : typeof rawDetail.output === "string" ? rawDetail.output : undefined,
					},
					createdAt: event.createdAt,
				};
				activities.set(key, activity);
				items.push(activity);
			}
			continue;
		}
		if (event.type === "workspace.script.step") {
			const runId = str(payload.runId);
			const step = typeof payload.step === "number" ? payload.step : undefined;
			if (!runId || !step) continue;
			const total = Math.max(typeof payload.total === "number" ? payload.total : step, step);
			const rawStatus = str(payload.status);
			const failed = rawStatus === "failed" || rawStatus === "timed_out" || rawStatus === "interrupted";
			const entry = runs.get(runId);
			const run: ScriptRun = entry?.run ?? {
				id: runId, phase: str(payload.phase) ?? "setup", status: "running", steps: 0, total, firstSequence: event.sequence, lastSequence: event.sequence, createdAt: event.createdAt,
			};
			run.steps = Math.max(run.steps, step);
			run.total = Math.max(run.total, total);
			run.lastSequence = event.sequence;
			run.command = str(payload.command) ?? run.command;
			if (typeof payload.output === "string" && payload.output.trim()) run.output = payload.output;
			run.status = failed ? "failed" : rawStatus === "succeeded" && step >= run.total ? "completed" : run.status === "failed" ? "failed" : "running";
			if (entry) Object.assign(entry.activity, scriptRunActivity(run));
			else {
				const activity = scriptRunActivity(run);
				runs.set(runId, { run, activity });
				items.push(activity);
			}
			continue;
		}
		if (event.type === "workspace.setup") {
			// Workers that send step events summarize the same run again; keep only one row.
			if (runs.size > 0) continue;
			const status = payload.status === "succeeded" ? "completed" : "failed";
			items.push({
				kind: "activity", id: `cloud-project-setup-${event.sequence}`, sequence: event.sequence, revision: 1,
				activityKind: "system", status, summary: status === "completed" ? "Setup passed" : payload.status === "timed_out" ? "Setup timed out" : "Setup failed",
				detail: { event: "workspace.setup", output: str(payload.output) }, createdAt: event.createdAt,
			});
			continue;
		}
		if (event.type === "chat.agent_switched") {
			// The session's agent changed: the "Switched" line, above a message held for the new agent.
			const activity = agentSwitchedActivity(payload, event.sequence, event.createdAt);
			if (activity) placeAgentSwitched(items, activity, (id) => turns.get(id)?.state === "queued");
			continue;
		}
		if (event.type === "chat.agent_account_switched") {
			const activity = accountMovedActivity(payload, event.sequence, event.createdAt);
			if (activity) items.push(activity);
			continue;
		}

		const text = str(payload.text);
		if (event.type === "chat.user_message") {
			// A message of only files has no text.
			const files = messageFiles(payload.attachments);
			if (!text && !files.length) continue;
			const automation = payload.origin === "automation";
			// A desktop message with quotes reads as it was typed, the quotes beside
			// it; the agent got them inlined in `text`.
			const quotes = automation ? undefined : messageQuotes(payload.content);
			const pullRequestEvent = automation ? cloudPullRequestAutomation(payload.automation) : undefined;
			const message: ConversationMessage = {
				kind: "message", id: `cloud-event-${event.sequence}`, sequence: event.sequence, revision: 1, turnId,
				role: "user", origin: automation ? "automation" : "human",
				text: automation ? str(payload.displayText) ?? text ?? "" : quotes ? str(payload.displayText) ?? "" : text ?? "",
				...(quotes ? { content: quotes } : {}),
				...(files.length ? { files } : {}),
				senderLabel: automation ? str(payload.senderLabel) : undefined,
				...(automation ? {} : authorOf(payload, options.viewerUserId)),
				senderSessionId: automation ? str(payload.senderSessionId) : undefined,
				senderProjectId: automation ? str(payload.senderProjectId) : undefined,
				senderDisplayName: automation ? str(payload.senderDisplayName) : undefined,
				// The note that asks a new orchestrator to say hello is known by this.
				...(automation && str(payload.clientMessageId) ? { clientMessageId: str(payload.clientMessageId) } : {}),
				...(payload.continuation === true ? { continuation: true } : {}),
				// A pull request event (failing CI, a review, merge conflicts) draws as that event.
				...(pullRequestEvent ? { pullRequestEvent } : {}),
				streaming: false, delivery: "accepted", createdAt: event.createdAt,
			};
			items.push(message);
			if (!automation && turnId) prompts.set(turnId, message);
			continue;
		}
		const steeredFiles = event.type === "chat.turn_steered" ? messageFiles(payload.attachments) : [];
		if (!text && !steeredFiles.length) continue;
		if (event.type === "chat.turn_steered") {
			// A steer of only files names them in its text, for a client that shows text alone.
			const shown = steeredFiles.length && payload.displayText === "" ? "" : text ?? "";
			if (turnId) steers.set(turnId, (steers.get(turnId) ?? 0) + 1);
			items.push({
				kind: "activity", id: `cloud-steer-${event.sequence}`, turnId, sequence: event.sequence, revision: 1,
				activityKind: "system", status: "completed", summary: `Steered: ${text ?? ""}`,
				detail: {
					event: "steer", text: shown, ...(steeredFiles.length ? { attachedFiles: steeredFiles } : {}), clientMessageId: str(payload.clientMessageId),
					// An orchestrator's message steered into a busy worker names only its label.
					...(payload.origin === "automation" ? { origin: "automation", senderDisplayName: str(payload.senderLabel), ...steeredPullRequestEvent(payload) } : { origin: "human" }),
					// Deleted while the agent was taking it: it got the message anyway.
					...(payload.deleteRequested === true ? { deliveredBeforeDelete: true } : {}),
				},
				createdAt: event.createdAt,
			});
			continue;
		}
		if (!text || event.type !== "chat.assistant_delta") continue;
		// Older Codex workers persisted this CLI status line as assistant text.
		if (session.harness === "codex" && text.trim() === "Reading additional input from stdin...") continue;
		// Output frames carry no message identity, so a turn's text is one reply
		// until a steer: what the agent writes after it answers the steer, and is
		// its own reply in the steer's part of the turn.
		const steered = turnId ? steers.get(turnId) ?? 0 : 0;
		const key = `${turnId ?? `event-${event.sequence}`}:${str(payload.itemId) ?? "reply"}${steered ? `:steer-${steered}` : ""}`;
		const previous = assistant.get(key);
		if (previous) {
			previous.text += text;
			previous.revision++;
			continue;
		}
		const message: ConversationMessage = {
			kind: "message", id: `cloud-assistant-${key}`, turnId, sequence: event.sequence, revision: 1,
			role: "assistant", origin: "provider", text, streaming: true, createdAt: event.createdAt,
		};
		assistant.set(key, message);
		items.push(message);
	}

	// A file change gets its patch from the turn's diff when the worker sent one.
	for (const activity of activities.values()) {
		if (activity.activityKind !== "file_change" || !activity.turnId || !Array.isArray(activity.detail?.files)) continue;
		const turnPatches = patches.get(activity.turnId) ?? [];
		activity.detail.files = (activity.detail.files as Array<FileChange | string>).map((file) => {
			if (typeof file === "string") return file;
			const match = turnPatches.find((candidate) => candidate.path === file.path);
			return match ? { ...file, patch: file.patch ?? match.patch } : file;
		}) as FileChange[];
	}
	// Each turn's state is the control plane's (see turnLifecycle.ts): a message
	// stays queued until a worker takes it, however the session looks.
	const ordered = [...turns.values()].filter((turn) => !withdrawn.has(turn.id));
	const now = options.now ?? Date.now();
	for (const [queuedTurnId, requestedAt] of steerRequests) {
		const queued = turns.get(queuedTurnId);
		if (queued?.state === "queued" && Date.parse(requestedAt) + QUEUED_STEER_STALE_MS > now) queued.steering = true;
	}
	const delivery = cloudDelivery(session);
	const running = new Set(ordered.filter((turn) => turn.state === "running").map((turn) => turn.id));
	for (const activity of activities.values()) {
		if (activity.status === "running" && activity.turnId && !running.has(activity.turnId)) { activity.status = "cancelled"; activity.revision++; }
	}
	for (const message of assistant.values()) if (!message.turnId || !running.has(message.turnId)) message.streaming = false;
	for (const request of requests.values()) {
		if (request.status === "pending" && !request.detail?.inputAsync && request.turnId && !running.has(request.turnId) && turns.get(request.turnId)?.state !== "queued") {
			request.status = "cancelled";
			request.revision++;
		}
	}
	for (const source of hiddenRetrySources) {
		const turn = turns.get(source);
		if (turn) turn.hasRetryAttempt = true;
	}
	const active = ordered.find((turn) => turn.state === "running");
	const latest = ordered.some((turn) => turn.state === "queued" || turn.state === "running") ? undefined : ordered
		.filter((turn) => turn.state !== "cancelled" && (turn.state !== "interrupted" || turn.startedAt))
		.reduce<ConversationTurn | undefined>((last, turn) => !last || turnEnds.get(turn.id)! >= turnEnds.get(last.id)! ? turn : last, undefined);
	heldUsageLimit(session, turns, items);
	// A cloud Claude worker also sends its quota refusal as the turn's reply. A
	// local turn has no reply there, only the usage-limit notice carrying the
	// sentence, so the echo is dropped and the two read the same.
	const echoesLimit = (item: ConversationItem) => {
		if (item.kind !== "message" || item.role !== "assistant" || !item.turnId) return false;
		const turn = turns.get(item.turnId);
		return Boolean(turn?.usageLimit && turn.errorMessage && sameSentence(item.text, turn.errorMessage));
	};
	return {
		conversationId: `cloud:${session.id}`,
		sessionId: session.id,
		harness: session.harness,
		mode: "chat",
		controller: {
			state: session.isTerminated ? "stopped"
				: active ? "busy"
					: delivery.state === "open" ? "ready"
						: delivery.reason === "paused" ? "hibernated"
							: "connecting",
		},
		turns: ordered,
		items: items.filter((item) => !echoesLimit(item) && !(item.turnId && withdrawn.has(item.turnId))),
		latestSequence: events.at(-1)?.sequence ?? 0,
		oldestSequence: events[0]?.sequence ?? 1,
		hasMoreBefore: partial,
		settings: options.settings ?? {},
		...(usage ? { usage } : {}),
		...(compactedAt ? { compactedAt } : {}),
		continueTurnId: latest?.state === "interrupted" ? latest.id : "",
		capabilities: active && steerable.has(active.id) ? ["steer"] : [],
	};
}

/**
 * Puts the control plane's hold of a turn at its agent's own usage limit on that
 * turn, so its notice offers Resume and auto-resume as the desktop's does. A
 * reset that belongs to an account the session left is not shown: Resume then.
 */
function heldUsageLimit(session: CloudSession, turns: ReadonlyMap<string, ConversationTurn>, items: readonly ConversationItem[]) {
	const hold = session.agentUsageLimit;
	const turn = hold ? turns.get(hold.turnId) : undefined;
	if (!hold || turn?.state !== "failed") return;
	turn.usageLimit = {
		autoResume: hold.autoResume && !hold.accountChanged,
		...(hold.resetsAt && !hold.accountChanged ? { resetsAt: hold.resetsAt } : {}),
		...(hold.resumeError ? { resumeError: hold.resumeError } : {}),
	};
	turn.providerTurnId = turn.id;
	const human = items.some((item) => item.kind === "message" && item.role === "user" && item.turnId === turn.id && item.origin === "human");
	if (human) turn.hasHumanPrompt = true;
	else turn.hasEventPrompt = true;
}

/** The running turn a Stop applies to. */
export function runningCloudTurnId(snapshot: ConversationSnapshot): string | undefined {
	return snapshot.turns.find((turn) => turn.state === "running")?.id;
}

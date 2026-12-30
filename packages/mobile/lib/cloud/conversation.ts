import type { ConversationActivity, ConversationContentSummary, ConversationItem, ConversationMessage, ConversationSnapshot } from "../chat/types";
import { assistantDeltaText, cloudConversationSnapshot as projectCloudConversation, eventPayload } from "../../../shared/cloud/conversation";
import type { ScriptRun } from "../../../shared/cloud/script-runs";
import { namesCloudModel } from "../../../shared/models/agent-model-choices";
import { cloudAgentLabel } from "./agents";
import { effortLabel } from "../modelEffort";
import { readCloudRenderRef } from "../chat/renderFrameModel";
import { reuseUnchangedRows } from "../chat/snapshot";
import { cloudDelivery } from "./turnLifecycle";
import type { CloudClientEvent, CloudSession } from "./types";
export { cloudPlan, cloudTurnDiff, cloudUsage, promptAuthorName, showsConversation, CHAT_BRANCH_ACTIVATED_EVENT } from "../../../shared/cloud/conversation";

type Payload = Record<string, unknown>;

/** A steered message's quotes as steeredReferences reads them. */
function steerContent(content: ConversationContentSummary[]) {
	return content.map((part) => ({ type: part.type, excerpt: { reference: { id: part.annotationId, messageId: part.sourceMessageId, revision: part.sourceRevision, text: part.text, snapshot: part.snapshot } } }));
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}
export { appendCloudEvents, mergeCloudEvents } from "../../../shared/cloud/chat-history";
/**
 * The model a cloud session runs now, for its chat to name with nothing picked
 * on this phone: `currentModel` (its owner's Chat pick from any device, else
 * the model it launched with; "" for the agent's own default), as the desktop
 * reads it (cloudOrchestratorModel). Only a control plane that predates the
 * field leaves it out, and then the launch model stands in. Undefined is the
 * agent's default, which the chat names from its worker's list. Grok's Auto,
 * whose id is "default", is a model of its own.
 */
export function cloudSessionModel(session: Pick<CloudSession, "model" | "currentModel"> & { harness?: string }): string | undefined {
	const raw = Object.prototype.hasOwnProperty.call(session, "currentModel") ? session.currentModel : session.model;
	const model = raw?.trim() ?? "";
	return namesCloudModel(session.harness, model) ? model : undefined;
}
export type CloudSnapshotOptions = {
	/** The viewer's own model and settings for the composer (stored per session on the phone). */
	settings?: ConversationSnapshot["settings"];
	partial?: boolean;
	/** The reader's control-plane user id: a prompt someone else sent in a shared session names them. */
	viewerUserId?: string;
	hiddenTurnIds?: ReadonlySet<string>;
	now?: number
};

function settingNotice(event: string, payload: Payload, session: CloudSession): Pick<ConversationActivity, "summary" | "detail"> {
	const model = str(payload.model)?.trim();
	const agent = cloudAgentLabel(str(payload.harness) ?? session.harness);
	if (event === "session.model_unavailable") {
		const used = payload.reason === "plan" ? str(payload.usedModel) : undefined;
		return {
			summary: used
				? `${model} isn't on your Google plan. Running ${used} instead.`
				: `${model} isn't available to your ${agent} account in the cloud, so this session uses the default model.`,
			detail: { event: "session.model_unavailable" },
		};
	}
	const account = `your ${agent} account in the cloud`;
	const label = effortLabel(str(payload.effort) ?? "");
	return {
		summary:
			event === "session.reviewer_model_unavailable"
				? `${model} isn't available to ${account}, so reviews in this session use the default model.`
				: payload.role === "reviewer"
					? `${label} effort isn't available for the reviewer's model on ${account}, so reviews use the model's default effort.`
					: `${label} effort isn't available for this session's model on ${account}, so it uses the model's default effort.`,
		detail: { event: "session.model_unavailable" },
	};
}

function scriptActivity(item: ConversationActivity, run: ScriptRun, events: readonly CloudClientEvent[]): ConversationActivity {
	const phase = run.phase === "cleanup" ? "Cleanup" : "Setup";
	let command: string | undefined;
	let output: string | undefined;
	for (const event of events) {
		const payload = event.payload as Payload | undefined;
		if (event.type !== "workspace.script.step" || payload?.runId !== run.runId) continue;
		if (typeof payload.command === "string" && payload.command) command = payload.command;
		if (typeof payload.output === "string" && payload.output.trim()) output = payload.output;
	}
	const summary =
		run.status === "running"
			? `${phase} running (${run.steps.reduce((max, step) => (step.status === "pending" ? max : Math.max(max, step.step)), 0)}/${run.total})`
			: run.status === "failed"
				? `${phase} failed`
				: run.status === "succeeded"
					? `${phase} passed`
					: `${phase} stopped`;
	return {
		...item,
		activityKind: "command",
		summary,
		detail: { command, output, event: "workspace.script.run" },
	};
}

function mobileItem(item: ConversationItem, session: CloudSession, events: readonly CloudClientEvent[]): ConversationItem | undefined {
	if (item.kind === "message") {
		const raw = item as ConversationMessage & {
			cloudAttachments?: { id: string; fileName: string; contentType: string; size: number }[];
			mentions?: unknown;
			asideId?: string;
			fromAside?: unknown;
		};
		if (raw.cloudAttachments?.length) raw.files = raw.cloudAttachments.map((file) => ({ id: file.id, name: file.fileName, mimeType: file.contentType, size: file.size }));
		delete raw.cloudAttachments;
		delete raw.mentions;
		delete raw.asideId;
		delete raw.fromAside;
		if (raw.origin !== "automation") raw.senderSessionId = raw.senderProjectId = raw.senderDisplayName = undefined;
		if (raw.content) {
			const quotes = raw.content.filter((part) => part.type === "excerpt");
			if (quotes.length) raw.content = quotes;
			else {
				delete raw.content;
				const payload = events.find((event) => event.sequence === raw.sequence)?.payload as Payload | undefined;
				raw.text = typeof payload?.text === "string" ? payload.text : typeof payload?.displayText === "string" ? payload.displayText : raw.text;
			}
		}
		if (raw.origin === "automation" && !raw.text) {
			const payload = events.find((event) => event.sequence === raw.sequence)?.payload as Payload | undefined;
			if (typeof payload?.text === "string") raw.text = payload.text;
		}
		return raw;
	}
	const detail = item.detail;
	if (!detail) return item;
	if (item.activityKind === "system") {
		if (detail.event === "steer" && detail.pending) return undefined;
		if (detail.event === "steer") {
			delete detail.authorName;
			item.id = "cloud-steer-" + item.sequence;
			const files = detail.cloudAttachments as { id: string; fileName: string; contentType: string; size: number }[] | undefined;
			if (files?.length) detail.attachedFiles = files.map((file) => ({ id: file.id, name: file.fileName, mimeType: file.contentType, size: file.size }));
			delete detail.senderLabel;
			delete detail.cloudAttachments;
			delete detail.queuedTurnId;
			delete detail.mentions;
			delete detail.asideId;
			if (Array.isArray(detail.content)) detail.content = steerContent(detail.content as ConversationContentSummary[]);
		}
		if (detail.event === "workspace.script.run" && detail.scriptRun) return scriptActivity(item, detail.scriptRun as ScriptRun, events);
		if (detail.event === "render") {
			const render = readCloudRenderRef(detail, session.orgId, session.id);
			return render ? { ...item, summary: render.title, detail: { event: "render", render } } : undefined;
		}
		if (typeof detail.event === "string" && detail.event.startsWith("session.") && detail.payload) return { ...item, ...settingNotice(detail.event, detail.payload as Payload, session) };
	}
	if (Array.isArray(detail.files))
		detail.files = detail.files.flatMap((file) =>
			typeof file === "object" && file && "path" in file ? [{ path: file.path, status: file.status, additions: file.additions, deletions: file.deletions, patch: file.patch }] : [],
		);
	if (item.activityKind === "approval") {
		item.decisions = item.decisions?.map(({ id, label, kind }) => (typeof kind === "string" && kind ? { id, label, kind } : { id, label }));
		if (item.status === "completed") item.status = "resolved";
		delete detail.method;
		detail.decisions = item.decisions;
	}
	return item;
}

export function cloudConversationSnapshot(session: CloudSession, events: readonly CloudClientEvent[], options: CloudSnapshotOptions = {}): ConversationSnapshot {
	const projected = projectCloudConversation(session, events, options.viewerUserId, {
		partial: options.partial,
		hiddenTurnIds: options.hiddenTurnIds,
		now: options.now ?? Date.now(),
	});
	const turns = projected.turns.filter((turn) => turn.state !== "cancelled");
	const recovered = new Set<string>();
	for (const turn of turns) {
		if (turn.state === "recovered") recovered.add(turn.id);
		delete turn.agentPending;
		if (turn.state === "running") {
			delete turn.completedAt;
			delete turn.errorMessage;
		}
	}
	const items: ConversationItem[] = [];
	for (const item of projected.items) {
		const shown = mobileItem(item as ConversationItem, session, events);
		if (shown?.kind === "activity" && shown.activityKind === "user_input" && shown.detail) delete shown.detail.askedInTurnId;
		if (shown?.kind === "activity" && shown.activityKind === "approval" && shown.status === "pending" && shown.turnId && recovered.has(shown.turnId)) {
			shown.status = "cancelled";
			shown.revision++;
		}
		if (shown) items.push(shown);
	}
	const active = turns.some((turn) => turn.state === "running");
	const delivery = cloudDelivery(session);
	return {
		...projected,
		turns,
		items,
		settings: options.settings ?? {},
		controller: { state: session.isTerminated ? "stopped" : active ? "busy" : delivery.state === "open" ? "ready" : delivery.reason === "paused" ? "hibernated" : "connecting" },
	};
}
export function cloudConversationProjector(session: CloudSession, options: CloudSnapshotOptions & { now: number }) {
	let previous: { events: readonly CloudClientEvent[]; snapshot: ConversationSnapshot } | undefined;
	return (events: readonly CloudClientEvent[]): ConversationSnapshot => {
		const extended = previous && extendReply(previous.snapshot, previous.events, events);
		const snapshot = extended ?? reuseUnchangedRows(previous ? [previous.snapshot] : [], cloudConversationSnapshot(session, events, options));
		previous = { events, snapshot };
		return snapshot;
	};
}

function extendReply(snapshot: ConversationSnapshot, previous: readonly CloudClientEvent[], events: readonly CloudClientEvent[]): ConversationSnapshot | undefined {
	if (events.length <= previous.length) return;
	const reply = snapshot.items.at(-1);
	if (reply?.kind !== "message" || reply.role !== "assistant" || !reply.streaming || !reply.turnId) return;
	// Each revision accounts for one delta. Any intervening event needs the full projection.
	const first = previous[previous.length - reply.revision];
	if (first?.sequence !== reply.sequence || first.type !== "chat.assistant_delta") return;
	const start = eventPayload(first);
	if (start.turnId !== reply.turnId) return;
	if (snapshot.turns.some((turn) => turn.anchorSequence !== undefined)) return;
	if (!snapshot.turns.some((turn) => turn.id === reply.turnId && turn.state === "running")) return;
	let text = reply.text;
	let latestSequence = snapshot.latestSequence;
	for (let i = previous.length; i < events.length; i++) {
		const event = events[i];
		if (event.type !== "chat.assistant_delta" || event.sessionId !== snapshot.sessionId) return;
		if (!Number.isSafeInteger(event.sequence) || event.sequence <= latestSequence) return;
		const payload = eventPayload(event);
		if (payload.turnId !== reply.turnId || payload.itemId !== start.itemId || payload.attempt !== start.attempt) return;
		const delta = assistantDeltaText(payload, snapshot.harness);
		if (!delta) return;
		text += delta;
		latestSequence = event.sequence;
	}
	for (let i = 0; i < previous.length; i++) if (previous[i] !== events[i]) return;
	const items = snapshot.items.slice();
	items[items.length - 1] = { ...reply, text, revision: reply.revision + events.length - previous.length };
	return { ...snapshot, latestSequence, items };
}

export function runningCloudTurnId(snapshot: ConversationSnapshot): string | undefined {
	return snapshot.turns.find((turn) => turn.state === "running")?.id;
}

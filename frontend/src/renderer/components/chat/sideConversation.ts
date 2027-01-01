import type { components } from "../../../api/schema";
import type {
	ControllerState,
	ConversationActivity,
	ConversationContentSummary,
	ConversationItem,
	ConversationMessage,
	ConversationSnapshot,
	ConversationTurn,
	TurnState,
	ChatConfigOption,
} from "../../types/conversation";
import type { SideChatSnapshot } from "./sideChatBackend";

type SideSnapshot = SideChatSnapshot;
type SideTurn = components["schemas"]["SideTurn"];
type SideMessage = components["schemas"]["SideMessage"];
type SideActivity = components["schemas"]["SideActivity"];

const ACTIVITY_KINDS: ReadonlySet<string> = new Set([
	"command",
	"file_change",
	"plan",
	"reasoning",
	"approval",
	"usage",
	"error",
	"system",
	"mcp_tool",
	"auto_review",
	"user_input",
]);

const TURN_STATES: ReadonlySet<string> = new Set([
	"queued",
	"running",
	"completed",
	"recovered",
	"interrupted",
	"failed",
	"cancelled",
]);

/** The excerpts a side turn was sent with, as its user message's content. */
export function sideTurnContent(turn: SideTurn | undefined): ConversationContentSummary[] {
	return (turn?.references ?? []).map((ref) => ({
		type: "excerpt",
		annotationId: ref.id, annotationOrder: ref.order,
		text: ref.selection,
		comment: ref.comment || undefined,
		sourceConversationId: ref.conversationId,
		sourceMessageId: ref.messageId,
		sourceRevision: ref.revision, snapshot: ref.snapshot,
	}));
}

/** A side message in the main chat's shape; user turns carry their excerpts. */
export function sideConversationMessage(message: SideMessage, turns: readonly SideTurn[]): ConversationMessage {
	const user = message.role === "user";
	return {
		kind: "message",
		id: message.id,
		turnId: message.turnId,
		sequence: message.sequence,
		revision: message.revision,
		role: user ? "user" : "assistant",
		clientMessageId: user ? turns.find((turn) => turn.id === message.turnId)?.clientMessageId : undefined,
		origin: user ? "human" : "provider",
		text: message.text,
		streaming: message.streaming,
		createdAt: message.createdAt,
		content: user ? sideTurnContent(turns.find((turn) => turn.id === message.turnId)) : undefined,
	};
}

/** A side activity in the main chat's shape. */
export function sideConversationActivity(activity: SideActivity): ConversationActivity {
	const kind = activity.kind === "input" ? "user_input" : activity.kind;
	const fields = activity.detail && typeof activity.detail === "object" && !Array.isArray(activity.detail) ? activity.detail : {};
	const detail =
		activity.kind === "command" && activity.text
			? {
					...fields,
					output: activity.text,
					// The detail's own copy of the output may have been cut; this one was not.
					outputTruncated: undefined,
				}
			: activity.input
				? { ...fields, inputMode: activity.input.mode, message: activity.input.message, schema: activity.input.schema, url: activity.input.url }
				: activity.detail;
	return {
		kind: "activity",
		id: activity.id,
		turnId: activity.turnId,
		sequence: 0,
		revision: 1,
		activityKind: (ACTIVITY_KINDS.has(kind) ? kind : "system") as ConversationActivity["activityKind"],
		status: activity.status as ConversationActivity["status"],
		summary: activity.summary || activity.kind,
		detail: detail as ConversationActivity["detail"],
		requestId: activity.requestId,
		decisions: activity.decisions?.map((decision) => ({
			id: decision.id,
			label: decision.label,
			kind: decision.kind as NonNullable<ConversationActivity["decisions"]>[number]["kind"],
		})),
		createdAt: activity.createdAt,
	};
}

function sideConversationTurn(turn: SideTurn): ConversationTurn {
	const state = (TURN_STATES.has(turn.state) ? turn.state : "failed") as TurnState;
	return {
		id: turn.id,
		state,
		errorMessage: turn.errorMessage || undefined,
		// A side retry re-runs the same turn and records itself as its source. The
		// Timeline would read that as "already retried" and drop Retry, stranding a
		// turn that fails again with the side's queue blocked behind it.
		retryOfTurnId: turn.retryOfTurnId && turn.retryOfTurnId !== turn.id ? turn.retryOfTurnId : undefined,
		// The main timeline offers Retry only on a failed turn the provider saw.
		// Every failed side turn is retryable through the side API, including one
		// that failed before dispatch, so mark it as seen.
		providerTurnId: state === "failed" ? turn.id : undefined,
		requestedAt: turn.createdAt,
		startedAt: turn.startedAt ?? undefined,
		completedAt: turn.completedAt ?? undefined,
		artifacts: turn.artifacts as ConversationTurn["artifacts"],
	};
}

function controllerState(side: SideSnapshot["side"], running: boolean): ControllerState {
	switch (side.state) {
		case "draft":
			return "ready";
		case "ready":
			return running ? "busy" : "ready";
		case "opening":
			return "connecting";
		case "recovering":
			return "recovering";
		default:
			return "stopped";
	}
}

/**
 * The model and effort the main composer shows, which a new side chat starts
 * on: a provider's own options hold a pick before the saved settings do.
 */
export function sideMainSettings(settings: ConversationSnapshot["settings"] | undefined, options: readonly ChatConfigOption[]): { model?: string; reasoningEffort?: string } | undefined {
	const model = options.find((option) => option.category === "model" || option.id === "model")?.currentValue;
	if (!model) return settings;
	return { model, reasoningEffort: options.find((option) => option.category === "thought_level" || option.id === "effort")?.currentValue };
}

/**
 * What a side chat's queue holds. `next` is the queued turn its agent takes
 * now, as nothing runs: it shows in the conversation, like the main chat's.
 * `busy` means a new message waits in the queue. Where a failed turn can be
 * retried, it holds the queue until it is.
 */
export function sideQueue(snapshot: SideSnapshot, failureHoldsQueue: boolean): { next?: SideTurn; busy: boolean } {
	const turns = snapshot.turns ?? [];
	const queued = turns.filter((turn) => turn.state === "queued");
	if (turns.some((turn) => turn.state === "running")) return { busy: true };
	const settled = turns.filter((turn) => turn.state !== "queued" && turn.state !== "cancelled").at(-1);
	const held = failureHoldsQueue && settled?.state === "failed" && settled.errorMessage !== "Stopped.";
	const opening = queued.find((turn) => turn.id === snapshot.side.openingTurnId);
	const next = opening ?? (!held && ["ready", "draft"].includes(snapshot.side.state) ? queued[0] : undefined);
	return { next, busy: held || queued.length > 0 };
}

/**
 * The side transcript as a main-chat snapshot, so the side panel renders it
 * with the main chat's own Timeline. Turns waiting behind another are left
 * out: like the main chat, they live in the queue dock until they dispatch.
 */
export function sideConversationSnapshot(snapshot: SideSnapshot, olderPages: readonly SideSnapshot[] = [], failureHoldsQueue = true): ConversationSnapshot {
	const pages = [...olderPages].reverse().concat(snapshot);
	const turns = dedupe(pages.flatMap((page) => page.turns ?? []));
	const next = sideQueue(snapshot, failureHoldsQueue).next?.id;
	const queued = new Set(turns.filter((turn) => turn.state === "queued" && turn.id !== next).map((turn) => turn.id));
	const entries = [
		...dedupe(pages.flatMap((page) => page.messages ?? []))
			.filter((message) => !queued.has(message.turnId))
			.map((message) => ({ time: message.createdAt, order: message.sequence, item: sideConversationMessage(message, turns) as ConversationItem })),
		...dedupe(pages.flatMap((page) => page.activities ?? []))
			.filter((activity) => !queued.has(activity.turnId))
			.map((activity) => ({ time: activity.createdAt, order: 0, item: sideConversationActivity(activity) as ConversationItem })),
	].sort((a, b) => a.time.localeCompare(b.time) || a.order - b.order);
	// The Timeline trusts snapshot order and keys groups and runs on sequence.
	// Side activities have no sequence of their own, so derive one from time:
	// unlike a running index it does not shift when older pages load or a queued
	// turn dispatches, so turns are not remounted and open sections stay open.
	let previous = -Infinity;
	const items = entries.map(({ time, item }) => {
		const at = Date.parse(time);
		// Same-millisecond entries keep their sorted order with a small step.
		previous = at > previous ? at : previous + 0.001;
		return { ...item, sequence: previous };
	});
	const running = turns.some((turn) => turn.state === "running" || (turn.id === next && turn.id !== snapshot.side.openingTurnId));
	return {
		conversationId: snapshot.side.id,
		sessionId: snapshot.side.sessionId,
		harness: "",
		mode: "chat",
		controller: { state: controllerState(snapshot.side, running), error: snapshot.side.errorMessage || undefined },
		turns: turns.filter((turn) => !queued.has(turn.id)).map((turn) => turn.id === next && turn.id !== snapshot.side.openingTurnId
			? { ...sideConversationTurn(turn), state: "running" as const, unclaimed: true, agentPending: true }
			: sideConversationTurn(turn)),
		items,
		latestSequence: items.at(-1)?.sequence ?? 0,
		oldestSequence: items[0]?.sequence ?? 0,
		hasMoreBefore: olderPages.at(-1)?.hasMore ?? snapshot.hasMore,
		settings: { model: snapshot.side.model, reasoningEffort: snapshot.side.effort },
	};
}

function dedupe<T extends { id: string }>(entries: T[]): T[] {
	const seen = new Map<string, T>();
	// Later pages are newer, so the last copy of an entry wins.
	for (const entry of entries) seen.set(entry.id, entry);
	return [...seen.values()];
}

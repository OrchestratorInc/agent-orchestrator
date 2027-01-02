import type { TurnArtifactChange } from "../../../shared/artifacts/turn-artifacts";
import { readInputResponse } from "./inputResponse";
import type {
	ActivityDetail,
	ActivityKind,
	ActivityStatus,
	ApprovalMode,
	ControllerState,
	ConversationActivity,
	ConversationMessage,
	ConversationSnapshot,
	ConversationTurn,
	DecisionOption,
} from "./types";

/** The daemon sends a turn's artifacts wrapped as `{ files }`. */
export type WireTurn = Omit<ConversationTurn, "artifacts"> & { artifacts?: { files?: TurnArtifactChange[] } };

export type WireSnapshot = Omit<ConversationSnapshot, "items" | "controller" | "turns"> & {
	controller: ControllerState;
	turns?: WireTurn[];
	messages?: ConversationMessage[];
	activities?: Array<Omit<ConversationActivity, "detail" | "decisions"> & { detail?: Record<string, unknown> }>;
};

export function toSnapshot(wire: WireSnapshot): ConversationSnapshot {
	// Daemons up to 0.16.2 send "ask" instead of readOnly.
	const sentAsk = (wire.settings?.approvalMode as string | undefined) === "ask";
	// The wire's rows become `items`; carried along as well, every page held each
	// row twice, and every read compared and saved both copies.
	const { messages: wireMessages, activities: wireActivities, ...page } = wire;
	const messages = (wireMessages ?? []).map((message) => ({ ...message, kind: "message" as const }));
	const hiddenRows = (wireActivities ?? []).filter(isHiddenActivity).map(({ id, sequence, revision }) => ({ id, sequence, revision }));
	const activities = (wireActivities ?? []).filter((activity) => !isHiddenActivity(activity)).map((activity): ConversationActivity => {
		const detail = (activity.detail ?? {}) as ActivityDetail;
		return {
			...activity,
			kind: "activity",
			activityKind: activity.activityKind as ActivityKind,
			status: activity.status as ActivityStatus,
			detail,
			decisions: readDecisions(detail),
			inputResponse: activity.activityKind === "user_input" ? readInputResponse(detail) : undefined,
		};
	});
	return {
		...page,
		controller: { state: wire.controller },
		oldestSequence: wire.oldestSequence ?? wire.latestSequence + 1,
		hasMoreBefore: Boolean(wire.hasMoreBefore),
		settings: {
			model: wire.settings?.model || undefined,
			reasoningEffort: wire.settings?.reasoningEffort || undefined,
			approvalMode: sentAsk ? undefined : (wire.settings?.approvalMode as ApprovalMode | undefined) || undefined,
			readOnly: sentAsk || wire.settings?.readOnly === true || undefined,
			// Fast mode, where the model has one: dropped here, it always read Off,
			// and the bolt fell back to Off once its save went unconfirmed.
			fastMode: wire.settings?.fastMode === true || undefined,
			// Not shown on the phone, but carried into every save: the daemon
			// replaces the whole set, and leaving these out cleared them.
			planMode: wire.settings?.planMode === true || undefined,
			autoCompactWindow: wire.settings?.autoCompactWindow || undefined,
		},
		turns: (wire.turns ?? []).map(toTurn),
		items: [...messages, ...activities].sort((a, b) => a.sequence - b.sequence),
		...(hiddenRows.length ? { hiddenRows } : {}),
	};
}

function isHiddenActivity(activity: NonNullable<WireSnapshot["activities"]>[number]): boolean {
	return activity.detail?.event === "steer_returned";
}

function toTurn({ artifacts, ...turn }: WireTurn): ConversationTurn {
	const files = artifacts?.files?.filter((file) => file && typeof file.path === "string" && (file.status === "added" || file.status === "modified"));
	return files?.length ? { ...turn, artifacts: files.map(({ path, status }) => ({ path, status })) } : turn;
}

function readDecisions(detail: ActivityDetail): DecisionOption[] | undefined {
	if (!Array.isArray(detail.decisions)) return undefined;
	const decisions = detail.decisions.flatMap((option): DecisionOption[] => {
		if (!option || typeof option !== "object" || typeof option.id !== "string" || !option.id) return [];
		const label = typeof option.label === "string" && option.label ? option.label : option.id;
		return [typeof option.kind === "string" && option.kind ? { id: option.id, label, kind: option.kind } : { id: option.id, label }];
	});
	return decisions.length > 0 ? decisions : undefined;
}

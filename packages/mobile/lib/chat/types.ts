import type { TurnState, ActivityStatus, PlanStep, DiffFile, TurnDiff, DeliveryState, MessageFile, InputResponse, ConversationUsage } from "../../../shared/cloud/conversation-types";
import type { BotReply } from "./botMentions";
import type { TurnArtifactChange } from "../../../shared/artifacts/turn-artifacts";
import type { PullRequestAutomation } from "../../../shared/chat/pull-request-automation";
import type { SessionMode } from "../api";

export type ControllerState = "connecting" | "ready" | "busy" | "recovering" | "hibernated" | "stopped";
export type SenderHost = { hostId: string; sessionId: string; projectId?: string };
/**
 * `recovered` is a turn replayed from a provider's stored history whose outcome
 * the provider did not report; the daemon swaps it for the known result when it
 * has one.
 */
export type { TurnState } from "../../../shared/cloud/conversation-types";
export type { ActivityStatus } from "../../../shared/cloud/conversation-types";
export type ActivityKind =
	| "command"
	| "file_change"
	| "plan"
	| "reasoning"
	| "approval"
	| "usage"
	| "error"
	| "system"
	| "mcp_tool"
	| "auto_review"
	| "user_input"
	| "ao_action";

export type ApprovalMode = "default" | "accept-edits" | "auto" | "bypass-permissions";
export type TurnSettings = {
	model?: string;
	reasoningEffort?: string;
	approvalMode?: ApprovalMode;
	/** Shown only: Codex runs read-only and asks first. Set by the daemon, kept while approvalMode is unset. */
	readOnly?: boolean;
	/** The agent runs the model in its fast mode, where the model offers one (`ChatModel.supportsFast`). */
	fastMode?: boolean;
	/**
	 * Settings the phone does not show but must carry: the daemon replaces the
	 * whole set on each save, so leaving them out of a save turned desktop's
	 * Plan mode off and reset its auto-compact window.
	 */
	planMode?: boolean;
	autoCompactWindow?: string;
};

export type { PlanStep } from "../../../shared/cloud/conversation-types";
export type ConversationPlan = {
	explanation?: string;
	steps: PlanStep[];
	/** A list the agent keeps across turns (Claude's task list): every later turn carries a copy. */
	spansTurns?: boolean;
	/** A later turn or run carries a newer copy of this list; the daemon sets it. */
	superseded?: boolean;
};
export type { DiffFile } from "../../../shared/cloud/conversation-types";
export type { TurnDiff } from "../../../shared/cloud/conversation-types";

export type ConversationTurn = {
	id: string;
	state: TurnState;
	providerTurnId?: string;
	errorMessage?: string;
	requestedAt: string;
	startedAt?: string;
	completedAt?: string;
	rolledBack?: boolean;
	diff?: TurnDiff;
	/**
	 * The session artifacts the daemon saw this turn create or edit, by artifact
	 * path. Unlike the diff it also lists files written through a shell command.
	 */
	artifacts?: TurnArtifactChange[];
	plan?: ConversationPlan;
	/** Set when the provider refused the turn for a usage limit. */
	usageLimit?: ConversationUsageLimit;
	/** Why a failed turn failed, when the daemon names it (`auth_required`). */
	failureCode?: string;
	/** The failed turn this one sends again. */
	retryOfTurnId?: string;
	/** A retry of this turn has been asked for, even if it has no turn yet. */
	hasRetryAttempt?: boolean;
	/** A queued message being steered into the running turn, until the agent answers. */
	steering?: boolean;
	/** The turn answers a person's prompt, not an automation's. */
	hasHumanPrompt?: boolean;
	hasEventPrompt?: boolean;
	/** The user wrote every prompt of the turn, automations they sent included. An older daemon leaves it out. */
	userPrompted?: boolean;
	/** Set on a page read from the phone: the turn was running or queued when it was saved. */
	savedOpen?: boolean;
	/**
	 * Where the turn sorts when its prompt is above the loaded history (a Cloud
	 * chat read newest first): just before the loaded events, which its first
	 * loaded item would otherwise place it among. The daemon sets it for a message
	 * a provider switch released from a held queue: its prompt was recorded before
	 * the "Switched" row, but it ran on the new agent after it.
	 */
	anchorSequence?: number;
};

/** A turn refused for a usage limit; the daemon owns resuming it at the reset. */
export type ConversationUsageLimit = {
	/** The person asked the daemon to send the prompt again at the reset. */
	autoResume: boolean;
	resetsAt?: string | null;
	/** Why the last automatic retry failed. */
	resumeError?: string;
};

export type { DeliveryState } from "../../../shared/cloud/conversation-types";
/** The quoted text as it was when quoted, and where in its message it sits. */
export type ExcerptSnapshot = { version: 1; referenceFormat?: "numbered-v1"; captureMode: "exact" | "block" | "legacy"; rawText: string; sourceTurnId?: string; sourceRange?: { start: number; end: number; offsetUnit: "utf-16" } };
/** `id` and `order` are set on a reaction or a reply (messageReactions.ts). */
export type ChatExcerpt = { id?: string; order?: number; conversationId: string; messageId: string; revision: number; text: string; snapshot?: ExcerptSnapshot };
export type ConversationContentSummary = { type: string; text?: string; name?: string; comment?: string; annotationId?: string; annotationOrder?: number; sourceConversationId?: string; sourceMessageId?: string; sourceRevision?: number; snapshot?: ExcerptSnapshot };
/** A file a message carries as an upload (a cloud session's attachment), not as a worktree path in its text. */
export type { MessageFile } from "../../../shared/cloud/conversation-types";
export type ConversationMessage = {
	kind: "message";
	id: string;
	turnId?: string;
	sequence: number;
	revision: number;
	role: "user" | "assistant";
	origin: "human" | "automation" | "daemon" | "provider";
	text: string;
	content?: ConversationContentSummary[];
	/** Uploaded files the message carries. */
	files?: MessageFile[];
	streaming: boolean;
	delivery?: DeliveryState;
	senderLabel?: string;
	/** Who in a shared Cloud session sent this prompt, when it wasn't the reader. */
	authorName?: string;
	/** The AO session that sent this message (`ao send`), when another agent did. */
	senderSessionId?: string;
	senderProjectId?: string;
	senderDisplayName?: string;
	/** A sender on another machine: that machine's host id, and its session and project there. */
	senderHost?: SenderHost;
	/** The pull request event an automation message reports, when AO Cloud sent it with the message. */
	pullRequestEvent?: PullRequestAutomation;
	/** The daemon can branch before this human prompt and resend it edited. */
	editAvailable?: boolean;
	/** The idempotency key the sender gave a human message. */
	clientMessageId?: string;
	/** Where in Slack it was written, when AO Cloud says. Read it with slackPlaceOf. */
	slackPlace?: string;
	/** The user's own words AO delivered as automation (a Browser-panel note, say): still the user's message. */
	authoredByUser?: boolean;
	/** The user's one-click "continue" after stopping a turn. */
	continuation?: boolean;
	createdAt: string;
};

/** `kind` is the agent's own category for the option, when it sends one: allow_once, allow_always, reject_once, reject_always. */
export type DecisionOption = { id: string; label: string; kind?: string };
export type FileChange = DiffFile & { patch?: string; patchTruncated?: boolean };
export type InputProperty = {
	type?: "string" | "number" | "integer" | "boolean" | "array";
	title?: string;
	description?: string;
	default?: unknown;
	enum?: unknown[];
	oneOf?: Array<{ const?: unknown; title?: string; description?: string }>;
	items?: {
		type?: "string";
		anyOf?: Array<{ const?: unknown; title?: string; description?: string }>;
	};
	minimum?: number;
	maximum?: number;
	minLength?: number;
	maxLength?: number;
	_meta?: Record<string, unknown>;
};

/** How a request for input was answered. */
export type { InputResponse } from "../../../shared/cloud/conversation-types";

/**
 * Provider-neutral activity payload. Every field is optional because providers
 * report different subsets; the activity kind tells the renderer which fields
 * are meaningful without making the phone infer protocol-specific structures.
 */
export type ActivityDetail = {
	sentAt?: string;
	text?: string;
	textTruncated?: boolean;
	command?: string;
	rawCommand?: string;
	cwd?: string;
	output?: string | unknown;
	outputSource?: "stream" | "aggregate";
	outputMayBePartial?: boolean;
	outputTruncated?: boolean;
	exitCode?: number;
	durationMs?: number;
	reason?: string;
	terminalInput?: string;
	terminalInputTruncated?: boolean;
	processId?: number;
	parentProviderItemId?: string;
	nestedAgent?: boolean;
	providerToolName?: string;
	/** ACP's own category for a built-in tool (read, search, fetch, execute, edit…). */
	toolKind?: string;
	/** ACP keeps a tool call's arguments here; Codex and Hermes send `arguments`. */
	input?: unknown;
	/** Codex records a web search as a command carrying only its query. */
	query?: string;
	providerTitle?: string;
	subagentType?: string;
	terminalId?: string;
	signal?: string;
	files?: FileChange[] | string[];
	patchOutput?: string;
	patchOutputTruncated?: boolean;
	server?: string;
	toolName?: string;
	namespace?: string;
	arguments?: unknown;
	result?: unknown;
	error?: string;
	success?: boolean;
	progress?: string;
	progressTruncated?: boolean;
	reviewId?: string;
	targetItemId?: string;
	actionType?: string;
	riskLevel?: string;
	rationale?: string;
	decisionSource?: string;
	status?: string;
	userAuthorization?: string;
	host?: string;
	commandSource?: string;
	/** bot_reply: how an orchestrator mentioned in this chat answered. */
	botReply?: BotReply;
	event?: "compaction" | "model.rerouted" | "auth.reauth_required" | "steer" | "plan" | string;
	/** provider.failure: the kind of failure ("limit", "connection") and how serious. */
	category?: string;
	severity?: string;
	/** A provider_switch marker's sides, as the daemon records them (see providerSwitchModel). */
	sourceHarness?: string;
	targetHarness?: string;
	sourceModel?: string;
	targetModel?: string;
	targetEffort?: string;
	targetAutoCompactWindow?: string;
	/** provider_switch: the mode the target started in, and the chat's own it restores on a switch back. */
	permissionMode?: ApprovalMode;
	chatPermissionMode?: ApprovalMode;
	/** steer: user-written content AO delivered as automation. */
	authoredByUser?: boolean;
	/** steer: the AO session that sent it, when another agent did. */
	senderSessionId?: string;
	senderProjectId?: string;
	senderDisplayName?: string;
	senderHost?: SenderHost;
	/** steer: the pull request event an AO Cloud feedback message it carried reports. */
	pullRequestEvent?: PullRequestAutomation;
	providerInputSourceTurnIds?: string[];
	/** steer: files it brought to an AO Cloud agent. */
	attachedFiles?: MessageFile[];
	/** steer: the person deleted the queued message while the agent was taking it; it was delivered. */
	deliveredBeforeDelete?: boolean;
	/** compaction: an AO Cloud agent starts afresh from a summary. */
	restartsFromSummary?: boolean;
	/** steer: an answer to a question, edited in the queue before it went in. */
	answerEdited?: boolean;
	fromModel?: string;
	toModel?: string;
	origin?: string;
	clientMessageId?: string;
	/** steer: where in Slack it was written, when AO Cloud says. Read it with slackPlaceOf. */
	slackPlace?: string;
	explanation?: string;
	steps?: PlanStep[];
	spansTurns?: boolean;
	superseded?: boolean;
	tokensBefore?: number;
	tokensAfter?: number;
	tokensReclaimed?: number;
	contextWindow?: number;
	inputMode?: "form" | "url";
	/** The question outlives the turn that asked it. */
	inputAsync?: boolean;
	message?: string;
	schema?: {
		title?: string;
		description?: string;
		type?: "object";
		required?: string[];
		properties?: Record<string, InputProperty>;
		_meta?: Record<string, unknown>;
	};
	url?: string;
	elicitationId?: string;
	decisions?: DecisionOption[];
	/** What an approval asks to do (a command, a file change, an MCP tool), when the agent says. */
	subjectKind?: ActivityKind;
	[key: string]: unknown;
};

export type ConversationActivity = {
	kind: "activity";
	id: string;
	turnId?: string;
	sequence: number;
	revision: number;
	activityKind: ActivityKind;
	status: ActivityStatus;
	summary: string;
	detail?: ActivityDetail;
	requestId?: string;
	providerItemId?: string;
	decisions?: DecisionOption[];
	inputResponse?: InputResponse;
	createdAt: string;
};

export type ConversationItem = ConversationMessage | ConversationActivity;
export type { ConversationUsage } from "../../../shared/cloud/conversation-types";
export type ConversationRateLimits = {
	primaryUsedPercent: number;
	secondaryUsedPercent: number;
	primaryResetsInSeconds?: number;
	secondaryResetsInSeconds?: number;
	planLabel?: string;
};
export type ConversationAccount = {
	authMode?: string;
	planLabel?: string;
	reauthRequiredAt?: string;
	reauthReason?: string;
};
export type ConversationThreadState = {
	status?: "active" | "idle" | "not_loaded" | "system_error" | "closed";
	waitingOn?: string[];
	archivedAt?: string;
	closedAt?: string;
};
export type McpServer = { name: string; status: string; error?: string; failureReason?: string };

export type BatchedDelivery = { turnId: string; deliveredWithTurnId: string; steerActivityId?: string };

export type ConversationHiddenRow = { id: string; sequence: number; revision: number };

export type ConversationSnapshot = {
	/** Daemon-owned source verification; absent on older hosts. */
	supportsExcerpts?: boolean;
	/** Codex only ever runs read-only in this session, whichever agent runs now. */
	codexReadOnly?: boolean;
	conversationId: string;
	sessionId: string;
	harness: string;
	mode: SessionMode;
	controller: { state: ControllerState; error?: string };
	latestSequence: number;
	oldestSequence: number;
	hasMoreBefore: boolean;
	turns: ConversationTurn[];
	items: ConversationItem[];
	/** Rows the chat does not show (a returned steer), which the pushed rows' digest still counts. */
	hiddenRows?: ConversationHiddenRow[];
	/** Absent on older hosts. */
	batchedDeliveries?: BatchedDelivery[];
	settings: TurnSettings;
	title?: string;
	usage?: ConversationUsage;
	rateLimits?: ConversationRateLimits;
	compactedAt?: string;
	modelReroute?: { fromModel?: string; toModel: string; reason?: string; providerTurnId?: string; at: string };
	account?: ConversationAccount;
	threadState?: ConversationThreadState;
	mcpServers?: McpServer[];
	capabilities?: string[];
	/** The branch these rows belong to; an edit or branch switch changes it. Absent on older hosts. */
	activeBranchId?: string;
	/** The stopped turn a continue would pick up; "" or absent when there is none. */
	continueTurnId?: string;
	/** Human prompts after this sequence can fork natively; 0 or absent means none. */
	nativeForkAvailableAfterSequence?: number;
};

export type ChatModel = {
	unavailableReason?: string;
	id: string;
	displayName: string;
	description?: string;
	default: boolean;
	efforts?: string[];
	defaultEffort?: string;
	/** The model has a fast mode the chat can turn on (`TurnSettings.fastMode`). */
	supportsFast?: boolean;
};
export type ChatConfigChoice = {
	value: string;
	name: string;
	/** The AO permission mode this choice maps to, when the daemon maps it (Claude's and OpenCode's modes). */
	permissionMode?: ApprovalMode;
	description?: string;
	group?: string;
	groupName?: string;
};
export type ChatConfigOption = {
	id: string;
	name: string;
	description?: string;
	category?: string;
	type: "select" | "boolean";
	currentValue?: string;
	currentBoolean?: boolean;
	choices: ChatConfigChoice[];
};
export type ChatSkill = {
	name: string;
	displayName: string;
	description?: string;
	inputHint?: string;
	source?: string;
};
export type ChatImage = { mimeType: string; data: string };
export type ChatResource = { uri: string; name: string; mimeType?: string; text?: string };

export function activeTurn(snapshot: ConversationSnapshot): ConversationTurn | undefined {
	return snapshot.turns.find((turn) => turn.state === "running") ?? snapshot.turns.find((turn) => turn.state === "queued");
}

/**
 * Whether a message sent now waits in the queue behind work under way: the
 * agent is busy, or a turn is running or queued. Such a send has nothing to
 * show until the daemon has queued it (ChatComposer, ChatSessionScreen).
 */
export function sendWaitsInQueue(snapshot: ConversationSnapshot | undefined): boolean {
	return snapshot?.controller.state === "busy" || Boolean(snapshot?.turns.some((turn) => turn.state === "running" || turn.state === "queued"));
}

/**
 * Whether queued messages wait only because a failed turn (a usage limit, an
 * outage) holds the queue: nothing runs, the agent is not busy, and the latest
 * settled turn failed. That is not the agent working, so the agent picker stays
 * open to move off the agent that failed; the daemon keeps the queued messages
 * through the switch (desktop's `queueHeldByFailure`, #9387).
 */
export function queueHeldByFailure(snapshot: ConversationSnapshot | undefined): boolean {
	if (!snapshot || snapshot.controller.state === "busy") return false;
	if (!snapshot.turns.some((turn) => turn.state === "queued")) return false;
	if (snapshot.turns.some((turn) => turn.state === "running")) return false;
	for (let index = snapshot.turns.length - 1; index >= 0; index -= 1) {
		const turn = snapshot.turns[index]!;
		if (turn.rolledBack || turn.state === "queued" || turn.state === "cancelled") continue;
		return turn.state === "failed";
	}
	return false;
}

export function can(snapshot: ConversationSnapshot | undefined, capability: string): boolean {
	if (snapshot?.controller.state === "hibernated" && (capability === "compaction" || capability === "rollback")) return false;
	return Boolean(snapshot?.capabilities?.includes(capability));
}

export function pendingApproval(snapshot: ConversationSnapshot): ConversationActivity | undefined {
	return snapshot.items.find(
		(item): item is ConversationActivity =>
			item.kind === "activity" && item.activityKind === "approval" && item.status === "pending",
	);
}

export function pendingInput(snapshot: ConversationSnapshot): ConversationActivity | undefined {
	return snapshot.items.find(
		(item): item is ConversationActivity =>
			item.kind === "activity" && item.activityKind === "user_input" && item.status === "pending",
	);
}

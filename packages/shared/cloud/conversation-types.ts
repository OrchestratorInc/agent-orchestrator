import type { TurnArtifactChange } from "../artifacts/turn-artifacts";
import type { PullRequestAutomation } from "../chat/pull-request-automation";
export type TurnState = "queued" | "running" | "completed" | "recovered" | "interrupted" | "failed" | "cancelled";
export type ActivityStatus = "running" | "completed" | "recovered" | "failed" | "cancelled" | "pending" | "resolved";
export type ActivityKind = "command" | "file_change" | "plan" | "reasoning" | "approval" | "usage" | "error" | "system" | "mcp_tool" | "auto_review" | "user_input" | "ao_action";
export type PlanStep = {
	text: string;
	status: "pending" | "in_progress" | "completed";
};
export type ConversationPlan = {
	explanation?: string;
	steps: PlanStep[];
	spansTurns?: boolean;
	superseded?: boolean;
	earlier?: boolean;
};
export type QuickReply = {
	label: string;
	text: string;
	recommended?: boolean;
};
export type TurnQuickReplies = {
	replies: QuickReply[];
	sequence: number;
};
export type DiffFile = {
	path: string;
	oldPath?: string;
	status: "added" | "modified" | "deleted" | "renamed";
	additions: number;
	deletions: number;
};
export type TurnDiff = {
	files: DiffFile[];
	truncated?: boolean;
};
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
	artifacts?: TurnArtifactChange[];
	plan?: ConversationPlan;
	quickReplies?: TurnQuickReplies;
	usageLimit?: ConversationUsageLimit;
	retryOfTurnId?: string;
	hasRetryAttempt?: boolean;
	steering?: boolean;
	hasHumanPrompt?: boolean;
	hasEventPrompt?: boolean;
	anchorSequence?: number;
	groupKey?: string;
	notRun?: boolean;
	agentPending?: boolean;
	unclaimed?: boolean;
	sessionEnded?: SessionEndedBy;
	stoppedBy?: TurnStoppedBy;
};
export type ConversationUsageLimit = {
	autoResume: boolean;
	resetsAt?: string;
	resumeError?: string;
};
export type DeliveryState = "queued" | "sending" | "accepted" | "uncertain" | "failed";
export type ExcerptSnapshot = {
	containsFlowchart?: boolean;
	badgeOnly?: boolean;
	contextOmitted?: boolean;
	renderedRange?: { start: number; end: number; offsetUnit: "utf-16" };
	diagramRange?: { start: number; end: number; offsetUnit: "utf-16" };
	prefix?: string;
	suffix?: string;
	turn?: { id: string; messages: { role: "user" | "assistant"; text: string }[]; truncated?: boolean };
	version: 1;
	referenceFormat?: "numbered-v1";
	captureMode: "exact" | "block" | "legacy";
	rawText: string;
	sourceTurnId?: string;
	sourceRange?: {
		start: number;
		end: number;
		offsetUnit: "utf-16";
	};
};
export type ConversationContentSummary = {
	fileReference?: { path: string };
	type: string;
	text?: string;
	name?: string;
	comment?: string;
	annotationId?: string;
	annotationOrder?: number;
	sourceConversationId?: string;
	sourceMessageId?: string;
	sourceRevision?: number;
	snapshot?: ExcerptSnapshot;
};
export type MessageFile = {
	id: string;
	name: string;
	mimeType: string;
	size: number;
};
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
	files?: MessageFile[];
	streaming: boolean;
	delivery?: DeliveryState;
	senderLabel?: string;
	authorName?: string;
	senderSessionId?: string;
	senderProjectId?: string;
	senderDisplayName?: string;
	senderHost?: {
		hostId: string;
		sessionId: string;
		projectId?: string;
	};
	pullRequestEvent?: PullRequestAutomation;
	editAvailable?: boolean;
	mentions?: TimelineMention[];
	asideId?: string;
	fromAside?: FromAside;
	cloudAttachments?: CloudAttachment[];
	clientMessageId?: string;
	/** Where in Slack it was written, when AO Cloud says. Read it with slackPlaceOf. */
	slackPlace?: string;
	authoredByUser?: boolean;
	continuation?: boolean;
	createdAt: string;
};
export type DecisionOption = {
	id: string;
	label: string;
	kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
};
export type FileChange = DiffFile & {
	oldText?: string;
	newText?: string;
	wholeFile?: boolean;
	patch?: string;
	patchTruncated?: boolean;
};
export type InputProperty = {
	type?: "string" | "number" | "integer" | "boolean" | "array";
	title?: string;
	description?: string;
	default?: unknown;
	enum?: unknown[];
	oneOf?: Array<{
		const?: unknown;
		title?: string;
		description?: string;
	}>;
	items?: {
		type?: "string";
		anyOf?: Array<{
			const?: unknown;
			title?: string;
			description?: string;
		}>;
	};
	minimum?: number;
	maximum?: number;
	minLength?: number;
	maxLength?: number;
	_meta?: Record<string, unknown>;
};
export type InputResponse = {
	action: "accept" | "decline" | "cancel";
	content?: Record<string, unknown>;
	/** Set when it was answered in Slack: "#dev", "me" for a direct message, "" when the channel is not known. */
	slackPlace?: string;
};
export type ActivityDetail = {
	text?: string;
	command?: string;
	rawCommand?: string;
	cwd?: string;
	output?: string | unknown;
	outputSource?: "stream" | "aggregate";
	outputMayBePartial?: boolean;
	toolKind?: string;
	files?: FileChange[] | string[];
	error?: string;
	event?: "compaction" | "model.rerouted" | "auth.reauth_required" | "steer" | "plan" | string;
	explanation?: string;
	steps?: PlanStep[];
	inputAsync?: boolean;
	message?: string;
	schema?: {
		title?: string;
		description?: string;
		type?: "object";
		required?: string[];
		properties?: Record<string, InputProperty>;
	};
	url?: string;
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
export interface ConversationUsage {
	contextUsed: number;
	/** 0 when the provider would not state a window for this model. */
	contextWindow: number;
	/** The conversation's cumulative spend, which is a different question from
	 *  fullness: it grows without bound while context rises and falls. */
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	totalTokens: number;
	/** Cumulative provider-reported money, when the account reports it. */
	cost?: number | null;
	currency?: string;
}
export type SessionEndedBy =
	| { kind: "orchestrator" }
	| { kind: "automation" }
	| { kind: "you" }
	| { kind: "user"; name?: string }
	| { kind: "unknown" };
export type TurnStoppedBy = { kind: "you" } | { kind: "user"; name?: string };
export type CloudAttachment = {
	id: string;
	fileName: string;
	contentType: string;
	size: number;
};
export type TimelineMention = {
	kind: "person" | "team" | "orchestrator";
	id: string;
	name: string;
};
export type FromAside = {
	asideId: string;
	quote?: string;
	anchorExcerpt?: string;
	requestText?: string;
	framed?: boolean;
	sinceSent?: boolean;
	previouslySentAt?: string;
	commentCount?: number;
	omittedComments?: number;
	comments: {
		authorName: string;
		text: string;
	}[];
};
export type CloudClientEvent = {
	sequence: number;
	type: string;
	/**
	 * Raw event payload (Go `json.RawMessage`); shape depends on `type`.
	 * chat.user_message: the model and effort the message was sent with.
	 * session.model_unavailable: the project's model the account lacks.
	 */
	payload: unknown;
	createdAt: string;
	sessionId: string;
};
export type CloudSession = {
	id: string;
	orgId: string;
	harness: string;
	kind?: string;
	runtimeConnected?: boolean;
	observedState?: string;
	runtimeState?: string;
	agentUsageLimit?: {
		turnId: string;
		autoResume: boolean;
		accountChanged?: boolean;
		resetsAt?: string;
		resumeError?: string;
	};
};
export type ConversationSnapshot = {
	conversationId: string;
	sessionId: string;
	harness: string;
	mode: "chat";
	turns: ConversationTurn[];
	items: ConversationItem[];
	latestSequence: number;
	oldestSequence: number;
	hasMoreBefore: boolean;
	hasUnresolvedTurnReference?: boolean;
	usage?: ConversationUsage;
	compactedAt?: string;
	continueTurnId: string;
	capabilities: string[];
};

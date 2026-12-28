import { CLOUD_CHAT_MESSAGE_BYTES, EXCERPT_PREAMBLE, isExcerptSnapshot, formatSnapshotExcerpt, formatNumberedAnnotations } from "../../../shared/chat-excerpt";
import { usePullRequestLinkOpen } from "../../lib/use-pr-link-open";
import type { SessionOpenOptions } from "../../lib/session-panel";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatFileReference, OpenFileAnnotation } from "../../../shared/chat-file-reference";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useChatModelChoices } from "../../hooks/useChatModelChoices";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudSubagents, useCloudSubagentStarts } from "../../hooks/useCloudSubagents";
import { SubagentSourceContext } from "../../hooks/subagent-source";
import { useCachedQueryData } from "../../hooks/useCloudScriptRuns";
import { cloudModelCatalogQueryOptions, invalidateCloudModelCatalogs, unavailableCloudModels } from "../../hooks/useCloudModelCatalog";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { COMMAND_RUNS_FEATURE, MENTIONS_FEATURE, QUEUED_DELETE_FEATURE, QUEUED_EDIT_FEATURE, QUEUED_STEER_ATTACHMENTS_FEATURE, QUEUED_STEER_FEATURE, REPOSITORY_REQUESTS_FEATURE, TURN_CONTINUE_FEATURE } from "../../lib/cloud-offering";
import { quotesComment } from "../../lib/worker-message";
import { useCloudChatControls } from "./useCloudChatControls";
import type { ShellTerminal } from "../../hooks/useShellTerminals";
import { useRestoreSession } from "../../hooks/useRestoreSession";
import { SessionRepositoryRequests } from "../RepositoryRequests";
import { SessionRestoreComposerRow, useSessionRestoreInFlight } from "../SessionRestoreComposerRow";
import { ForkSessionContext } from "../SessionForkControls";
import { useCloudSessionStartRequestInFlight, useCloudWorkspaceReady } from "../../hooks/useCloudWorkspaceReady";
import { WORKER_STARTING_CODE, cloudWorkerReadRetry, cloudWorkerRequest, cloudWorkerStartingRetryDelay, cloudWorkerStartingWaits, recordCloudWorkspaceStartupEvent } from "../../lib/cloud-worker-starting";
import { useChatMessageFocus, useChatNavigationRequest, type ChatMessageFocusTarget } from "../../hooks/useChatMessageFocus";
import { useCloudPromptSuggestion } from "../../hooks/useCloudPromptSuggestion";
import { sessionUiKey } from "../../lib/hosts";
import { panelTabId } from "../../lib/dock-panels";
import { useMainViewVisible } from "../../lib/main-view-visibility";
import { usePRTabs } from "../../lib/pr-tabs";
import { useSidebarViewStore } from "../../stores/sidebar-view-store";
import { useCloudSessionLive } from "../../hooks/useCloudSessionLive";
import { useSessionBrowserLink } from "../../hooks/useSessionBrowserLink";
import { useCloudSessionEventStream } from "../../hooks/useCloudSessionEvents";
import { cloudFileReferenceQueryKey, resolveCloudFileReference, useCloudFileReferenceEvents } from "../../hooks/useCloudFileReferences";
import { useComposerLease } from "../../hooks/useComposerLease";
import { cloudSessionsQueryKey, refreshCloudSessionLifecycle, retryCloudArtifactFiles, sharedCloudWorkspacesQueryKey } from "../../hooks/useWorkspaceQuery";
import { inspectorIsOpen, useUiStore } from "../../stores/ui-store";
import { parseArtifactLink, sessionArtifactPath } from "../../lib/session-links";
import { readCloudRenderRef } from "../../lib/render-frame";
import { appI18n } from "../../i18n";
import { SendsDirectly } from "./chatBubble";
import { refreshAccountQueries } from "../../lib/account-queries";
import { cloudAgentAccountsListKey, cloudSessionAccountKey } from "../../hooks/useCloudAgentAccounts";
import { providerConnectionsKey, useProviderConnections } from "../../hooks/useProviderConnections";
import type { CloudCpClientEvent, CloudCpSessionChatSettings } from "../../lib/cloud-cp";
import { cloudChatStartingInPlace, cloudSessionFacts, cloudStartupProblem, isWorkspaceFailure, resumeCloudSession, type CloudStartupProblem } from "../../lib/cloud-lifecycle";
import { PLAN_REFUSAL_CODES } from "../../lib/cloud-cp/client";
import { FREE_CLOUD_USED_CODE } from "../../lib/cloud-free";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import { forgetCloudOpening, useCloudOpening } from "../../lib/cloud-opening";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { reconnectCloudSessionEvents } from "../../lib/cloud-cp/session-events-hub";
import { narrowComposerFiles, searchComposerFiles, type ComposerFileList } from "../../lib/cloud-composer-files";
import { describeCloudError } from "../../lib/cloud-error-copy";
import { withMoveStateText } from "../../lib/cloud-move-state";
import { reportPlanRefusal } from "../../lib/cloud-telemetry";
import { useCloudBilling } from "../../hooks/useCloudBilling";
import { cloudSessionScriptsEnded, groupScriptRuns, parseScriptStepPayload, SCRIPT_STEP_EVENT, type ScriptRun } from "../../lib/cloud-script-runs";
import { CHAT_EVENTS_CACHE_MS, cloudChatHistoryKey, loadCloudChatHistory, loadOlderCloudChatEvents, CLOUD_CHAT_READ_BACK_PAGES, readBackToCloudChat, mergeCloudEvents, streamedCloudChatEvents, type CloudChatHistory } from "../../lib/cloud-chat-history";
import { useSessionLinkNavigation } from "../../lib/use-session-link-navigation";
import type { ChatDraftExcerptReference, CloudSwitchReceipt, CloudSwitchTarget } from "../../lib/chat-drafts";
import { CLOUD_ARTIFACT_CHANGED_EVENT } from "../../hooks/useArtifactFileChanges";
import type { ActivityKind, ApprovalMode, ChatConfigOption, ChatSkill, ConversationActivity, ConversationBranchPoint, ConversationContentSummary, ConversationItem, ConversationMessage, ConversationPlan, ConversationSnapshot, ConversationTurn, ConversationUsage, DiffFile, FileChangeFile, OrchestratorMessageDetail, PlanStep, SessionEndedBy, SystemEventDetail, TurnStoppedBy, TurnSettings } from "../../types/conversation";
import type { TerminalTarget } from "../../types/terminal";
import { isOrchestratorSession, type SessionProvisionStep, type WorkspaceSession } from "../../types/workspace";
import { daemonTurnIds } from "./background-turns";
import { requestWorkspaceRetry, startupRetryErrorText } from "../CloudSessionStartupError";
import { CLOUD_STARTUP_STEPS, cloudDelivery, cloudFailedStartupStep, cloudWorkerComingForMessages } from "../../../../../packages/shared/cloud/session-lifecycle";
import { scriptRunStatusText, scriptRunTitle } from "../ScriptRunPanel";
import { agentLabel } from "../../lib/agent-options";
import { cloudCatalogModel, cloudCatalogOffers, sameCloudModel } from "../../lib/cloud-model-catalog";
import { formatEffortLabel } from "../settings/EffortPicker";
import { cloudModelLabel } from "../../lib/agent-model-choices";
import { useCloudSessionAccountSwitch } from "../SessionAccountSummary";
import { ComposerErrorNotice, switchEffort, type AgentSwitchProps, type PendingAgentSwitch } from "./AgentSwitchPicker";
import { AGENT_SWITCH_FAILED } from "../../lib/composer-send-failure";
import { uiUsage } from "../../lib/ui-usage-telemetry";
import { useCloudAgentSwitch, type AgentSwitchTransition } from "../../hooks/useCloudAgentSwitch";
import { apiErrorMessage } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { ChatWorkspace, SENT_OUTSIDE_TRANSCRIPT, type ChatRetryControl } from "./ChatWorkspace";
import { HiddenWorkerReportsContext, useWorkerUpdateIndex } from "./WorkerUpdates";
import { useIndependentSideChats } from "./IndependentSideChats";
import { useSideChatSurface } from "./sideChatSelection";
import type { SideChatSendRequest } from "./sideChatBackend";
import { type SideChatTabs, type SideChatsState, useSideChatsAvailable } from "../../lib/side-chats";
import { cloudAttachmentIdOf, cloudSideChatBackend, cloudSideChatsHeld, cloudSideChatsKey } from "../../lib/cloud-side-chats";
import type { OutgoingAttachment } from "../../lib/attachment-uploads";
import { formatCapturedFileReferences } from "../../../shared/chat-file-reference";
import { CONTINUE_STOPPED_TURN_PROMPT } from "./continue-prompt";
import { AdaptiveStreamPacingContext, PendingSteerDelete } from "./ChatTimelineItems";
import { MAX_CLOUD_CP_BINARY_BYTES } from "../../../shared/cloud-binary";
import { CloudBackgroundTasks } from "./CloudBackgroundTasks";
import { CloudAttachmentSourceProvider } from "./CloudMessageAttachments";
import { LOCAL_TURN_PREFIX, recordCloudSend, rememberCloudUpload, sentCloudAttachments, settleCloudSend, useCloudSends, withCloudSends, type CloudSentMessage, type CloudSteerOutcomes, type PreparedSend } from "../../lib/cloud-sent-messages";
import { rememberSentAttachments } from "../../lib/sent-attachment-previews";
import { CommandRunsContext, useCommandRuns } from "./CommandRuns";
import { cloudAttachmentReference, cloudMessageAttachments, splitCloudAttachmentReferences, uploadCloudAttachment, type CloudAttachment } from "../../lib/cloud-attachments";
import { approvalStepDown, CLOUD_SETTINGS_WAIT_MS, cloudSettingsReady, lastSentApproval, pickCloudApproval, savedCloudApproval, settleCloudApproval, storedUnsavedApproval, unreadCloudApproval, type CloudApprovalPick } from "../../../../../packages/shared/chat/cloud-approval";
import type { ApprovalModeLimits } from "./TurnSettingsBar";
import { SharedComposerNotice, sharedComposerNoticeShows } from "./SharedComposerNotice";
import { SharedComposerStrip, SharedDraftReader, sharedComposerStripShows } from "./SharedComposerStrip";
import { useSharedComposer } from "./useSharedComposer";
import type { SharedPerson } from "../../lib/person-color";
import { flushSync } from "react-dom";
import { MentionTintContext, type MentionTint } from "./MentionChip";
import type { ComposerMentionSource } from "./ChatComposer";
import { mentionRateLimit, mentionRefusal, mentionRefusalKey, mentionToken, mentionWorkspaceName, parseEventMentions, type ComposerMention } from "../../lib/cloud-mentions";
import { cloudInboxQueryKey, mentionMetadata, probeCloudInbox } from "../../lib/cloud-notifications";
import { clearMentionFocus, mentionFallbackEvents, mentionMessageId, useMentionFocus } from "../../lib/cloud-mention-open";
import { useCloudInboxSupport } from "../../hooks/useCloudNotifications";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { useWindowAttention } from "../../hooks/useWindowAttention";
import type { CloudCpAside, CloudCpAsideListResponse, CloudCpMentionCandidates, CloudCpNotificationListResponse } from "../../lib/cloud-cp/types";
import {
	ASIDE_REPLY_EVENT,
	ASIDE_STATE_EVENTS,
	asideIdOf,
	asideIsOpen,
	asideReplyOf,
	closeAside,
	cloudAsidesKey,
	fromAsideOf,
	openAside,
	openCommentDraft,
	openMessageComments,
	toggleAside,
	useOpenAside,
} from "../../lib/cloud-asides";
import { CommentMarkersContext, type CommentMarkers, type MessageComments } from "./AsideMarker";
import { CloudAsidePane, CloudCommentDraftPane, CommentThreadListView, type AsideFallback } from "./AsidePane";
import { Button } from "../ui/button";
import { artifactAtPath } from "../../../../../packages/shared/artifacts/deliverables";
import { sameSentence, usageLimitSentence } from "../../../../../packages/shared/chat/usage-limit";
import { cloudPullRequestAutomation, type PullRequestAutomation } from "../../../../../packages/shared/chat/pull-request-automation";
import { cloudTurnFailureMessage } from "../../../../../packages/shared/chat/cloud-turn-failure";
import { CloudChatNudge } from "../nudges/Nudges";
import { isPlanPausedReason, latestPlanPauseNotice, planHoldsOpenWake, planResetPassed, planPauseFromNotice, planPauseFromRefusal, planPauseFromSession, type CloudPlanPause } from "../../lib/cloud-plan-pause";

type EventPayload = {
	transitionId?: unknown;
	attempt?: unknown;
	/** The chat's own end for a turn the control plane said had ended (withEndedTurns): its outcome is not read yet. */
	synthetic?: unknown;
	/** chat.user_message: the failed turn a retry sends again. */
	retryOfTurnId?: unknown;
	/** chat.user_message from a parked agent's own background work, which a retry cannot send again. */
	agentWake?: unknown;
	/** chat.turn_started: the epoch of the worker that took the turn. */
	workerEpoch?: unknown;
	/** worker.connected and worker.ready: the epoch of the worker that connected. */
	epoch?: unknown;
	/**
	 * chat.turn_interrupted: why a turn ended before it started (deleted,
	 * interface_switch, steered), or session_ended for a turn its session's end cut
	 * off; chat.turn_aborted: author_cannot_write for a message the control plane
	 * did not run, usage_limit for a turn its agent's own usage limit stopped.
	 */
	reason?: unknown;
	/** chat.turn_aborted of reason usage_limit: when the limit resets, when the provider said. */
	resetsAt?: unknown;
	/** chat.turn_interrupted of reason session_ended: who ended the session, when known. */
	endedBy?: unknown;
	/** chat.turn_interrupted without a reason: the person whose Stop ended the turn, when known. */
	stoppedBy?: unknown;
	/** chat.user_message: the files the message carries. */
	attachments?: unknown;
	/** chat.user_message: a Continue after a Stop. */
	continuation?: unknown;
	/** chat.user_message and chat.turn_steered: the people and teams it named, with their names then. */
	mentions?: unknown;
	/** chat.user_message and chat.turn_steered: the aside a message that named people started. */
	asideId?: unknown;
	/** workspace.setup */
	status?: unknown;
	step?: unknown;
	exitCode?: unknown;
	durationMs?: unknown;
	output?: unknown;
	command?: unknown;
	dir?: unknown;
	user?: unknown;
	groups?: unknown;
	logPath?: unknown;
	hint?: unknown;
	clientMessageId?: unknown;
	requestId?: unknown;
	decision?: unknown;
	decisions?: unknown;
	summary?: unknown;
	toolKind?: unknown;
	steering?: unknown;
	/** chat.turn_steer_requested, chat.turn_steered, chat.turn_steer_failed: the queued turn whose message the steer carries. */
	queuedTurnId?: unknown;
	/** chat.turn_steered, chat.turn_steer_failed: the person deleted the queued message while the agent was taking its steer. */
	deleteRequested?: unknown;
	error?: unknown;
	text?: unknown;
	/**
	 * chat.user_message: the model and effort the message was sent with.
	 * session.model_unavailable: the project's model the account lacks.
	 */
	model?: unknown;
	/** session.model_unavailable: the agent whose account lacks the model. */
	harness?: unknown;
	/** session.effort_unavailable: the effort left out, and "reviewer" when it was the reviewer's. */
	effort?: unknown;
	role?: unknown;
	usedModel?: unknown;
	reasoningEffort?: unknown;
	origin?: unknown;
	senderLabel?: unknown;
	senderSessionId?: unknown;
	senderProjectId?: unknown;
	senderDisplayName?: unknown;
	displayText?: unknown;
	/** chat.user_message with origin automation: the pull request event it reports. */
	automation?: unknown;
	turnId?: unknown;
	activity?: unknown;
	itemId?: unknown;
	authorUserId?: unknown;
	authorName?: unknown;
	subjectKind?: unknown;
	content?: unknown;
};

/** `unsavedApproval` marks a permission mode Cloud does not hold yet. */
type CloudTurnSettings = TurnSettings & { executionMode?: "agent" | "plan"; unsavedApproval?: CloudApprovalPick["unsaved"] };

function modelForTurn(settings: CloudTurnSettings, inheritedModel?: string, fastMode?: boolean) {
	return settings.model || (settings.reasoningEffort || fastMode ? inheritedModel : undefined);
}

function allowedApprovalModes(harness: string, ceiling?: "read-only" | "standard" | "trusted"): ApprovalMode[] {
	if (ceiling === "read-only" || !ceiling) return [];
	if (ceiling === "standard") return harness === "codex" ? ["accept-edits", "auto"] : ["default", "accept-edits", "auto"];
	return ["default", "accept-edits", "auto", "bypass-permissions"];
}

// The approval mode the composer shows when the user hasn't picked one: what
// the worker runs a turn without one with, which is the project's (current),
// else from the session's mode (trusted skips prompts; standard accepts edits
// for Claude and auto-reviews for Codex). It is only shown: such a turn is sent without an approval mode, so
// the worker can step down when the adapter does not offer this one.
function defaultApprovalMode(harness: string, modes: ApprovalMode[], ceiling?: "read-only" | "standard" | "trusted", current?: string): ApprovalMode | undefined {
	const chosen = modes.find((mode) => mode === current);
	if (chosen) return chosen;
	const preferred: ApprovalMode | undefined = ceiling === "trusted"
		? "bypass-permissions"
		: ceiling === "standard" ? (harness === "codex" ? "auto" : "accept-edits") : undefined;
	return preferred && modes.includes(preferred) ? preferred : modes[0];
}

/**
 * The approval mode a turn that asks for `wanted` runs with: `wanted` when
 * `offered` has it, else the closest weaker mode it has, else undefined.
 */
export function effectiveApprovalMode(harness: string, wanted: ApprovalMode, offered: readonly ApprovalMode[]): ApprovalMode | undefined {
	const order = approvalStepDown(harness);
	const start = order.indexOf(wanted);
	if (start < 0) return offered.includes(wanted) ? wanted : undefined;
	return order.slice(start).find((mode) => offered.includes(mode));
}

// Claude's session modes, as the approval modes the composer names them.
const CLAUDE_MODE_APPROVAL = new Map<string, ApprovalMode>([
	["default", "default"],
	["acceptEdits", "accept-edits"],
	["auto", "auto"],
	["bypassPermissions", "bypass-permissions"],
]);

/**
 * The approval mode deciding `approval` with `decisionId` leaves Plan mode
 * for, or undefined. Claude asks before it leaves Plan mode (its ExitPlanMode
 * tool, an ACP switch_mode request) with one option per mode it can carry on
 * in, and "plan" to keep planning.
 */
function planExitApprovalMode(approval: ConversationItem | undefined, decisionId: string): ApprovalMode | undefined {
	if (approval?.kind !== "activity" || approval.activityKind !== "approval" || approval.detail?.toolKind !== "switch_mode") return undefined;
	return CLAUDE_MODE_APPROVAL.get(decisionId);
}

/**
 * The session's approval modes a model can run. A worker that does not say
 * which modes a model offers (an older one) leaves every mode the session allows.
 */
function modelApprovalModes(sessionModes: ApprovalMode[], model?: { approvalModes?: ApprovalMode[] }): ApprovalMode[] {
	const offered = model?.approvalModes;
	return offered ? sessionModes.filter((mode) => offered.includes(mode)) : sessionModes;
}

function savedApprovalMode(value: unknown): ApprovalMode | undefined {
	return value === "default" || value === "accept-edits" || value === "auto" || value === "bypass-permissions" ? value : undefined;
}

// A saved approval mode counts only with approvalModeChosen: older builds
// also saved the shown default this way, and sending it as the user's pick
// overrode the session's mode (a trusted Chat asked before every command).
export const CLOUD_SETTINGS_SHARE_RETRY_MS = 5_000;
/** Cloud never answered, so the request may or may not have gone through. */
const unanswered = (error: unknown) => error instanceof CloudCpError && error.status === 0;

export function readCloudTurnSettings(key: string): CloudTurnSettings {
	try {
		const saved = JSON.parse(localStorage.getItem(key) ?? "null");
		if (!saved || typeof saved !== "object") return {};
		return {
			executionMode: saved.executionMode === "plan" || saved.executionMode === "agent" ? saved.executionMode : undefined,
			model: typeof saved.model === "string" ? saved.model : undefined,
			reasoningEffort: typeof saved.reasoningEffort === "string" ? saved.reasoningEffort : undefined,
			fastMode: saved.fastMode === true || undefined,
			approvalMode: saved.approvalModeChosen === true ? savedApprovalMode(saved.approvalMode) : undefined,
			unsavedApproval: storedUnsavedApproval(saved.unsavedApproval),
		};
	} catch {
		return {};
	}
}

function writeCloudTurnSettings(key: string, settings: CloudTurnSettings) {
	const { approvalMode, ...rest } = settings;
	localStorage.setItem(key, JSON.stringify(approvalMode ? { ...rest, approvalMode, approvalModeChosen: true } : rest));
}

function rememberAgentSwitchPick(key: string, pick: PendingAgentSwitch) {
	const settings = {
		...readCloudTurnSettings(key), model: pick.model || undefined, reasoningEffort: switchEffort(pick), fastMode: undefined,
		...(pick.approvalMode ? { approvalMode: pick.approvalMode } : {}),
	};
	try {
		writeCloudTurnSettings(key, settings);
		writeSeenNativeSettings(key.replace("cloud-chat-settings:", "cloud-chat-native:"), { switched: Boolean(settings.model || settings.reasoningEffort) });
	} catch {
		// Storage unavailable: the mounted composer still keeps the choice.
	}
	return settings;
}

// The model and effort the session's agent was last known to be on: what its
// worker last reported, or, while the session is in the terminal, what it was
// started with there. `sequence` is the newest event read before the report.
interface SeenNativeSettings { model?: string; reasoningEffort?: string; sequence?: number; terminal?: boolean; switched?: boolean }

function readSeenNativeSettings(key: string): SeenNativeSettings | undefined {
	try {
		const saved = JSON.parse(localStorage.getItem(key) ?? "null");
		if (!saved || typeof saved !== "object") return undefined;
		return {
			model: typeof saved.model === "string" ? saved.model : undefined,
			reasoningEffort: typeof saved.reasoningEffort === "string" ? saved.reasoningEffort : undefined,
			sequence: typeof saved.sequence === "number" ? saved.sequence : undefined,
			terminal: saved.terminal === true || undefined,
			switched: saved.switched === true || undefined,
		};
	} catch {
		return undefined;
	}
}

function writeSeenNativeSettings(key: string, seen: SeenNativeSettings) {
	try {
		localStorage.setItem(key, JSON.stringify({ ...seen, model: seen.model || undefined, reasoningEffort: seen.reasoningEffort || undefined }));
	} catch {
		// Without it, a pick still holds for this mounted session.
	}
}

/** A session in the terminal was started on its Chat pick, so another model reported after it is the terminal's own (/model). */
export function recordCloudTerminalSelection(orgId: string, sessionId: string, provider: string) {
	const { model, reasoningEffort } = readCloudTurnSettings(`cloud-chat-settings:${orgId}:${sessionId}:${provider}`);
	if (model) writeSeenNativeSettings(`cloud-chat-native:${orgId}:${sessionId}:${provider}`, { model, reasoningEffort, terminal: true });
}

// The project's remembered approval mode. Only "Remember for this project"
// ever wrote this key, so a value saved before approvalModeChosen existed is
// still the user's pick.
function readRememberedApprovalMode(key: string): ApprovalMode | undefined {
	try {
		const saved = JSON.parse(localStorage.getItem(key) ?? "null");
		return saved && typeof saved === "object" ? savedApprovalMode(saved.approvalMode) : undefined;
	} catch {
		return undefined;
	}
}

function eventPayload(event: CloudCpClientEvent): EventPayload {
	return event.payload && typeof event.payload === "object" ? (event.payload as EventPayload) : {};
}

/** The files a chat.user_message event lists. */
function eventAttachments(event: CloudCpClientEvent): CloudAttachment[] {
	const listed = eventPayload(event).attachments;
	if (!Array.isArray(listed)) return [];
	return listed.flatMap((item: unknown) => {
		if (!item || typeof item !== "object") return [];
		const { id, fileName, contentType, size } = item as Record<string, unknown>;
		return typeof id === "string" && typeof fileName === "string" && typeof contentType === "string" && typeof size === "number"
			? [{ id, fileName, contentType, size }] : [];
	});
}

function eventText(event: CloudCpClientEvent): string | undefined {
	const text = eventPayload(event).text;
	return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

/** The queued turn whose message a steer event carries, if it carries one. */
function queuedSteerTurnID(event: CloudCpClientEvent): string | undefined {
	if (event.type !== "chat.turn_steer_requested" && event.type !== "chat.turn_steered" && event.type !== "chat.turn_steer_failed") return undefined;
	const queuedTurnID = eventPayload(event).queuedTurnId;
	return typeof queuedTurnID === "string" && queuedTurnID ? queuedTurnID : undefined;
}

/** Who a steer is from: the orchestrator's reads as its message did, anyone else's as the person's. */
function steerOrigin(payload: ReturnType<typeof eventPayload>): { origin: string; senderDisplayName?: string; senderSessionId?: string; senderProjectId?: string; pullRequestEvent?: PullRequestAutomation } {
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

/**
 * A queued message's steer the control plane has asked of the agent and not
 * settled after this long is read as failed. The worker answers within 45 s or
 * the request expires, and the control plane records the expiry the next time
 * the worker polls; a worker gone silent never does, and the message must not
 * read as steering forever. The margin covers clock skew.
 */
export const QUEUED_STEER_STALE_MS = 90_000;

/** Whether a steer request is past the time it can be answered in. */
function queuedSteerStale(requested: CloudCpClientEvent, now: number | undefined): boolean {
	return now !== undefined && Date.parse(requested.createdAt) + QUEUED_STEER_STALE_MS <= now;
}

/** The row's error for a queued message whose steer failed: why, that it is back in the queue, and how to retry. */
export function couldNotSteer(reason?: string): string {
	const why = reason?.trim().replace(/\.$/, "");
	return `Couldn't steer${why ? `: ${why}` : ""}. It's back in the queue; select Steer to try again.`;
}

/**
 * Why the agent did not take the steer of each queued message whose last
 * steer failed, by its turn: the message is back in the queue, in its place,
 * and its row says so. A steer asked or taken since clears it. With now, a
 * steer left unanswered past QUEUED_STEER_STALE_MS has failed too.
 */
export function cloudQueuedSteerErrors(events: readonly CloudCpClientEvent[], now?: number): Record<string, string> {
	const errors: Record<string, string> = {};
	const pending = new Map<string, CloudCpClientEvent>();
	for (const event of events) {
		const queuedTurnID = queuedSteerTurnID(event);
		if (!queuedTurnID) continue;
		delete errors[queuedTurnID];
		pending.delete(queuedTurnID);
		if (event.type === "chat.turn_steer_requested") pending.set(queuedTurnID, event);
		if (event.type !== "chat.turn_steer_failed") continue;
		const reason = eventPayload(event).error;
		errors[queuedTurnID] = couldNotSteer(typeof reason === "string" ? reason : undefined);
	}
	for (const [queuedTurnID, requested] of pending) {
		if (queuedSteerStale(requested, now)) errors[queuedTurnID] = couldNotSteer("the agent did not answer in time");
	}
	return errors;
}

/**
 * The queued messages being steered into the running turn: asked of the agent,
 * not answered, and not past QUEUED_STEER_STALE_MS at now. A person's shows in
 * that turn meanwhile (toSnapshot); any other stays in the queue, marked steering.
 */
export function cloudSteeringQueuedTurns(events: readonly CloudCpClientEvent[], now?: number): Set<string> {
	const pending = new Map<string, CloudCpClientEvent>();
	const ended = new Set<string>();
	for (const event of events) {
		const queuedTurnID = queuedSteerTurnID(event);
		if (queuedTurnID) {
			if (event.type === "chat.turn_steer_requested") pending.set(queuedTurnID, event);
			else pending.delete(queuedTurnID);
			continue;
		}
		const turnID = eventTurnID(event);
		if (turnID && (event.type === "chat.turn_interrupted" || event.type === "chat.turn_started" || event.type === "chat.turn_completed" || event.type === "chat.turn_aborted")) ended.add(turnID);
	}
	return new Set([...pending].filter(([turnID, requested]) => !ended.has(turnID) && !queuedSteerStale(requested, now)).map(([turnID]) => turnID));
}

const STEER_EVENTS = new Set(["chat.turn_steer_requested", "chat.turn_steered", "chat.turn_steer_failed"]);

function steerKey(event: CloudCpClientEvent): string | undefined {
	if (!STEER_EVENTS.has(event.type)) return undefined;
	const id = eventPayload(event).clientMessageId;
	return queuedSteerTurnID(event) ?? (typeof id === "string" && id ? id : undefined);
}

export function cloudSteerOutcomes(events: readonly CloudCpClientEvent[], now?: number): CloudSteerOutcomes {
	const outcomes = new Map<string, { state: "pending" | "steered" } | { state: "failed"; reason?: string }>();
	for (const event of events) {
		const key = steerKey(event);
		if (!key || queuedSteerTurnID(event)) continue;
		if (event.type === "chat.turn_steered") outcomes.set(key, { state: "steered" });
		else if (event.type === "chat.turn_steer_failed") {
			const reason = eventPayload(event).error;
			outcomes.set(key, { state: "failed", ...(typeof reason === "string" && reason ? { reason } : {}) });
		} else outcomes.set(key, queuedSteerStale(event, now) ? { state: "failed", reason: "chat.draft.steerNoAnswer" } : { state: "pending" });
	}
	return outcomes;
}

function sameOutcomes(a: CloudSteerOutcomes, b: CloudSteerOutcomes): boolean {
	return a.size === b.size && [...a].every(([id, outcome]) => b.get(id)?.state === outcome.state);
}

/** When the next unanswered steer turns stale after `after`, or undefined with none left. */
export function nextQueuedSteerDeadline(events: readonly CloudCpClientEvent[], after: number): number | undefined {
	const pending = new Map<string, CloudCpClientEvent>();
	for (const event of events) {
		const key = steerKey(event);
		if (!key) continue;
		if (event.type === "chat.turn_steer_requested") pending.set(key, event);
		else pending.delete(key);
	}
	const deadlines = [...pending.values()].map((event) => Date.parse(event.createdAt) + QUEUED_STEER_STALE_MS).filter((deadline) => deadline > after);
	return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
}

/** A refused or unreachable queued steer, as the row's error. */
function queuedSteerRefusal(error: unknown): Error {
	if (!(error instanceof CloudCpError)) {
		return new Error(couldNotSteer(error instanceof TypeError || !(error instanceof Error)
			? "Orchestrator Cloud could not be reached" : error.message));
	}
	switch (error.code) {
		case "TURN_NOT_STEERABLE":
			return new Error(couldNotSteer("the agent's running turn can't take guidance"));
		case "STEER_CONTENT_UNSUPPORTED":
			return new Error(appI18n.t("chat.steerFilesUnsupported"));
		case "TURN_NOT_QUEUED":
			return new Error("This message is no longer queued: the agent started on it, or it ended.");
		case "STEER_IN_PROGRESS":
			return new Error("This message is already being steered into the running turn.");
		default:
			return new Error(couldNotSteer(error.message));
	}
}

const TURN_END_EVENTS = new Set(["chat.turn_completed", "chat.turn_interrupted", "chat.turn_failed", "chat.turn_aborted"]);

/**
 * The models and efforts Chat's own turns may have put the agent on since a
 * report: the last turn to end, and every turn not ended by `sequence`. A
 * report naming one of them is Chat's doing, not a change made in the terminal.
 */
export function chatTurnSelections(events: readonly CloudCpClientEvent[], sequence: number | undefined): Pick<CloudTurnSettings, "model" | "reasoningEffort">[] {
	const turns = new Map<string, { selection: Pick<CloudTurnSettings, "model" | "reasoningEffort">; end?: number }>();
	let lastEnded: string | undefined;
	for (const event of events) {
		const payload = eventPayload(event);
		if (typeof payload.turnId !== "string") continue;
		if (event.type === "chat.user_message") {
			turns.set(payload.turnId, { selection: {
				model: typeof payload.model === "string" && payload.model ? payload.model : undefined,
				reasoningEffort: typeof payload.reasoningEffort === "string" && payload.reasoningEffort ? payload.reasoningEffort : undefined,
			} });
		} else if (TURN_END_EVENTS.has(event.type)) {
			const turn = turns.get(payload.turnId);
			if (!turn) continue;
			turn.end = event.sequence;
			lastEnded = payload.turnId;
		}
	}
	return [...turns].flatMap(([id, turn]) =>
		id === lastEnded || turn.end === undefined || sequence === undefined || turn.end > sequence ? [turn.selection] : []);
}

/** Whether a turn that ran after `sequence` was sent before the loaded events, so its model isn't known. */
function hasTurnSentEarlier(events: readonly CloudCpClientEvent[], sequence: number): boolean {
	const sent = new Set(events.filter((event) => event.type === "chat.user_message").map((event) => eventPayload(event).turnId));
	return events.some((event) => event.sequence > sequence && (event.type === "chat.turn_started" || TURN_END_EVENTS.has(event.type)) && !sent.has(eventPayload(event).turnId));
}

/**
 * The model and effort a turn sent without them runs: the last a message was
 * sent with. A session's first prompt carries the model it launched with, and
 * the agent keeps a model it was given for the turns after it, across a wake
 * too. Undefined when no message named a model: the agent runs its default.
 */
export function lastChosenChatSettings(events: readonly CloudCpClientEvent[] | undefined): Pick<CloudTurnSettings, "model" | "reasoningEffort"> | undefined {
	let reasoningEffort: string | undefined;
	for (let index = (events?.length ?? 0) - 1; index >= 0; index--) {
		const event = events![index];
		if (event.type === "chat.agent_switched") return undefined;
		if (event.type !== "chat.user_message") continue;
		const payload = eventPayload(event);
		if (reasoningEffort === undefined && typeof payload.reasoningEffort === "string" && payload.reasoningEffort !== "") reasoningEffort = payload.reasoningEffort;
		if (typeof payload.model === "string" && payload.model !== "") return { model: payload.model, reasoningEffort };
	}
	return undefined;
}

/** The model a turn's message named, when that message is loaded and named one. */
function turnModel(events: readonly CloudCpClientEvent[], turnId: string): string | undefined {
	const message = events.find((event) => event.type === "chat.user_message" && eventTurnID(event) === turnId);
	const model = message && eventPayload(message).model;
	return typeof model === "string" && model !== "" ? model : undefined;
}

function eventTurnID(event: CloudCpClientEvent): string | undefined {
	const turnID = eventPayload(event).turnId;
	return typeof turnID === "string" && turnID !== "" ? turnID : undefined;
}

/** Who may answer what a turn's agent asks for: whoever sent its message, and the session's owner while they are here. */
function answererNames(items: readonly ConversationItem[], turnId: string | undefined, people: readonly SharedPerson[], ownerId: string | undefined): string {
	const author = items.find((item) => item.kind === "message" && item.turnId === turnId && item.authorName);
	const names = [author?.kind === "message" ? author.authorName : undefined, people.find((person) => person.userId === ownerId)?.name];
	const known = [...new Set(names.filter((name) => name !== undefined))];
	return new Intl.ListFormat(appI18n.language, { type: "disjunction" }).format(known.length > 0 ? known : [appI18n.t("chat.together.owner")]);
}

/**
 * The turns of the messages this viewer sent: the ones a queued edit
 * (editQueuedMessage) may change, which the control plane allows only their
 * author. A message an orchestrator or automation sent has no author.
 */
export function ownMessageTurns(events: readonly CloudCpClientEvent[] | undefined, viewerUserId: string | undefined): Set<string> {
	const turns = new Set<string>();
	if (!viewerUserId) return turns;
	for (const event of events ?? []) {
		const turnID = eventTurnID(event);
		if (event.type === "chat.user_message" && turnID && eventPayload(event).authorUserId === viewerUserId) turns.add(turnID);
	}
	return turns;
}

/**
 * What a refused delete of a queued message says (cancelTurn), or undefined
 * when there is nothing left to delete: the agent already ran it, and the
 * dock lets it go with the next read.
 */
/**
 * A delete that came too late: the agent had already taken the queued message
 * as a steer, so it was delivered. Said in the chat as well as on the row,
 * which leaves the queue with the steer.
 */
export class AlreadyDeliveredError extends Error {
	readonly code: string = "ALREADY_DELIVERED_ERROR";
	constructor() {
		super("Not deleted: the agent had already taken this message as a steer into its running turn, so it was delivered.");
		this.name = "AlreadyDeliveredError";
	}
}

function queuedDeleteRefusal(error: unknown): Error | undefined {
	if (!(error instanceof CloudCpError)) return error instanceof Error ? error : new Error("The message could not be deleted. Try again.");
	switch (error.code) {
		case "TURN_FINISHED":
			return undefined;
		case "TURN_NOT_QUEUED":
			// deleteQueuedMessage left the turn as it was: the agent took it, or it
			// was stopped or ended otherwise.
			return new Error("This message is no longer queued, so it was not deleted. If the agent started on it, stop that turn instead.");
		case "SESSION_TERMINATED":
			return new Error("This session has ended, so this message can no longer be deleted.");
		case "ALREADY_STEERED":
			return new AlreadyDeliveredError();
		case "STEER_IN_PROGRESS":
			return new Error("This message is being steered into the running turn, so it can't be deleted now. Try again once the steer settles.");
		case "forbidden":
			return new Error("Only the person who sent this message, whoever started the session, or a workspace admin can delete it.");
		default:
			return error;
	}
}

/** The control plane refused a Stop, steer or answer because its turn had already ended. */
export function cloudTurnEnded(error: unknown): error is CloudCpError {
	return error instanceof CloudCpError && (error.code === "TURN_FINISHED" || error.code === "turn_finished");
}

/**
 * The events with an end for each turn the control plane said had ended
 * (by the sequence the chat held then), until the turn's own end arrives or
 * a later attempt starts it again: a Stop or steer that lost the race to the
 * turn's end must not leave the chat showing it running.
 */
export function withEndedTurns(events: CloudCpClientEvent[], ended: Readonly<Record<string, number>>): CloudCpClientEvent[] {
	const last = events.at(-1);
	if (!last) return events;
	const running = new Map<string, boolean>();
	const restarted = new Set<string>();
	for (const event of events) {
		const turnID = eventTurnID(event);
		if (!turnID || ended[turnID] === undefined) continue;
		if (TURN_OUTCOME_EVENTS.has(event.type)) running.set(turnID, false);
		else if (event.type === "chat.turn_started") {
			running.set(turnID, true);
			if (event.sequence > ended[turnID]) restarted.add(turnID);
		} else if (!running.has(turnID)) running.set(turnID, true);
	}
	const open = [...running].flatMap(([turnID, live]) => live && !restarted.has(turnID) ? [turnID] : []);
	if (!open.length) return events;
	return [...events, ...open.map((turnId) => ({ sessionId: last.sessionId, sequence: last.sequence, type: "chat.turn_completed", payload: { turnId, synthetic: true }, createdAt: last.createdAt }))];
}

/** A turn the control plane said had ended: the newest sequence the chat held then, and whether its real end or a later start has since been read. */
export interface EndedTurnMarker {
	at: number;
	retired?: boolean;
	/** The sequence of the end or start that retired it: a refusal held below it predates that restart. */
	retiredAt?: number;
}

/** The markers still standing in for a turn's end, by turn. */
export function activeEndedTurns(markers: Readonly<Record<string, EndedTurnMarker>> | undefined): Record<string, number> {
	const active: Record<string, number> = {};
	for (const [turnID, marker] of Object.entries(markers ?? {})) if (!marker.retired) active[turnID] = marker.at;
	return active;
}

/**
 * The markers with every one whose turn's real end or a later start the
 * events hold retired, or the same object when none changed. A retired marker
 * keeps its sequence, so an older refusal arriving late cannot revive it.
 */
export function retireEndedTurns(events: readonly CloudCpClientEvent[], markers: Readonly<Record<string, EndedTurnMarker>>): Readonly<Record<string, EndedTurnMarker>> {
	let next = markers;
	for (const event of events) {
		const turnID = eventTurnID(event);
		const marker = turnID ? next[turnID] : undefined;
		if (!marker || marker.retired || event.sequence <= marker.at) continue;
		if (!TURN_OUTCOME_EVENTS.has(event.type) && event.type !== "chat.turn_started") continue;
		next = { ...next, [turnID!]: { ...marker, retired: true, retiredAt: event.sequence } };
	}
	return next;
}

/**
 * The markers with turnId marked ended as of held, or the same object when an
 * existing marker already covers it: a newer refusal's, or a restart read
 * after held, which a refusal sent before it cannot undo.
 */
export function markEndedTurn(markers: Readonly<Record<string, EndedTurnMarker>>, turnId: string, held: number): Readonly<Record<string, EndedTurnMarker>> {
	const marker = markers[turnId];
	if (marker && (marker.at >= held || (marker.retired && held < (marker.retiredAt ?? 0)))) return markers;
	return { ...markers, [turnId]: { at: held } };
}

export function appendCloudEvents(existing: CloudCpClientEvent[], incoming: CloudCpClientEvent[]): CloudCpClientEvent[] {
	const lastSequence = existing.at(-1)?.sequence ?? 0;
	return [...existing, ...incoming.filter((event) => event.sequence > lastSequence)];
}

// How long the stream gathers events before the chat redraws: one frame's
// worth, so a burst of deltas is one snapshot rebuild, not one per token.
const STREAM_FLUSH_MS = 32;
/** How often the chat's events are read while its stream is up: a safety net. */
export const CHAT_EVENTS_SAFETY_POLL_MS = 10_000;
/** How often they are read while the stream is down or still opening. */
export const CHAT_EVENTS_FALLBACK_POLL_MS = 1_000;
// Kept where the chat reads it; other readers prefetch with the same lifetime.
export { CHAT_EVENTS_CACHE_MS };

/**
 * Feeds a Cloud session's chat events into its cached list as the control
 * plane commits them, over the session's shared event stream, so a reply
 * streams in as it is written instead of a second at a time. The stream
 * starts after the newest event the poll already loaded (it waits for the
 * poll's first page rather than replaying the history) and reconnects with
 * backoff. Returns whether the stream is up, from the moment it opens: an idle
 * chat receives no event to prove it, and the chat polls quickly only while
 * the stream is down.
 */
function useCloudChatEventStream(orgId: string | undefined, sessionId: string, enabled: boolean): boolean {
	const { baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const batch = useRef<{ key: string; events: CloudCpClientEvent[]; timer?: number }>({ key: "", events: [] });
	const streamKey = `${orgId ?? ""}|${sessionId}`;
	useEffect(() => () => {
		if (batch.current.timer !== undefined) window.clearTimeout(batch.current.timer);
		batch.current = { key: "", events: [] };
	}, [streamKey]);
	const onEvent = useCallback((event: CloudCpClientEvent) => {
		if (!orgId || event.sessionId !== sessionId || typeof event.sequence !== "number") return;
		if (batch.current.key !== streamKey) batch.current = { key: streamKey, events: [] };
		const pending = batch.current;
		pending.events.push(event);
		pending.timer ??= window.setTimeout(() => {
			pending.timer = undefined;
			const events = pending.events;
			pending.events = [];
			if (!events.length || batch.current !== pending) return;
			queryClient.setQueryData<CloudCpClientEvent[]>(["cloud-chat-events", orgId, sessionId], (current) =>
				mergeCloudEvents(current ?? [], streamedCloudChatEvents(queryClient, orgId, sessionId, current ?? [], events)));
		}, STREAM_FLUSH_MS);
	}, [orgId, queryClient, sessionId, streamKey]);
	// Before the poll's first page there is nothing to resume from, and the
	// poll loads the history: the stream waits for it.
	const resumeAfter = useCallback(() => {
		const loaded = queryClient.getQueryData<CloudCpClientEvent[]>(["cloud-chat-events", orgId ?? "", sessionId]);
		return loaded ? loaded.at(-1)?.sequence ?? 0 : "loading" as const;
	}, [orgId, queryClient, sessionId]);
	const open = useCloudSessionEventStream({ baseUrl, orgId, sessionId, enabled, onEvent, resumeAfter });
	// A reopened stream reads the chat again, so a turn that ended while it was down cannot stay running.
	const openedFor = useRef<string>(undefined);
	useEffect(() => {
		if (!open || !orgId) return;
		if (openedFor.current === streamKey) void queryClient.invalidateQueries({ queryKey: ["cloud-chat-events", orgId, sessionId] });
		openedFor.current = streamKey;
	}, [open, orgId, queryClient, sessionId, streamKey]);
	return open;
}

const PLAN_REFUSAL_CODE_ALTERNATION = [...PLAN_REFUSAL_CODES].join("|");
// Failed MCP tools also report the code in parentheses or a JSON `code` field.
// A bare code is not enough: a failing test or grep can print it too.
const PLAN_REFUSAL_PATTERN = new RegExp(
	`\\((${PLAN_REFUSAL_CODE_ALTERNATION})\\)|"code"\\s*:\\s*"(${PLAN_REFUSAL_CODE_ALTERNATION})"`,
);
const CLI_PLAN_REFUSAL_PATTERN = new RegExp(`^\\s*(?:[\\w./][\\w./-]*\\s+=>\\s+)?ao: (${PLAN_REFUSAL_CODE_ALTERNATION}): \\S`);

/** A command or MCP tool that failed, by the same rule the timeline rows use. */
function failedTool(item: ConversationItem): item is ConversationItem & { kind: "activity" } {
	if (item.kind !== "activity") return false;
	if (item.activityKind === "command") return item.status === "failed";
	if (item.activityKind !== "mcp_tool") return false;
	return item.status === "failed" || item.detail?.success === false || Boolean(item.detail?.error);
}

/**
 * The plan refusal code a tool reported, if any. An agent's own call to
 * the control plane (an orchestrator spawning a worker) is refused inside the
 * sandbox, so the tool's output is the only place this desktop sees it. A
 * command reports it in its output, an MCP tool in its error.
 */
export function planRefusalCode(item: ConversationItem): string | undefined {
	if (item.kind === "activity" && item.activityKind === "command" && typeof item.detail?.output === "string") {
		// A shell loop can finish successfully after individual spawns are refused.
		for (const line of item.detail.output.split(/\r?\n/)) {
			const match = CLI_PLAN_REFUSAL_PATTERN.exec(line);
			if (match) return match[1];
		}
	}
	if (!failedTool(item) || item.activityKind !== "mcp_tool") return undefined;
	const text = [item.detail?.error, item.detail?.output].filter((part): part is string => typeof part === "string").join("\n");
	const match = PLAN_REFUSAL_PATTERN.exec(text);
	return match?.[1] ?? match?.[2];
}

/**
 * Why the agent's request was refused, with Upgrade for an org that can buy a
 * plan. A shared session runs on its owner's plan, not the viewer's org, so a
 * guest sees neither this org's plan nor a link to its billing.
 */
function PlanLimitNotice({ code, shared, onDismiss }: { code: string; shared: boolean; onDismiss: () => void }) {
	const { data, offering } = useCloudBilling();
	const plan = shared ? undefined : data?.limits?.plan ?? data?.plan;
	const planName = plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : undefined;
	const limit = data?.limits?.maxRunningSandboxes;
	const canUpgrade = offering.selfServeBilling && offering.canManageBilling;
	// The free hour being used is not a full plan: a trial is what lets them start.
	const freeCloudUsed = code === FREE_CLOUD_USED_CODE;
	const reason = freeCloudUsed ? appI18n.t("cloud.planLimit.freeCloudUsed")
		: !code.endsWith("_SLOTS_FULL") ? appI18n.t("cloud.planLimit.refused")
		: !planName ? appI18n.t("cloud.planLimit.slotsFull")
			: typeof limit === "number" && Number.isFinite(limit) && limit > 0
				? appI18n.t("cloud.planLimit.slotsFullWithLimit", { plan: planName, limit })
				: appI18n.t("cloud.planLimit.slotsFullOnPlan", { plan: planName });
	const nextStep = freeCloudUsed
		? appI18n.t(canUpgrade ? "cloud.planLimit.freeCloudUsedNext" : "cloud.planLimit.freeCloudUsedAskAdmin")
		: appI18n.t(canUpgrade ? "cloud.planLimit.stopOrUpgrade" : "cloud.planLimit.stopOrContactAdmin");
	return (
		<ComposerErrorNotice
			title={appI18n.t("cloud.planLimit.title")}
			message={shared ? appI18n.t("cloud.planLimit.contactOwner") : <>{reason}<span className="block">{nextStep}</span></>}
			onDismiss={onDismiss}
			action={!shared && canUpgrade ? (
				<Button
					type="button"
					variant="link"
					className="mt-1"
					onClick={() => {
						openCloudUpgrade(freeCloudUsed ? "free_cloud_used" : "limit_notice");
					}}
				>
					{appI18n.t("cloud.planLimit.upgrade")}
				</Button>
			) : undefined}
		/>
	);
}
/** A worker's turn_plan activity as the turn's plan, or undefined when it carries none. */
function cloudPlan(detail: Record<string, unknown>): ConversationPlan | undefined {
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

/** What a V2 orchestrator told the user, or their "While you were away" summary, as the control plane recorded it. */
function cloudOrchestratorMessage(raw: unknown): OrchestratorMessageDetail | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const { kind, text, detail, items } = raw as Record<string, unknown>;
	if ((kind !== "tell" && kind !== "digest") || typeof text !== "string" || !text) return undefined;
	const lines = kind === "digest" && Array.isArray(items) ? items.filter((item): item is string => typeof item === "string" && item !== "") : [];
	return { kind, text, ...(typeof detail === "string" && detail ? { detail } : {}), ...(lines.length > 0 ? { items: lines } : {}) };
}

/** A worker's usage activity as the conversation's context use, or undefined when it is malformed. */
function cloudUsage(detail: Record<string, unknown>): ConversationUsage | undefined {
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

const APPROVAL_SUBJECT_KINDS: readonly ActivityKind[] = ["command", "file_change", "mcp_tool"];

function cloudTurnDiff(patch: string): (DiffFile & { patch: string })[] {
	const files: (DiffFile & { patch: string })[] = [];
	let current: (DiffFile & { patch: string }) | undefined;
	let inHunk = false;
	for (const line of patch.split("\n")) {
		if (line.startsWith("diff --git ")) {
			if (current) files.push(current);
			const path = line.match(/^diff --git a\/.+ b\/(.+)$/)?.[1];
			current = path ? { path, status: "modified", additions: 0, deletions: 0, patch: line + "\n" } : undefined;
			inHunk = false;
		} else if (current) {
			current.patch += line + "\n";
			if (line.startsWith("new file mode")) current.status = "added";
			else if (line.startsWith("deleted file mode")) current.status = "deleted";
			else if (line.startsWith("rename from ")) { current.status = "renamed"; current.oldPath = line.slice(12); }
			else if (line.startsWith("rename to ")) { current.status = "renamed"; current.path = line.slice(10); }
			else if (!inHunk && line.startsWith("+++ b/")) current.path = line.slice(6);
			else if (line.startsWith("@@")) inHunk = true;
			else if (inHunk && line.startsWith("+")) current.additions++;
			else if (inHunk && line.startsWith("-")) current.deletions++;
		}
	}
	if (current) files.push(current);
	return files;
}

/**
 * A failed Setup step's command, who and where it ran, and its full log in the
 * sandbox; the timeline row words them.
 */
function projectSetupFailure(payload: EventPayload): SystemEventDetail["setupFailure"] {
	const text = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
	const groups = Array.isArray(payload.groups) ? payload.groups.filter((group): group is string => typeof group === "string") : [];
	const failure = {
		command: text(payload.command), user: text(payload.user), groups: groups.length > 0 ? groups : undefined,
		dir: text(payload.dir), logPath: text(payload.logPath),
	};
	return Object.values(failure).some((value) => value !== undefined) ? failure : undefined;
}

/**
 * The outcome of the project's Setup commands (Project settings > Scripts), as
 * a system row: Setup runs before the agent starts, so it belongs to no turn.
 */
function projectSetupActivity(event: CloudCpClientEvent): ConversationActivity {
	const payload = eventPayload(event);
	const status = payload.status === "succeeded" || payload.status === "timed_out" ? payload.status : "failed";
	const step = typeof payload.step === "number" && payload.step > 0 ? payload.step : undefined;
	const exitCode = typeof payload.exitCode === "number" ? payload.exitCode : undefined;
	const durationMs = typeof payload.durationMs === "number" ? payload.durationMs : undefined;
	const output = typeof payload.output === "string" && payload.output.trim() !== "" ? payload.output : undefined;
	const hint = typeof payload.hint === "string" && payload.hint.trim() !== "" ? payload.hint : undefined;
	return {
		kind: "activity", id: `cloud-project-setup-${event.sequence}`, sequence: event.sequence, revision: 1,
		activityKind: "system", status: status === "succeeded" ? "completed" : "failed",
		summary: status === "succeeded" ? "Setup passed" : status === "timed_out" ? "Setup timed out" : "Setup failed",
		detail: {
			event: "workspace.setup", setupStatus: status, setupStep: step, exitCode, durationMs, output,
			setupFailure: projectSetupFailure(payload), setupHint: hint,
		},
		createdAt: event.createdAt,
	};
}

/**
 * The session started on its agent's default model because the creator's
 * Cloud account cannot run the project's model, as a system row: the control
 * plane says so once, before the session's first turn.
 */
function modelUnavailableActivity(event: CloudCpClientEvent, sessionAgent: string): ConversationActivity | undefined {
	const payload = eventPayload(event);
	const model = typeof payload.model === "string" ? payload.model.trim() : "";
	if (!model) return undefined;
	const harness = typeof payload.harness === "string" && payload.harness ? payload.harness : sessionAgent;
	const used = payload.reason === "plan" && typeof payload.usedModel === "string" ? payload.usedModel : "";
	return {
		kind: "activity", id: `cloud-model-unavailable-${event.sequence}`, sequence: event.sequence, revision: 1,
		activityKind: "system", status: "completed",
		summary: used
			? appI18n.t("chat.cloudModelNotOnGooglePlanNotice", { model, used })
			: appI18n.t("chat.cloudModelUnavailableNotice", { model, agent: agentLabel(harness) }),
		detail: { event: "session.model_unavailable" },
		createdAt: event.createdAt,
	};
}

/** What the project chose for the session, or its reviewer, that the account cannot run: said once in the transcript. */
function settingUnavailableActivity(event: CloudCpClientEvent, sessionAgent: string): ConversationActivity | undefined {
	const payload = eventPayload(event);
	const model = typeof payload.model === "string" ? payload.model.trim() : "";
	const effort = typeof payload.effort === "string" ? payload.effort.trim() : "";
	const agent = agentLabel(typeof payload.harness === "string" && payload.harness ? payload.harness : sessionAgent);
	const isEffort = event.type === "session.effort_unavailable";
	if (isEffort ? !effort : !model) return undefined;
	return {
		kind: "activity", id: `cloud-setting-unavailable-${event.sequence}`, sequence: event.sequence, revision: 1,
		activityKind: "system", status: "completed",
		summary: isEffort
			? appI18n.t(payload.role === "reviewer" ? "chat.cloudReviewerEffortUnavailableNotice" : "chat.cloudEffortUnavailableNotice", { effort: formatEffortLabel(effort, appI18n.t), agent })
			: appI18n.t("chat.cloudReviewerModelUnavailableNotice", { model, agent }),
		detail: { event: "session.model_unavailable" },
		createdAt: event.createdAt,
	};
}

function withRunningAgentSwitch(
	items: ConversationItem[], running: (AgentSwitchTransition & { id: string; createdAt: string }) | undefined,
	sends: readonly CloudSentMessage[],
): ConversationItem[] {
	const sent = sends.findLast((entry) => entry.agentSwitch && !entry.unanswered &&
		(!running || !entry.agentSwitch.confirmed || entry.agentSwitch.transitionId === running.id));
	const local = sent?.agentSwitch;
	const pick = local?.pick;
	const targetHarness = pick?.harness ?? running?.targetHarness;
	if (!targetHarness) return items;
	const message = sent && items.find((item) => item.kind === "message" && item.clientMessageId === sent.clientMessageId);
	const id = local?.transitionId ?? (running?.targetHarness === targetHarness ? running.id : undefined);
	const arrived = items.find((item) => item.kind === "activity" && item.detail?.event === "provider_switch" &&
		item.detail.targetHarness === targetHarness && (id ? item.id === `cloud-agent-switched-${id}`
			: sent?.after !== undefined ? item.sequence > sent.after : sent && Date.parse(item.createdAt) >= Date.parse(sent.createdAt)));
	if (arrived && (!local || local.confirmed)) return items;
	if (local && !message) return items;
	const confirmed = local?.confirmed;
	const sourceHarness = local?.sourceHarness ?? running?.sourceHarness;
	const before = message ?? items.find((item) => item.kind === "message" && item.role === "user" &&
		running && Date.parse(item.createdAt) >= Date.parse(running.createdAt));
	const marker: ConversationActivity = {
		kind: "activity", id: sent ? `local-switch:${sent.clientMessageId}` : `cloud-agent-switched-${id}`,
		sequence: before ? before.sequence - 0.0005 : (items.at(-1)?.sequence ?? 0) + 0.5, revision: confirmed ? 1 : 0,
		activityKind: "system", status: confirmed ? "completed" : "running",
		summary: confirmed ? appI18n.t("agentSwitch.switchedFromTo", { from: agentLabel(sourceHarness ?? ""), to: agentLabel(targetHarness) })
			: appI18n.t("agentSwitch.switching"),
		detail: {
			event: "provider_switch", switching: !confirmed,
			sourceHarness, targetHarness, sourceModel: local?.sourceModel ?? running?.sourceModel,
			targetModel: pick?.model ?? running?.targetModel, targetEffort: pick ? switchEffort(pick) : running?.targetReasoningEffort,
		},
		createdAt: sent?.createdAt ?? running!.createdAt,
	};
	if (!before) return [...items, marker];
	const result = items.slice();
	result.splice(items.indexOf(before), 0, marker);
	return arrived ? result.filter((item) => item !== arrived) : result;
}

/** Where the session's agent changed: the "Switched" line a local provider switch draws. */
function agentSwitchedActivity(event: CloudCpClientEvent): ConversationActivity | undefined {
	const payload = eventPayload(event) as Record<string, unknown>;
	const text = (key: string) => {
		const value = payload[key];
		return typeof value === "string" && value ? value : undefined;
	};
	const sourceHarness = text("sourceHarness");
	const targetHarness = text("targetHarness");
	if (!sourceHarness || !targetHarness) return undefined;
	return {
		kind: "activity", id: `cloud-agent-switched-${text("transitionId") ?? event.sequence}`, sequence: event.sequence, revision: 1,
		activityKind: "system", status: "completed",
		summary: appI18n.t("agentSwitch.switchedFromTo", { from: agentLabel(sourceHarness), to: agentLabel(targetHarness) }),
		detail: {
			event: "provider_switch", sourceHarness, targetHarness,
			sourceModel: text("sourceModel"), targetModel: text("targetModel"), targetEffort: text("targetReasoningEffort"),
		},
		createdAt: event.createdAt,
	};
}

/**
 * One Setup or Cleanup run as a system row, placed where its first step event
 * arrived. Its revision is the run's newest event, so the row redraws live
 * even where only the newest event per step is kept.
 */
function scriptRunActivity(run: ScriptRun, createdAt: string): ConversationActivity {
	return {
		kind: "activity", id: `cloud-script-run-${run.runId}`, sequence: run.firstSequence, revision: run.lastSequence,
		activityKind: "system", status: run.status === "running" ? "running" : run.status === "failed" ? "failed" : "completed",
		summary: appI18n.t("scriptRun.activitySummary", { phase: scriptRunTitle(run, appI18n.t), status: scriptRunStatusText(run, appI18n.t) }),
		detail: { event: "workspace.script.run", scriptRun: run },
		createdAt,
	};
}

/** The session's newest Setup run with step events, if any. */
function latestSetupRun(session: WorkspaceSession, events: readonly CloudCpClientEvent[]): ScriptRun | undefined {
	return groupScriptRuns(events, { sessionEnded: cloudSessionScriptsEnded(session.cloud) })
		.filter((run) => run.phase === "setup").at(-1);
}

/**
 * The startup checklist a Cloud Chat session shows while its project's Setup
 * runs: the worker takes no turn until Setup finishes, so the session's first
 * prompt is waiting on Setup, not being worked on. Undefined once no Setup is
 * running (a worker that sends no step events never shows it). It is the
 * checklist a failed start shows (cloudStartupChecklist), with Setup running.
 */
export function cloudSetupStartupSteps(session: WorkspaceSession, events: readonly CloudCpClientEvent[]): SessionProvisionStep[] | undefined {
	if (events.some((event) => event.type === "chat.turn_started")) return undefined;
	const setup = latestSetupRun(session, events);
	if (setup?.status !== "running") return undefined;
	return [
		{ id: "worktree", status: "done" },
		{ id: "setup", status: "running", startedAt: setup.startedAt },
		{ id: "agent", status: "pending" },
	];
}

/** The workspace startup failure a Cloud Chat session shows as a failed local start: a failed checkout, Setup or agent start. */
function workspaceStartupFailure(session: WorkspaceSession): Extract<CloudStartupProblem, { phase: "failed" }> | undefined {
	const problem = cloudStartupProblem(session);
	return isWorkspaceFailure(problem) ? problem : undefined;
}

/**
 * The startup checklist of a Cloud Chat session, the one a local Chat start
 * shows: "Setting up" while the project's Setup runs, and the failed start
 * (the step that failed, the error, Retry) once the checkout, Setup or the
 * agent's start failed. While a retry runs it reads as setting up again, with
 * the failed step running, until the worker reports. Undefined when neither.
 */
export function cloudStartupChecklist(
	session: WorkspaceSession,
	events: readonly CloudCpClientEvent[],
	failure: Extract<CloudStartupProblem, { phase: "failed" }> | undefined,
	retrying: boolean,
): Pick<WorkspaceSession, "provisionState" | "provisionSteps" | "provisionError" | "provisionErrorDetail"> | undefined {
	if (!failure) {
		const steps = cloudSetupStartupSteps(session, events);
		return steps ? { provisionState: "provisioning", provisionSteps: steps } : undefined;
	}
	const failedStep = cloudFailedStartupStep(failure.code ?? "");
	const failedIndex = CLOUD_STARTUP_STEPS.indexOf(failedStep);
	const setup = latestSetupRun(session, events);
	const setupStartedAt = retrying && failedStep === "setup" && setup?.status === "running" ? setup.startedAt : undefined;
	return {
		provisionState: retrying ? "provisioning" : "failed",
		provisionSteps: CLOUD_STARTUP_STEPS.map((id, index): SessionProvisionStep => ({
			id,
			status: index < failedIndex ? "done" : index === failedIndex ? "running" : "pending",
			...(id === "setup" && setupStartedAt ? { startedAt: setupStartedAt } : {}),
		})),
		provisionError: failure.message,
		// Git's output and the repositories' state for a failed checkout, or a
		// step's output: shown as printed, under the message that names it.
		...(failure.detail ? { provisionErrorDetail: failure.detail } : {}),
	};
}

/** A Setup row's outcome and where its run started, for the Setup history rule. */
function setupAttempt(item: ConversationItem): { passed: boolean; failed: boolean; order: number } | undefined {
	if (item.kind !== "activity") return undefined;
	if (item.detail?.event === "workspace.setup") {
		const status = item.detail.setupStatus;
		return { passed: status === "succeeded", failed: status !== "succeeded", order: item.sequence };
	}
	const run = item.detail?.event === "workspace.script.run" ? item.detail.scriptRun : undefined;
	if (run?.phase !== "setup") return undefined;
	return { passed: run.status === "succeeded", failed: run.status === "failed" || run.status === "interrupted", order: run.firstSequence };
}

/**
 * The conversation without the Setup attempts that did not pass, as a local
 * start keeps none: while the start is failed the checklist reports the
 * failure, and once a retry passes only the Setup that passed stays. A failed
 * Setup with no startup failure reporting it, and no later pass, still shows.
 */
export function withoutFailedSetupAttempts(items: ConversationItem[], startFailed: boolean): ConversationItem[] {
	const lastPassed = Math.max(-1, ...items.map(setupAttempt).filter((attempt) => attempt?.passed).map((attempt) => attempt!.order));
	return items.filter((item) => {
		const attempt = setupAttempt(item);
		return !attempt?.failed || (!startFailed && attempt.order > lastPassed);
	});
}

/**
 * Who ended the session, from a chat.turn_interrupted's endedBy: the orchestrator,
 * the viewer, another person, or nobody known (absent, or a kind this desktop does
 * not know).
 */
export function sessionEndedBy(endedBy: unknown, viewerUserId: string | undefined): SessionEndedBy {
	if (!endedBy || typeof endedBy !== "object") return { kind: "unknown" };
	const { kind, userId, name } = endedBy as { kind?: unknown; userId?: unknown; name?: unknown };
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
	const { kind, userId, name } = stoppedBy as { kind?: unknown; userId?: unknown; name?: unknown };
	if (kind !== "user" || typeof userId !== "string" || userId === "") return undefined;
	return personActor(userId, name, viewerUserId);
}

/** A person an event names: the viewer, or someone else with their trimmed name when given. */
function personActor(userId: unknown, name: unknown, viewerUserId: string | undefined): { kind: "you" } | { kind: "user"; name?: string } {
	if (viewerUserId && userId === viewerUserId) return { kind: "you" };
	const trimmed = typeof name === "string" ? name.trim() : "";
	return trimmed ? { kind: "user", name: trimmed } : { kind: "user" };
}

/**
 * The name to show on a prompt in a shared session: another participant's,
 * never the viewer's own, and nothing for a message no person sent.
 */
/**
 * The people and teams a message or steer named, as its event recorded them,
 * for drawing chips, and the aside it started (a dashed box with the aside icon).
 */
/** A message "Also send to agent" sent carries its thread: drawn as a card, not its text. */
function fromAsideItem(payload: EventPayload): Pick<ConversationMessage, "fromAside"> {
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

function mentionsOf(payload: EventPayload): { mentions?: ReturnType<typeof parseEventMentions>; asideId?: string } {
	const mentions = parseEventMentions(payload.mentions);
	const asideId = typeof payload.asideId === "string" && payload.asideId !== "" ? payload.asideId : undefined;
	return { ...(mentions.length > 0 ? { mentions } : {}), ...(asideId ? { asideId } : {}) };
}

/**
 * A send the control plane refused for a mention, or paused because it carried
 * mentions (429 rate_limited), said in the reader's words. Nothing was stored:
 * it takes the validation code, so the composer hands the draft back unsent.
 */
function mentionRefusedError(error: unknown, withMentions: boolean): unknown {
	const seconds = withMentions ? mentionRateLimit(error) : undefined;
	if (seconds !== undefined) {
		return Object.assign(new AoError("validation_error", appI18n.t("mention.refused.rateLimited", { seconds }), { cause: error }), { status: 429 });
	}
	const reason = mentionRefusal(error);
	if (!reason) return error;
	return Object.assign(new AoError("validation_error", appI18n.t(mentionRefusalKey(reason)), { cause: error }), { status: 422 });
}

/** Why a send or steer (its error from mentionRefusedError) sent nothing; undefined when it may have. */
function refusedSendReason(error: unknown): string | undefined {
	if (error instanceof AoError && error.code === "validation_error") return error.message;
	return error instanceof CloudCpError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429 ? error.message : undefined;
}

function promptAuthorName(payload: EventPayload, viewerUserId: string | undefined): string | undefined {
	if (!viewerUserId || typeof payload.authorUserId !== "string" || payload.authorUserId === viewerUserId) return undefined;
	return typeof payload.authorName === "string" && payload.authorName.trim() !== "" ? payload.authorName.trim() : undefined;
}

/** A shared session's owner-set settings, as the composer's turn settings. */
export function fromSessionChatSettings(shared: CloudCpSessionChatSettings | undefined): CloudTurnSettings {
	return {
		...(shared?.model ? { model: shared.model } : {}),
		...(shared?.reasoningEffort ? { reasoningEffort: shared.reasoningEffort } : {}),
		...(shared?.fastMode ? { fastMode: true } : {}),
		...(shared?.approvalMode ? { approvalMode: shared.approvalMode } : {}),
		...(shared?.mode === "read-only" ? { executionMode: "plan" as const } : {}),
	};
}

/** The composer's turn settings, as the session's owner-set settings. */
export function toSessionChatSettings(settings: CloudTurnSettings): CloudCpSessionChatSettings {
	return {
		...(settings.model ? { model: settings.model } : {}),
		...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
		...(settings.fastMode ? { fastMode: true } : {}),
		...(settings.approvalMode ? { approvalMode: settings.approvalMode } : {}),
		...(settings.executionMode === "plan" ? { mode: "read-only" as const } : {}),
	};
}

// Preserve the legacy paired-context format for already-prepared deliveries.
const EXCERPT_PAIRED_TEXT_MAX = 16 * 1024;

function excerptContext(text: string): string {
	return text.length <= EXCERPT_PAIRED_TEXT_MAX ? text : `${text.slice(0, EXCERPT_PAIRED_TEXT_MAX)}\n[truncated]`;
}

/**
 * The quoted messages a Cloud message attaches, inlined for its agent as a
 * local Chat delivers them: the selection, then the turn it came from.
 */
export function cloudExcerptText(excerpts: readonly ChatDraftExcerptReference[], snapshot: Pick<ConversationSnapshot, "items">): string {
	const seenTurns = new Set<string>();
	return [...excerpts].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((excerpt) => {
		if (excerpt.snapshot) return formatSnapshotExcerpt(excerpt, seenTurns);
		const source = snapshot.items.find((item) => item.kind === "message" && item.id === excerpt.messageId);
		const turnId = source?.kind === "message" ? source.turnId : undefined;
		const turnMessages = turnId ? snapshot.items.filter((item): item is ConversationMessage => item.kind === "message" && item.turnId === turnId) : [];
		const user = turnMessages.filter((item) => item.role === "user").map((item) => item.text).join("\n\n");
		const assistant = turnMessages.filter((item) => item.role === "assistant").map((item) => item.text).join("\n\n");
		const paired = user || assistant ? `\n---\nFull paired turn:\nUser:\n${excerptContext(user)}\nAssistant:\n${excerptContext(assistant)}` : "";
		return `\n\n${EXCERPT_PREAMBLE}\n\nSelected text:\n---\n${excerpt.text.trim()}${paired}\n---`;
	}).join("");
}

/**
 * A Cloud message's text for the agent, with, when it attaches quotes or
 * captures, how the transcript shows it: the message as typed beside its
 * quotes and captures. `text` is the typed message with the quotes and
 * captures inlined, so it contains the typed message; the control plane
 * refuses a display text that `text` does not contain (400), so a message
 * whose display text is not in its text goes as text alone.
 */
export function cloudMessageBody(text: string, display?: { text: string; content: ConversationContentSummary[] }): { text: string; displayText?: string; content?: ConversationContentSummary[] } {
	if (!display?.content.length || (display.text !== "" && !text.includes(display.text))) return { text };
	return { text, ...(display.text ? { displayText: display.text } : {}), content: display.content };
}

/** The quoted messages and file captures a Cloud message attaches, as the content blocks a local message keeps for them. */
export function cloudAnnotationContent(excerpts: readonly ChatDraftExcerptReference[] = [], fileReferences: readonly ChatFileReference[] = []): ConversationContentSummary[] {
	return [
		...excerpts.map((excerpt) => {
			// Only the display copy drops background context; agent text and retries
			// still use the complete frozen snapshot.
			let snapshot = excerpt.snapshot;
			if (snapshot) {
				const { turn: _turn, ...displaySnapshot } = snapshot;
				snapshot = displaySnapshot;
			}
			return {
				type: "excerpt", text: excerpt.text, comment: excerpt.comment, snapshot, annotationId: excerpt.id, annotationOrder: excerpt.order,
				sourceConversationId: excerpt.conversationId, sourceMessageId: excerpt.messageId, sourceRevision: excerpt.revision,
			};
		}),
		...fileReferences.map((reference) => ({ type: "file_reference", fileReference: reference, annotationId: reference.id, annotationOrder: reference.order })),
	].sort((a, b) => (a.annotationOrder ?? 0) - (b.annotationOrder ?? 0));
}

/** A message event's recorded content blocks: the quotes and captures its transcript shows. */
function eventContent(payload: EventPayload): ConversationContentSummary[] | undefined {
	if (!Array.isArray(payload.content)) return undefined;
	const content = payload.content.flatMap((value): ConversationContentSummary[] => {
		if (!value || typeof value !== "object") return [];
		const block = value as Record<string, unknown>;
		const number = (field: unknown) => (typeof field === "number" ? field : undefined);
		const text = (field: unknown) => (typeof field === "string" ? field : undefined);
		const snapshot = isExcerptSnapshot(block.snapshot) ? block.snapshot : undefined;
		if (block.type === "excerpt" && (typeof block.text === "string" || snapshot?.badgeOnly === true)) {
			return [{
				type: "excerpt", text: text(block.text) ?? "", comment: text(block.comment), annotationId: text(block.annotationId), annotationOrder: number(block.annotationOrder),
				sourceConversationId: text(block.sourceConversationId), sourceMessageId: text(block.sourceMessageId), sourceRevision: number(block.sourceRevision), snapshot,
			}];
		}
		const reference = block.fileReference;
		if (block.type === "file_reference" && reference && typeof reference === "object" && typeof (reference as ChatFileReference).path === "string") {
			return [{ type: "file_reference", fileReference: reference as ChatFileReference, annotationId: text(block.annotationId), annotationOrder: number(block.annotationOrder) }];
		}
		return [];
	});
	return content.length > 0 ? content : undefined;
}

/**
 * Whether the items show any of the conversation: a message, or a step of one
 * of its turns. Session and pull request updates, comments between people and
 * an edit whose message is not loaded show none of it.
 */
export function showsConversation(items: readonly ConversationItem[]): boolean {
	return items.some((item) => item.kind === "message" || item.turnId !== undefined);
}

/**
 * The chat of a Cloud session from its events. `partial`: the events are the
 * newest part of the history (older pages load on demand), so the first of
 * them is not the session's first.
 */
/**
 * Puts the control plane's hold of a turn at its agent's own usage limit on that
 * turn: its reset, whether it runs again on its own, and why it could not. Only a
 * held turn is offered Resume and auto-resume (the chat's limit strip); a usage
 * limit the control plane does not hold shows as a failure only. A reset that
 * belongs to an account the session left is not shown, so the strip offers Resume.
 */
function cloudHeldUsageLimit(
	session: WorkspaceSession,
	turns: ReadonlyMap<string, ConversationTurn>,
	humanMessages: ReadonlyMap<string, ConversationMessage>,
): ConversationTurn | undefined {
	const hold = session.cloud?.agentUsageLimit;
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

function latestLoginCandidate(snapshot: ConversationSnapshot) {
	const turn = snapshot.turns.findLast((turn) => !turn.rolledBack && turn.state !== "queued" && turn.state !== "cancelled");
	return turn?.state === "failed" && !turn.usageLimit ? turn : undefined;
}

/**
 * Marks the chat's latest turn refused for its login when it failed while the
 * agent has no working Cloud connection, so the chat offers the login once and
 * holds new messages until it takes, as a local chat does. The control plane
 * reports a refused login only as the agent's error text, and the connection
 * it invalidates on that refusal is what says the login is the cause.
 */
export function withCloudLoginRefusal(snapshot: ConversationSnapshot, agentSignedOut: boolean): ConversationSnapshot {
	if (!agentSignedOut) return snapshot;
	const latest = latestLoginCandidate(snapshot);
	if (!latest || latest.failureCode) return snapshot;
	return { ...snapshot, turns: snapshot.turns.map((turn) => turn === latest ? { ...turn, failureCode: "auth_required" } : turn) };
}

/**
 * Records on a turn the artifacts its agent created or edited, from the
 * session's artifact.changed events the agent's own sync appended, as local
 * Chat's turn.artifacts: they become the turn's artifact cards.
 */
function addTurnArtifacts(turn: ConversationTurn, payload: unknown) {
	const change = payload as { agent?: unknown; changed?: unknown; added?: unknown };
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

/** A question the agent asked in its turn, as the user_input activity local Chat answers in its dock. */
export function cloudInputActivity(event: CloudCpClientEvent, turnID: string | undefined, orchestrator: boolean): ConversationActivity | undefined {
	const payload = eventPayload(event) as Record<string, unknown>;
	const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
	const mode = payload.mode === "url" ? "url" : payload.mode === "form" ? "form" : undefined;
	if (!requestId || !mode) return undefined;
	const message = typeof payload.message === "string" ? payload.message : undefined;
	const schema = mode === "form" && payload.schema && typeof payload.schema === "object" ? payload.schema as Record<string, unknown> : undefined;
	if (mode === "form" && !schema) return undefined;
	return {
		kind: "activity", id: `cloud-input-${requestId}`, turnId: payload.async === true && !orchestrator ? undefined : turnID, sequence: event.sequence, revision: 1,
		activityKind: "user_input", status: "pending", summary: message || "Agent question", requestId,
		detail: { inputMode: mode, ...(payload.async === true ? { inputAsync: true, askedInTurnId: turnID } : {}), message, ...(schema ? { schema } : {}), ...(mode === "url" && typeof payload.url === "string" ? { url: payload.url } : {}) },
		createdAt: event.createdAt,
	} as ConversationActivity;
}

function settledCloudActivityStatus(status: unknown): ConversationActivity["status"] {
	return status === "completed" || status === "failed" || status === "cancelled" ? status : "running";
}

const TURN_OUTCOME_EVENTS = new Set(["chat.turn_completed", "chat.turn_interrupted", "chat.turn_aborted"]);
const CHAT_BRANCH_ACTIVATED_EVENT = "chat.branch_activated";
const CHAT_COMPACTED_EVENT = "chat.compacted";

/** A Cloud chat's conversation branches (getChatBranches), and whether its answered messages can be edited and run again. */
export interface CloudChatBranchView {
	hiddenTurnIds: ReadonlySet<string>;
	branchPoints: ConversationBranchPoint[];
	activeBranchId: string;
}

export function toSnapshot(session: WorkspaceSession, events: CloudCpClientEvent[], viewerUserId?: string, { partial = false, branches, editable = false, sentIds, wakingTurnIds, now }: { partial?: boolean; branches?: CloudChatBranchView; editable?: boolean; sentIds?: ReadonlyMap<string, string>; wakingTurnIds?: ReadonlySet<string>; now?: number } = {}): ConversationSnapshot {
	const turns = new Map<string, ConversationTurn>();
	const turnEnds = new Map<string, number>();
	const assistant = new Map<string, ConversationMessage>();
	const earlierPlans = new Map<string, ConversationActivity>();
	// Replies that only restate the failure their attempt ended in, with that failure, by turn, oldest first.
	const restatedFailures = new Map<string, { message: ConversationMessage; failure: string }[]>();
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
	const turnPatches = new Map<string, (DiffFile & { patch: string })[]>();
	const steerableTurns = new Set<string>();
	const items: ConversationItem[] = [];
	const retryResumed = (retry: ConversationActivity, through: number) => items.some((item) => item.turnId === retry.turnId && (lastUpdated.get(item) ?? item.sequence) > through && item !== retry
		&& !(item.kind === "message" && item.role === "user")
		&& !(item.kind === "activity" && (item.activityKind === "error" || item.detail?.event === "provider.failure")));
	// A person's message by its turn, for an edit made while it was queued.
	const humanMessages = new Map<string, ConversationMessage>();
	const pendingSteers = new Map<string, CloudCpClientEvent>();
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
	const scriptRuns = new Map(groupScriptRuns(events, { sessionEnded: cloudSessionScriptsEnded(session.cloud) }).map((run) => [run.runId, run]));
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
		run.phase === "setup" && firstPrompt !== undefined && firstPrompt < run.firstSequence && run.firstSequence < firstTurnStart
			? firstPrompt - 0.5 : run.firstSequence;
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
		// Comments are between people: they show in the comment pane, never in the conversation.
		if (event.type === ASIDE_REPLY_EVENT || ASIDE_STATE_EVENTS.has(event.type)) continue;
		// A branch not shown leaves the conversation, as a local chat's does. A retry there still
		// used up its failed turn's one retry, which the control plane would answer with it again.
		if (branches?.hiddenTurnIds.size && branches.hiddenTurnIds.has(eventTurnID(event) ?? "")) {
			const retryOf = event.type === "chat.user_message" ? eventPayload(event).retryOfTurnId : undefined;
			if (typeof retryOf === "string") hiddenRetrySources.add(retryOf);
			continue;
		}
		if (event.type === CHAT_BRANCH_ACTIVATED_EVENT) continue;
		if (event.type === CHAT_COMPACTED_EVENT) {
			compactedAt = event.createdAt;
			items.push({
				kind: "activity", id: `cloud-compaction-${event.sequence}`, sequence: event.sequence, revision: 1,
				activityKind: "system", status: "completed", summary: "Compacted: the agent restarts from a summary",
				detail: { event: "compaction", restartsFromSummary: true }, createdAt: event.createdAt,
			});
			continue;
		}
		if (event.type === "chat.user_message_edited") {
			// The edit of a message still queued: it reads as edited, in place,
			// and starts nothing of its own. One whose message is not loaded has
			// it rewritten already when that page loads.
			const edited = humanMessages.get(eventTurnID(event) ?? "");
			const text = eventPayload(event).text;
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
		const turnID = eventTurnID(event);
		// A turn ends at its own outcome; a late event naming it (a steer that failed after it) does not move that.
		if (turnID && (TURN_OUTCOME_EVENTS.has(event.type) || !turnEnds.has(turnID))) turnEnds.set(turnID, event.sequence);
		if (turnID && !turns.has(turnID)) {
			// A turn starts with its prompt. One whose first event here is any
			// other began before the loaded events (a page starts inside the
			// turn a later prompt queued in, or inside a very long one): it had
			// started.
			const startedEarlier = partial && event.type !== "chat.user_message" && event.type !== "chat.turn_started";
			const promptAbove = partial && event.type !== "chat.user_message";
			turns.set(turnID, {
				// Keyed by the turn alone: as older pages load, a turn first seen
				// partway gains its prompt, and the reader's view stays on it.
				groupKey: `turn:${turnID}`,
				...(startedEarlier
					? { id: turnID, state: "running", requestedAt: event.createdAt, startedAt: event.createdAt }
					: { id: turnID, state: "queued", requestedAt: event.createdAt }),
				...(promptAbove ? { anchorSequence: windowStart - 1 + (event.sequence - windowStart + 1) / windowSpan } : {}),
			});
			// Its start is above the loaded events, and so is whatever its agent did.
			if (startedEarlier) agentTurns.add(turnID);
		}
		if (turnID && event.type === "chat.user_message") {
			promptedTurns.add(turnID);
			const retryOf = eventPayload(event).retryOfTurnId;
			if (typeof retryOf === "string") turns.get(turnID)!.retryOfTurnId = retryOf;
			if (eventPayload(event).origin !== "automation") turns.get(turnID)!.hasHumanPrompt = true;
			else if (!eventPayload(event).agentWake) turns.get(turnID)!.hasEventPrompt = true;
		}
		if (event.type === "worker.connected" || event.type === "worker.ready") {
			const epoch = eventPayload(event).epoch;
			if (typeof epoch === "number") currentEpoch = epoch;
		}
		if (event.type === CLOUD_ARTIFACT_CHANGED_EVENT) {
			const owner = liveTurn ?? lastOutputTurn;
			const turn = owner ? turns.get(owner) : undefined;
			if (turn && turn.state !== "queued") addTurnArtifacts(turn, eventPayload(event));
			continue;
		}
		if (turnID && (event.type === "chat.assistant_delta" || event.type === "chat.activity")) lastOutputTurn = turnID;
		if (turnID && event.type === "chat.turn_started") {
			liveTurn = turnID;
			const turn = turns.get(turnID)!;
			turn.state = "running";
			turn.startedAt = event.createdAt;
			turnStartSequences.set(turnID, event.sequence);
			delete turn.usageLimit;
			if (turn.plan?.steps.length && !turn.plan.earlier) {
				// The attempt that made the plan is over. Its plan stays where it ended, until this attempt sends one.
				const row: ConversationActivity = {
					kind: "activity", id: `cloud-earlier-plan-${turnID}`, turnId: turnID, sequence: event.sequence, revision: event.sequence,
					activityKind: "plan", status: "completed", summary: "Plan",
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
			const epoch = eventPayload(event).workerEpoch;
			if (typeof epoch === "number") {
				turnEpochs.set(turnID, epoch);
				// The worker that took a turn is connected, unless a newer one
				// connected since: a page that begins after the connection still
				// knows the current worker.
				if (currentEpoch === undefined || epoch > currentEpoch) currentEpoch = epoch;
			} else turnEpochs.delete(turnID);
		}
		if (turnID && event.type === "chat.turn_capabilities") {
			agentTurns.add(turnID);
			const epoch = turnEpochs.get(turnID);
			if (epoch !== undefined) agentEpochs.add(epoch);
			capabilityTurns.add(turnID);
			if (eventPayload(event).steering === true) steerableTurns.add(turnID);
		}
		if (turnID && (event.type === "chat.assistant_delta" || event.type === "chat.activity" || event.type === "chat.approval_requested")) {
			agentTurns.add(turnID);
			const epoch = turnEpochs.get(turnID);
			if (epoch !== undefined) agentEpochs.add(epoch);
		}
		if (turnID && (event.type === "chat.turn_completed" || event.type === "chat.turn_interrupted" || event.type === "chat.turn_aborted")) {
			const turn = turns.get(turnID)!;
			// Not running any more, but whether it completed, failed or was stopped is still to be read.
			if (eventPayload(event).synthetic === true) {
				if (turn.state === "running" || turn.state === "queued") turn.state = "recovered";
				continue;
			}
			turn.state = event.type === "chat.turn_completed" ? "completed" : event.type === "chat.turn_interrupted" ? "interrupted" : "failed";
			turn.completedAt = event.createdAt;
			// The session ended under the turn: nobody stopped it. A control plane
			// that predates reasons sends none, which keeps reading as a Stop.
			if (event.type === "chat.turn_interrupted" && eventPayload(event).reason === "session_ended") {
				turn.sessionEnded = sessionEndedBy(eventPayload(event).endedBy, viewerUserId);
			} else {
				delete turn.sessionEnded;
			}
			// A person's Stop carries no reason; the control plane names who stopped
			// it, so a teammate's Stop does not read as the viewer's own.
			const stoppedBy = event.type === "chat.turn_interrupted" && eventPayload(event).reason === undefined
				? turnStoppedBy(eventPayload(event).stoppedBy, viewerUserId) : undefined;
			if (stoppedBy) turn.stoppedBy = stoppedBy;
			else delete turn.stoppedBy;
			const error = eventPayload(event).error;
			turn.errorMessage = typeof error === "string" ? error : undefined;
			// The cloud sends a quota refusal as its raw failure and never marks it,
			// so the turn is marked here: it then reads as a usage limit, with the
			// provider's sentence instead of the transport dump.
			const limit = turn.state === "failed" && turn.errorMessage ? usageLimitSentence(turn.errorMessage) : undefined;
			// A control plane that holds the turn at its agent's limit marks it, with the reset it read.
			const markedLimit = event.type === "chat.turn_aborted" && eventPayload(event).reason === "usage_limit";
			const resetsAt = markedLimit ? eventPayload(event).resetsAt : undefined;
			if (limit || markedLimit) {
				if (limit) turn.errorMessage = limit;
				turn.usageLimit = { autoResume: false, ...(typeof resetsAt === "string" ? { resetsAt } : {}) };
			} else if (turn.state === "failed" && turn.errorMessage) {
				// Any other failed ACP prompt shows the agent's own words, never the
				// worker's JSON-RPC envelope or the adapter's stderr.
				turn.errorMessage = cloudTurnFailureMessage(turn.errorMessage) || undefined;
			}
			const restated = restatedFailures.get(turnID) ?? [];
			for (const message of assistant.values()) {
				if (message.turnId !== turnID) continue;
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
			const notRun = event.type === "chat.turn_aborted" && eventPayload(event).reason === "author_cannot_write";
			const neverStarted = notRun || (!startedTurns.has(turnID) && (promptedTurns.has(turnID) || eventPayload(event).attempt === 0));
			if (event.type === "chat.turn_interrupted" && (eventPayload(event).reason === "deleted" || eventPayload(event).reason === "steered")) {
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
		}
		if (event.type === "chat.approval_requested") {
			const payload = eventPayload(event);
			const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
			const summary = typeof payload.summary === "string" ? payload.summary : "Permission required";
			const decisions = Array.isArray(payload.decisions) ? payload.decisions.filter((value): value is { id: string; label: string; kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" } =>
				Boolean(value && typeof value === "object" && typeof value.id === "string" && typeof value.label === "string")) : [];
			if (requestId) {
				const activity: ConversationActivity = {
					kind: "activity", id: `cloud-approval-${requestId}`, turnId: turnID, sequence: event.sequence,
					revision: 1, activityKind: "approval", status: "pending", summary, requestId,
					decisions, detail: {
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
			const payload = eventPayload(event);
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
			const activity = cloudInputActivity(event, turnID, isOrchestratorSession(session));
			if (activity && !inputs.has(activity.requestId!)) {
				inputs.set(activity.requestId!, activity);
				items.push(activity);
			}
			continue;
		}
		if (event.type === "chat.input_resolved") {
			const payload = eventPayload(event);
			const activity = inputs.get(typeof payload.requestId === "string" ? payload.requestId : "");
			const answered = (payload as { action?: unknown }).action;
			const action = answered === "accept" || answered === "decline" || answered === "cancel" ? answered : undefined;
			if (activity && action) {
				const content = (payload as { content?: unknown }).content;
				activity.status = "resolved";
				activity.inputResponse = action === "accept" && content && typeof content === "object" && !Array.isArray(content)
					? { action, content: content as Record<string, unknown> }
					: { action };
				activity.revision += 1;
			}
			continue;
		}
		if (event.type === "chat.activity") {
			// What a V2 orchestrator told the user, where the chat changed between V1 and V2, and a subagent's start: none needs a turn.
			const value = (eventPayload(event).activity ?? {}) as { id?: unknown; kind?: unknown; summary?: unknown; detail?: { event?: unknown; orchestratorMessage?: unknown; action?: unknown; subagent?: unknown } };
			const started = value.kind === "ao_action" && value.detail?.action === "session.spawned" && value.detail.subagent === true;
			const told = value.kind === "system" && value.detail?.event === "orchestrator_message" ? cloudOrchestratorMessage(value.detail.orchestratorMessage) : undefined;
			const switched = value.kind === "system" && (value.detail?.event === "orchestrator.v1" || value.detail?.event === "orchestrator.v2") ? value.detail.event : undefined;
			if ((told || switched || started) && typeof value.id === "string") {
				const key = `${turnID ?? "session"}:${value.id}`;
				if (activities.has(key)) continue;
				const activity: ConversationActivity = {
					kind: "activity", id: `cloud-activity-${key}`, ...(turnID ? { turnId: turnID } : {}), sequence: event.sequence, revision: 1,
					activityKind: started ? "ao_action" : "system", status: "completed", summary: told?.text ?? (typeof value.summary === "string" ? value.summary : ""),
					detail: told ? { event: "orchestrator_message", orchestratorMessage: told } : started ? value.detail as ConversationActivity["detail"] : { event: switched }, createdAt: event.createdAt,
				};
				activities.set(key, activity);
				items.push(activity);
				continue;
			}
		}
		if (turnID && event.type === "chat.activity") {
			const raw = eventPayload(event).activity;
			if (!raw || typeof raw !== "object") continue;
			const value = raw as Record<string, unknown>;
			if (typeof value.id !== "string" || typeof value.kind !== "string") continue;
			const detail = value.detail && typeof value.detail === "object" ? value.detail as Record<string, unknown> : {};
			// The worker re-sends the whole plan as it changes; the turn keeps the newest.
			if (value.kind === "turn_plan") {
				const plan = cloudPlan(detail);
				if (plan) {
					turns.get(turnID)!.plan = plan;
					const left = earlierPlans.get(turnID);
					if (left) items.splice(items.indexOf(left), 1);
					earlierPlans.delete(turnID);
				}
				continue;
			}
			if (value.kind === "usage") {
				usage = cloudUsage(detail) ?? usage;
				continue;
			}
			if (value.kind === "turn_diff") {
				if (typeof detail.diff === "string") {
					const files = cloudTurnDiff(detail.diff);
					turns.get(turnID)!.diff = { files, truncated: detail.truncated === true };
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
					kind: "activity", id: `cloud-activity-${key}`, turnId: turnID, sequence: event.sequence, revision: 1,
					activityKind: "system", status: value.status === "completed" ? "completed" : "running", summary: value.summary,
					detail: { event: "provider.failure", text: typeof detail.text === "string" ? detail.text : undefined }, createdAt: event.createdAt,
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
				const render = session.cloud?.orgId ? readCloudRenderRef(detail as ConversationActivity["detail"], session.cloud.orgId, session.id) : undefined;
				if (render) {
					const activity: ConversationActivity = {
						kind: "activity", id: `cloud-activity-${key}`, turnId: turnID, sequence: event.sequence, revision: 1,
						activityKind: "system", status: "completed", summary: render.title,
						detail: { event: "render", render }, createdAt: event.createdAt,
					};
					activities.set(key, activity);
					items.push(activity);
					continue;
				}
				if (detail.event !== "approval_mode.substituted" || typeof value.summary !== "string") continue;
				const activity: ConversationActivity = {
					kind: "activity", id: `cloud-activity-${key}`, turnId: turnID, sequence: event.sequence, revision: 1,
					activityKind: "system", status: "completed", summary: value.summary,
					detail: { event: "approval_mode.substituted" }, createdAt: event.createdAt,
				};
				activities.set(key, activity);
				items.push(activity);
				continue;
			}
			if (!["command", "file_change", "reasoning", "plan", "mcp_tool", "error"].includes(value.kind)) continue;
			const key = `${turnID}:${value.id}`;
			const previous = activities.get(key);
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
				lastUpdated.set(previous, event.sequence);
			} else {
				const activity: ConversationActivity = {
					kind: "activity", id: `cloud-activity-${key}`, turnId: turnID, sequence: event.sequence,
					// The provider's own item id, which a subagent's steps name as their parent.
					providerItemId: value.id,
					revision: 1, activityKind: value.kind as ConversationActivity["activityKind"],
					status: settledCloudActivityStatus(value.status),
					summary: typeof value.summary === "string" ? value.summary : value.kind,
					detail: { ...detail, text: typeof detail.textDelta === "string" ? detail.textDelta : undefined,
						output: typeof detail.outputDelta === "string" ? detail.outputDelta : typeof detail.output === "string" ? detail.output : undefined },
					createdAt: event.createdAt,
				};
				activities.set(key, activity);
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
			const activity = modelUnavailableActivity(event, session.provider);
			if (activity) items.push(activity);
			continue;
		}
		if (event.type === "session.effort_unavailable" || event.type === "session.reviewer_model_unavailable") {
			const activity = settingUnavailableActivity(event, session.provider);
			if (activity) items.push(activity);
			continue;
		}
		if (event.type === "chat.agent_switched") {
			const activity = agentSwitchedActivity(event);
			if (!activity) continue;
			const reverted = items.findIndex((item) => item.id === activity.id && item.kind === "activity" &&
				item.detail?.sourceHarness === activity.detail?.targetHarness && item.detail?.targetHarness === activity.detail?.sourceHarness);
			if (reverted >= 0) {
				items.splice(reverted, 1);
				continue;
			}
			// A message sent while the switch ran was held for the new agent, which
			// answers it: the line goes above it, where a local switch (done before
			// the message is sent) draws it.
			const held = items.findIndex((item) => item.kind === "message" && item.role === "user" &&
				item.turnId !== undefined && turns.get(item.turnId)?.state === "queued");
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
			const payload = eventPayload(event);
			const automation = payload.origin === "automation";
			const sentId = turnID ? sentIds?.get(turnID) : undefined;
			const unsent = turnID?.startsWith(LOCAL_TURN_PREFIX) === true;
			// A person's message with quotes or file captures reads as they typed it,
			// with the captures beside it; the agent got them inlined.
			const content = automation ? undefined : eventContent(payload);
			const senderSessionId = typeof payload.senderSessionId === "string" && payload.senderSessionId ? payload.senderSessionId : undefined;
			const senderProjectId = senderSessionId && typeof payload.senderProjectId === "string" ? payload.senderProjectId : undefined;
			const senderDisplayName = (automation || senderSessionId) && typeof payload.senderDisplayName === "string" ? payload.senderDisplayName : undefined;
			// A pull request event (failing CI, a review, merge conflicts) draws as that event.
			const pullRequestEvent = automation ? cloudPullRequestAutomation(payload.automation) : undefined;
			const message: ConversationMessage = {
				kind: "message", id: unsent ? turnID! : `cloud-event-${event.sequence}`, sequence: event.sequence, revision: 1,
				turnId: turnID, role: "user", origin: automation ? "automation" : "human",
				authorName: automation ? undefined : promptAuthorName(payload, viewerUserId),
				// An empty typed text is not recorded, so a message with captures and
				// no display text was only the captures, and one with neither only its files.
				text: automation && typeof payload.displayText === "string" ? payload.displayText
					: content ? (typeof payload.displayText === "string" ? payload.displayText : "") : text ?? "",
				...(content ? { content } : {}),
				senderLabel: automation && typeof payload.senderLabel === "string" ? payload.senderLabel : undefined,
				senderSessionId, senderProjectId, senderDisplayName,
				// The note that asks a new orchestrator to open its chat is known by this.
				...(automation && typeof payload.clientMessageId === "string" ? { clientMessageId: payload.clientMessageId } : {}),
				...(!automation && sentId ? { clientMessageId: sentId } : {}),
				...(automation ? {} : mentionsOf(payload)),
				...(automation ? {} : fromAsideItem(payload)),
				...(pullRequestEvent ? { pullRequestEvent } : {}),
				...(attachments.length > 0 ? { cloudAttachments: attachments } : {}),
				...(payload.continuation === true ? { continuation: true } : {}),
				// The control plane edits and runs again a person's own typed text.
				...(editable && !automation && !senderSessionId && !content && fromAsideItem(payload).fromAside === undefined && payload.authorUserId === viewerUserId ? { editAvailable: true } : {}),
				streaming: false, delivery: unsent ? "sending" : "accepted", createdAt: event.createdAt,
			};
			items.push(message);
			if (!automation && turnID) humanMessages.set(turnID, message);
			continue;
		}
		if (!text && attachments.length === 0) continue;
		if (event.type === "chat.turn_steer_requested" || event.type === "chat.turn_steer_failed") continue;
		if (event.type === "chat.turn_steered") {
			const payload = eventPayload(event);
			const clientMessageID = payload.clientMessageId;
			const steerMentions = mentionsOf(payload);
			// A steer of only files names them in its text, for a client that shows text alone.
			const steerText = attachments.length > 0 && payload.displayText === "" ? "" : text ?? "";
			const queuedTurnID = queuedSteerTurnID(event);
			const sentId = queuedTurnID ? sentIds?.get(queuedTurnID) : undefined;
			const steerAside = steerMentions.asideId ?? (typeof clientMessageID === "string" ? steerAsides.get(clientMessageID) : undefined);
			items.push({
				kind: "activity", id: `cloud-steer-${sentId ?? steer ?? event.sequence}`, turnId: turnID, sequence: event.sequence,
				revision: 1, activityKind: "system", status: "completed", summary: `Steered: ${text ?? ""}`,
				detail: {
					event: "steer", text: steerText, ...(attachments.length > 0 ? { cloudAttachments: attachments } : {}), ...steerOrigin(payload), authorName: promptAuthorName(payload, viewerUserId), clientMessageId: sentId ?? (typeof clientMessageID === "string" ? clientMessageID : undefined),
					// Deleted while the agent was taking it: it got the message anyway.
					...(payload.deleteRequested === true ? { deliveredBeforeDelete: true } : {}),
					...steerMentions, ...(steerAside ? { asideId: steerAside } : {}),
				},
				createdAt: event.createdAt,
			});
			continue;
		}
		if (!text || event.type !== "chat.assistant_delta") continue;
		// Older Cloud workers persisted this Codex CLI status as assistant text.
		if (session.provider === "codex" && text.trim() === "Reading additional input from stdin...") continue;
		const { itemId: itemID, attempt } = eventPayload(event);
		// A worker may name its reply items the same on every attempt of a turn, and each attempt's reply is its own.
		// Ahead of the turn, which never starts with it, so no item id can make two attempts' keys the same.
		const laterAttempt = typeof attempt === "number" && attempt > 1 ? `attempt-${attempt}-` : "";
		const assistantKey = `${laterAttempt}${turnID ?? `event-${event.sequence}`}:${typeof itemID === "string" ? itemID : "reply"}`;
		const previous = assistant.get(assistantKey);
		if (previous) {
			previous.text += text;
			previous.streaming = true;
			previous.revision += 1;
			lastUpdated.set(previous, event.sequence);
			continue;
		}
		const message: ConversationMessage = {
			kind: "message", id: `cloud-assistant-${assistantKey}`, turnId: turnID, sequence: event.sequence,
			revision: 1, role: "assistant", origin: "provider", text, streaming: true, createdAt: event.createdAt,
		};
		assistant.set(assistantKey, message);
		items.push(message);
	}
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
			// A step the user stopped reads as stopped, as it does locally; one whose
			// turn ended any other way has no known outcome.
			activity.status = turnState === "interrupted" ? "cancelled" : "recovered";
			activity.revision++;
		}
	}
	for (const message of assistant.values()) {
		if (!message.turnId || turns.get(message.turnId)?.state !== "running") message.streaming = false;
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
	// A turn the usage enforcer cut off when it paused the session for the
	// plan's limit no longer runs: the sandbox is frozen. A newer control plane
	// ends it (chat.turn_interrupted of reason plan_limit); an older one leaves
	// only its plan_limit_paused notice, read here, so the chat stops saying
	// Thinking. When the session resumes, the same turn starts again (a new
	// chat.turn_started after the notice) and reads as running.
	const planNotice = latestPlanPauseNotice(events);
	if (session.cloud?.desiredState === "paused" && (planNotice || isPlanPausedReason(session.cloud.pausedReason))) {
		for (const turn of turns.values()) {
			if (turn.state !== "running" || !startedTurns.has(turn.id)) continue;
			if (planNotice && (turnStartSequences.get(turn.id) ?? 0) > planNotice.sequence) continue;
			turn.state = "interrupted";
			turn.completedAt = planNotice?.createdAt ?? turn.completedAt;
			delete turn.stoppedBy;
		}
	}
	const steeringMessages = new Set<ConversationItem>();
	const steering: ConversationActivity[] = [];
	const lastSequence = Math.floor(events.at(-1)?.sequence ?? 0);
	for (const [key, event] of pendingSteers) {
		const payload = eventPayload(event);
		const turnID = eventTurnID(event);
		const queuedTurnID = queuedSteerTurnID(event);
		const message = queuedTurnID ? humanMessages.get(queuedTurnID) : undefined;
		if (!turnID || turns.get(turnID)?.state !== "running" || queuedSteerStale(event, now)) continue;
		if (queuedTurnID ? !message || turns.get(queuedTurnID)?.state !== "queued" : payload.origin === "automation") continue;
		if (message) steeringMessages.add(message);
		const steerText = message ? message.text : eventText(event) ?? "";
		steering.push({
			kind: "activity", id: `cloud-steer-${message?.clientMessageId ?? key}`, turnId: turnID, sequence: lastSequence + 0.5 + steering.length / 1000,
			revision: 0, activityKind: "system", status: "completed", summary: steerText,
			detail: {
				event: "steer", pending: true, text: steerText, origin: "human", clientMessageId: message?.clientMessageId ?? key,
				...(message
					? { queuedTurnId: queuedTurnID, authorName: message.authorName, cloudAttachments: message.cloudAttachments, mentions: message.mentions, asideId: message.asideId, content: message.content }
					: mentionsOf(payload)),
			},
			createdAt: event.createdAt,
		});
	}
	// A withdrawn message shows nowhere: not its bubble, its files or its edits.
	const shownItems = [
		...items.filter((item) => !(item.turnId && withdrawnTurns.has(item.turnId)) && !steeringMessages.has(item)),
		...steering,
	];
	for (const source of hiddenRetrySources) {
		const turn = turns.get(source);
		if (turn) turn.hasRetryAttempt = true;
	}
	const orderedTurns = [...turns.values()];
	// The first durable send may wait briefly for the worker to claim it. It is
	// the active request; only later messages should appear in the queue. While
	// the project's Setup runs, or after the checkout, Setup or the agent's start
	// failed, it is not: nothing works on it until the workspace is ready, and
	// the startup checklist (cloudStartupChecklist) shows that instead.
	// Only while a worker is coming for it: a session whose start failed, that
	// is paused, or whose state is unknown has none, so its messages stay
	// queued (the shared model's delivery), but for one just sent here to wake it. The promoted message is not the
	// worker's until chat.turn_started: it cannot be stopped or steered.
	const facts = cloudSessionFacts(session);
	const workerComing = facts ? cloudWorkerComingForMessages(cloudDelivery(facts)) : true;
	// The turn its agent's usage limit holds keeps the queue behind it: nothing in it is the worker's yet.
	const heldLimit = cloudHeldUsageLimit(session, turns, humanMessages);
	if (!heldLimit && !orderedTurns.some((turn) => turn.state === "running") && !cloudSetupStartupSteps(session, events) && !workspaceStartupFailure(session)) {
		const next = orderedTurns.find((turn) => turn.state === "queued");
		if (next && (workerComing || wakingTurnIds?.has(next.id))) {
			next.state = "running";
			next.unclaimed = true;
			// Its working time starts once a Setup it waited on ended, not when
			// it was sent: Setup time is not agent time.
			const setupEnd = [...scriptRuns.values()].filter((run) => run.phase === "setup" && run.status !== "running").at(-1)?.lastEventAt;
			if (setupEnd && Date.parse(setupEnd) > Date.parse(next.requestedAt)) next.startedAt = setupEnd;
		}
	}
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
		if (turn.state !== "running" || agentTurns.has(turn.id)) continue;
		// A turn a worker took goes by that worker; one no worker has taken
		// yet, by the connected worker, if any (a paused session's worker is
		// gone, so its turn waits for the next one).
		const epoch = turnEpochs.get(turn.id) ?? (session.runtimeConnected ? currentEpoch : undefined);
		if (epoch === undefined ? silentUnknownWorker : silentEpochs.has(epoch) || agentEpochs.has(epoch)) continue;
		turn.agentPending = true;
	}
	const hasRunningTurn = orderedTurns.some((turn) => turn.state === "running");
	const activeTurn = orderedTurns.find((turn) => turn.state === "running");
	// By each turn's last event, not first: a partial page can load a later turn's queued prompt before an earlier turn's end.
	const continueTurn = orderedTurns.some((turn) => turn.state === "queued" || turn.state === "running") ? undefined : orderedTurns
		.filter((turn) => turn.state !== "cancelled" && (turn.state !== "interrupted" || turn.startedAt !== undefined))
		.reduce<ConversationTurn | undefined>((latest, turn) => !latest || (turnEnds.get(turn.id) ?? 0) >= (turnEnds.get(latest.id) ?? 0) ? turn : latest, undefined);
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
	const repeatedFailures = new Set<ConversationItem>([...restatedFailures.values()].flatMap((restated) => {
		// An older event names no attempt, so a later attempt may have added to a reply noted here.
		const still = restated.filter(({ message, failure }) => sameSentence(message.text, failure));
		return still.filter((entry, index) => still.slice(index + 1).some((later) => sameFailure(entry.failure, later.failure))).map(({ message }) => message);
	}));
	return {
		conversationId: `cloud:${session.id}`, sessionId: session.id, harness: session.provider, mode: "chat",
		controller: { state: hasRunningTurn ? "busy" : "ready" }, turns: orderedTurns, items: shownItems.filter((item) => !repeatedFailures.has(item) && !echoesLimit(item)),
		latestSequence: lastSequence, oldestSequence: events[0]?.sequence ?? 1,
		hasMoreBefore: partial, settings: {},
		// A Cloud edit starts the agent afresh from a record of the turns before it.
		capabilities: [...(activeTurn && steerableTurns.has(activeTurn.id) ? ["steer"] : []), ...(editable ? ["prompt_replay", "embedded_context"] : [])],
		continueTurnId: continueTurn?.state === "interrupted" ? continueTurn.id : "",
		...(usage ? { usage } : {}),
		...(compactedAt ? { compactedAt } : {}),
		...(branches && branches.activeBranchId !== "main" ? { activeBranchId: branches.activeBranchId } : {}),
		...(branches?.branchPoints.length ? { branchPoints: branches.branchPoints } : {}),
		// File captures reach a Cloud agent inlined in the message text.
		supportsFileReferences: true,
	};
}

// Where a boat, Freestyle (and Docker) sandbox checks the repository out.
const SANDBOX_CHECKOUT_ROOT = "/workspace/repository/";

/**
 * The workspace-relative path a file link in a Cloud agent's reply names. An
 * agent links files by their path in its sandbox, which the worker does not
 * serve: a path in the usual checkout loses that root, and any other absolute
 * one (a Coder workspace's own directory) is matched to a workspace file it
 * ends with, via the worker's search. Undefined when none matches.
 */
export async function cloudWorkspaceFilePath(
	path: string,
	search: (query: string) => Promise<string[]>,
): Promise<string | undefined> {
	if (!path.startsWith("/")) return path;
	if (path.startsWith(SANDBOX_CHECKOUT_ROOT)) return path.slice(SANDBOX_CHECKOUT_ROOT.length) || undefined;
	const name = path.split("/").filter(Boolean).at(-1);
	if (!name) return undefined;
	const candidates = (await search(name).catch(() => [])).filter((candidate) => path.endsWith(`/${candidate}`));
	return candidates.sort((a, b) => b.length - a.length)[0];
}

function isWorkerUnavailable(error: unknown): boolean {
	return error instanceof CloudCpError && error.code === "WORKER_UNAVAILABLE";
}

// The control plane's answer for a worker still preparing its workspace.
function isWorkerStarting(error: unknown): boolean {
	return error instanceof CloudCpError && error.code === WORKER_STARTING_CODE;
}

// The control plane reports a worker that did not answer in time as
// TRANSPORT_TIMEOUT (the queued request expired) or WORKER_TIMEOUT (its own
// wait for the answer ran out): both are a slow worker, not a failure.
function isTransportTimeout(error: unknown): boolean {
	return error instanceof CloudCpError && (error.code === "TRANSPORT_TIMEOUT" || error.code === "WORKER_TIMEOUT");
}

// A worker that has just connected can fail its first catalog reads while it
// still prepares the agent (a Coder workspace finishing its tool installs,
// Claude Code upgrading). The control plane reports those as
// WORKER_OPERATION_FAILED; they are asked again for about a minute, with a
// growing wait, before the error shows.
function isWorkerOperationFailed(error: unknown): boolean {
	return error instanceof CloudCpError && error.code === "WORKER_OPERATION_FAILED";
}
// The list changes when the agent restarts (terminalGeneration is in the key)
// or the worker refreshes the owner's skills, every five minutes.
const CLOUD_SKILLS_POLL_MS = 5 * 60_000;
// A worker that is busy (its request queue full, a slow answer) or between
// states is asked again over about two minutes of backoff before the `/` menu
// says so; a timeout also waits out the control plane's request timeout each
// time, so a worker that never answers shows "Loading skills…" for 3 to 4 minutes.
const SKILLS_BUSY_RETRIES = 8;
const WORKER_BUSY_CODES: ReadonlySet<string> = new Set([
	"WORKER_TIMEOUT", "TRANSPORT_TIMEOUT", "TOO_MANY_WORKER_REQUESTS", "INTERFACE_TRANSITION_IN_PROGRESS",
	"WORKER_UNAVAILABLE", WORKER_STARTING_CODE,
]);
function isWorkerBusy(error: unknown): boolean {
	return error instanceof CloudCpError && WORKER_BUSY_CODES.has(error.code ?? "");
}
function cloudSkillsFailureReason(error: unknown): string {
	if (isWorkerBusy(error)) return appI18n.t("chat.composer.skillsWorkerBusy");
	return describeCloudError(error, appI18n.t, appI18n.t("chat.composer.skillsUnreachable")).summary;
}
type ConfirmedSwitch = CloudSwitchTarget & { transitionId: string };

class CloudAgentChanged extends Error {}
const MODELS_FAILED_RETRIES = 6;
// The worker says it is still setting up the coding agent or its Chat adapter
// (a template installing its tools in the background, or the worker's own
// install of a pinned release). That clears within a minute or two, so it is
// asked again quietly, every few seconds, for longer.
function isAgentSettingUp(error: unknown): boolean {
	return error instanceof CloudCpError && (error.code === "CHAT_AGENT_INSTALLING" || error.code === "CHAT_ADAPTER_INSTALLING");
}
const AGENT_SETUP_RETRIES = 36;
const AGENT_SETUP_RETRY_DELAY = 5_000;
function modelsRetryDelay(failures: number, error: unknown): number {
	if (isAgentSettingUp(error)) return AGENT_SETUP_RETRY_DELAY;
	return isWorkerOperationFailed(error) ? Math.min(2_000 * 2 ** failures, 15_000) : Math.min(1_000 * 2 ** failures, 30_000);
}

const COMPOSER_FILES_STALE_MS = 30_000;

export function CloudSessionChatSurface({
	session,
	headerActions,
	sessionTabAction,
	onOpenFiles,
	onOpenFile,
	onOpenArtifact,
	onOpenFileAnnotation,
	controllerTransitioning,
	newWorkDisabled,
	accountMoving,
	accountMoveQueues,
	onConversationWorkChange,
	reviewerTerminal,
	onOpenReviewerTerminal,
	reviewerTarget,
	onSelectChat,
	shellTerminals,
	shellTarget,
	onSelectShellTerminal,
	onCloseShellTerminal,
	onRenameShellTerminal,
	daemonReady,
	theme,
	auxiliaryTabOrder,
	onAuxiliaryTabOrderChange,
	tabStripAction,
	workspaceTabs,
	workspaceActiveTabKey,
	workspaceFileActive,
	filesMaximized = false,
	reviewerChat,
	onOpenReviewerChat,
	reviewerChatSelected,
	onOpenLinkInBrowser,
	itemFilter,
	welcomeHeading,
	welcomeLead,
	welcomePrompts,
	composerTray,
	timelineStart,
	timelineStartWithOlder,
	openDocked,
	hideComposer,
	sideChatContainer,
	sideChatsHosted = true,
	onSideChatTabsChange,
	onSideChatsChange,
	subagentContainer,
	onRevealSubagents,
}: {
	session: WorkspaceSession;
	/**
	 * What an orchestrator's chat (Orchestrator V2) changes, as SessionChatSurface
	 * takes them for a local one: which items show, the empty chat's heading,
	 * lead and prompts, a tray under the composer, a block at the top of the
	 * thread, opening docked, and hiding the composer. Omitted, the chat is
	 * the ordinary session chat.
	 */
	itemFilter?: (items: ConversationItem[]) => ConversationItem[];
	welcomeHeading?: string;
	welcomeLead?: ReactNode;
	welcomePrompts?: boolean;
	composerTray?: ReactNode;
	timelineStart?: ReactNode;
	timelineStartWithOlder?: boolean;
	openDocked?: boolean;
	hideComposer?: boolean;
	/** Where the inspector's Side chat tab shows this session's side chats. */
	sideChatContainer?: HTMLDivElement | null;
	sideChatsHosted?: boolean;
	onSideChatTabsChange?: (tabs: SideChatTabs) => void;
	onSideChatsChange?: (state: SideChatsState) => void;
	/** The inspector's Subagents tab body while that tab shows; null otherwise. */
	subagentContainer?: HTMLDivElement | null;
	onRevealSubagents?: () => void;
	/** Opens a web link in this session's Browser tab on this computer. */
	onOpenLinkInBrowser?: (uri: string) => Promise<void>;
	/** The session's reviewer, when it runs as a chat: a tab beside the chat, as in a local session. */
	reviewerChat?: { reviewId: string; harness: string };
	onOpenReviewerChat?: (target: { reviewId: string; harness: string }) => void;
	reviewerChatSelected?: boolean;
	/** The tab strip's own action, such as a new shell. */
	tabStripAction?: ReactNode;
	/** The files open in the center pane, as tabs beside the chat, as a local chat has them. */
	workspaceTabs?: Array<{ key: string; content: ReactNode; onSelect: () => void; onClose?: () => void }>;
	workspaceActiveTabKey?: string;
	/** A file in front hides the chat. */
	workspaceFileActive?: boolean;
	filesMaximized?: boolean;
	headerActions?: ReactNode;
	sessionTabAction?: ReactNode;
	/** The Cloud reviewer terminal, shown as its own tab beside the chat as in local sessions. */
	reviewerTerminal?: { handleId: string; harness: string };
	onOpenReviewerTerminal?: (target: { handleId: string; harness: string }) => void;
	/** The selected reviewer pane, if any. */
	reviewerTarget?: Extract<TerminalTarget, { kind: "reviewer" }>;
	onSelectChat?: () => void;
	/** This session's sandbox shells, shown as tabs beside the chat as in local sessions. */
	shellTerminals?: ShellTerminal[];
	/** The selected shell pane, if any. */
	shellTarget?: Extract<TerminalTarget, { kind: "shell" }>;
	onSelectShellTerminal?: (handleId: string) => void;
	onCloseShellTerminal?: (handleId: string) => void;
	onRenameShellTerminal?: (handleId: string, title: string) => void;
	daemonReady?: boolean;
	theme?: "light" | "dark";
	auxiliaryTabOrder?: string[];
	onAuxiliaryTabOrderChange?: (keys: string[]) => void;
	onOpenFiles?: () => void;
	onOpenFile?: (path: string) => void;
	/** Opens one of the session's artifacts in the inspector's Artifacts tab, by its artifact path. */
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void;
	/** Opens a sent file reference's file at its lines, once the control plane has resolved them. */
	onOpenFileAnnotation?: OpenFileAnnotation;
	controllerTransitioning?: boolean;
	newWorkDisabled?: boolean;
	/** The handoff is an account move; see ChatWorkspace. */
	accountMoving?: boolean;
	accountMoveQueues?: boolean;
	onConversationWorkChange?: (state: {
		controllerBusy: boolean;
		hasRunningTurn: boolean;
		queuedTurnCount: number;
	}) => void;
}) {
	const cloud = session.cloud;
	const openSessionLink = useSessionLinkNavigation(undefined, "cloud");
	const openLinkInBrowser = useSessionBrowserLink(session, onOpenLinkInBrowser);
	const { client, ready, userId, baseUrl } = useCloudCp(true, { bindAccount: true });
	// Sent file references resolve through the control plane. One that cannot
	// resolve them (an older one) marks this resolver unsupported, so the chips
	// show their captures alone and offer no opening.
	const cloudOrgId = cloud?.orgId;
	// A worker coming back clears the mark, as a replacement may resolve them.
	const fileAnnotationResolver = useMemo(() => {
		if (!cloudOrgId) return undefined;
		const unsupported = { current: false };
		return { queryKey: cloudFileReferenceQueryKey(baseUrl, cloudOrgId, session.id), resolve: resolveCloudFileReference(client, cloudOrgId, unsupported), unsupported };
	}, [baseUrl, client, cloudOrgId, session.id]);
	useCloudFileReferenceEvents({ baseUrl, orgId: cloudOrgId, sessionId: session.id, enabled: Boolean(cloudOrgId && ready), unsupported: fileAnnotationResolver?.unsupported });
	const restoreSession = useRestoreSession();
	// The archived session a sent message is restoring, so the composer shows the
	// restore. Kept by id: this surface outlives the session it shows.
	const [restoringId, setRestoringId] = useState<string>();
	// A shared session's live state: who else has it open, who holds its
	// composer (the lock on talking to the agent), and the model and settings
	// its owner chose.
	const live = useCloudSessionLive(cloud?.orgId, session.id, Boolean(cloud && ready && session.isTerminated !== true));
	// Who this person is, as the server sees them: on the live stream, else
	// GET /me (its user ids name message and comment authors; the sign-in's
	// own id is the identity provider's), the sign-in's only until either says.
	const accountSwitch = useCloudSessionAccountSwitch(session, { readLogin: true, liveUserId: live?.canConfigure ? live.you : undefined });
	const me = live?.you || accountSwitch.meUserId || userId;
	// The owner sets a shared session's model and settings; everyone else sees
	// them read-only and their turns run with them.
	const queryClient = useQueryClient();
	const settingsLocked = Boolean(live && !live.canConfigure);
	const cloudSwitch = useCloudAgentSwitch(session);
	const sends = useCloudSends(cloud?.orgId, session.id);
	const recentSwitch = sends.findLast((sent) => sent.agentSwitch && !sent.unanswered);
	const progress = recentSwitch?.agentSwitch;
	const switchingSend = progress && (!progress.confirmed || (progress.awaitingProvider && session.provider === progress.sourceHarness)) ? recentSwitch : undefined;
	const runningSwitch = progress?.confirmed && cloudSwitch.running?.id === progress.transitionId ? undefined : cloudSwitch.running;
	const switching = Boolean(switchingSend || runningSwitch || accountSwitch.agentMismatch);
	useEffect(() => {
		if (accountSwitch.agentMismatch) void refreshCloudSessionLifecycle(queryClient);
	}, [accountSwitch.agentMismatch, queryClient]);
	// A failed checkout or Setup reads the way a failed local Chat start does: the
	// setup checklist under the opening message, with Retry. Retry asks the running
	// worker to prepare the workspace again; until it reports, the step runs again.
	const workspaceFailure = workspaceStartupFailure(session);
	// The failure shown, by session: a retry's error belongs to the failure it retried.
	const failureKey = workspaceFailure ? `${session.id}:${workspaceFailure.at ?? workspaceFailure.message}` : undefined;
	const [retriedFailureAt, setRetriedFailureAt] = useState<string>();
	const rerunning = retriedFailureAt !== undefined && retriedFailureAt === workspaceFailure?.at;
	// Ends a retry still waiting for an idle-paused workspace's worker when Chat goes away.
	const retryAbort = useRef<AbortController | undefined>(undefined);
	useEffect(() => () => retryAbort.current?.abort(), []);
	// A resume or workspace retry of this session already in flight, from any view: Retry waits for it.
	const startRequestInFlight = useCloudSessionStartRequestInFlight(cloud?.orgId, session.id);
	const [retryFailures, setRetryFailures] = useState(0);
	const retryStart = useMutation({
		mutationFn: ({ orgId, sessionId }: { orgId: string; sessionId: string; failureKey?: string }) => {
			retryAbort.current?.abort();
			const abort = new AbortController();
			retryAbort.current = abort;
			return requestWorkspaceRetry(client, orgId, sessionId, abort.signal);
		},
		onError: () => setRetryFailures((count) => count + 1),
		onSuccess: () => {
			setRetriedFailureAt(workspaceFailure?.at);
			void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
			void queryClient.invalidateQueries({ queryKey: ["cloud-session"] });
		},
	});
	// A failed retry's reason, shown only while the failure it retried is the one shown.
	const retryError = retryStart.isError && failureKey !== undefined && retryStart.variables?.failureKey === failureKey
		? startupRetryErrorText(appI18n.t, retryStart.error)
		: undefined;
	const settingsKey = `cloud-chat-settings:${cloud?.orgId ?? ""}:${session.id}:${session.provider}`;
	const nativeKey = `cloud-chat-native:${cloud?.orgId ?? ""}:${session.id}:${session.provider}`;
	const approvalKey = (harness: string) => `cloud-chat-approval:${cloud?.orgId ?? ""}:${session.workspaceId}:${harness}`;
	const projectKey = approvalKey(session.provider);
	// The approval modes the session allows. A pick among them is kept even
	// while the selected model cannot run it (approvalModes below), so it
	// returns once a model that can is picked again.
	const sessionApprovalModes = useMemo(() => allowedApprovalModes(session.provider, cloud?.permissionMode), [session.provider, cloud?.permissionMode]);
	// settings.approvalMode is only the user's pick; the composer shows this
	// default when there is none.
	const shownDefaultApprovalMode = defaultApprovalMode(session.provider, sessionApprovalModes, cloud?.permissionMode, cloud?.currentApprovalMode);
	const readSettings = (saved = readCloudTurnSettings(settingsKey), harness: string = session.provider) => {
		const selectedMode = saved.approvalMode ?? readRememberedApprovalMode(approvalKey(harness));
		const allowed = allowedApprovalModes(harness, cloud?.permissionMode);
		return { ...saved, approvalMode: selectedMode && allowed.includes(selectedMode) ? selectedMode : undefined };
	};
	const [selected, setSelected] = useState<{ key: string; settings: CloudTurnSettings }>(() => ({ key: settingsKey, settings: readSettings() }));
	const ownSettings = selected.key === settingsKey ? selected.settings : readSettings();
	const settings = settingsLocked && live ? fromSessionChatSettings(live.chatSettings) : ownSettings;
	const [rememberedMode, setRememberedMode] = useState<{ key: string; mode?: ApprovalMode }>(() => ({ key: projectKey, mode: readRememberedApprovalMode(projectKey) }));
	const settingsRef = useRef({ key: settingsKey, settings });
	useLayoutEffect(() => {
		settingsRef.current = { key: settingsKey, settings };
	}, [settingsKey, settings]);
	const manualSelectionRef = useRef({ key: settingsKey, version: 0 });
	if (manualSelectionRef.current.key !== settingsKey) manualSelectionRef.current = { key: settingsKey, version: 0 };
	// The selection version when the worker's catalog was last read. A choice
	// made after it (while the worker was still starting, or during the
	// request) wins over the worker's native model when the catalog arrives.
	const catalogSyncRef = useRef({ key: settingsKey, version: 0 });
	if (catalogSyncRef.current.key !== settingsKey) catalogSyncRef.current = { key: settingsKey, version: 0 };
	// The owner's choice becomes the session's, so everyone in it sees it.
	// An older control plane refuses fastMode and lists no model with supportsFast.
	const listedModelsRef = useRef<{ models: readonly { id: string; description?: string; providerId?: string; default?: boolean; supportsFast?: boolean; approvalModes?: ApprovalMode[] }[]; pendingModel?: string; inheritedModel?: string }>({ models: [] });
	const [fastLeftOut, setFastLeftOut] = useState<string>();
	// The settings Cloud took from this window, until the live state is read again.
	const [taken, setTaken] = useState<{ live: typeof live; settings: CloudCpSessionChatSettings }>();
	// The newest picked model or effort Cloud has not taken yet, by settings key.
	const modelUnsavedRef = useRef(new Map<string, object>());
	// Each session's running agent; a switch, also there and back, makes a new entry.
	const agentsRef = useRef(new Map<string, { provider: string; before?: typeof live }>());
	const agentBefore = agentsRef.current.get(session.id);
	if (agentBefore?.provider !== session.provider) {
		agentsRef.current.set(session.id, { provider: session.provider, before: agentBefore && live?.canConfigure && Object.keys(live.chatSettings ?? {}).length ? live : undefined });
	}
	// Settings held from before an agent switch may still be the old agent's, so they are read again.
	const oldAgentLive = live !== undefined && agentsRef.current.get(session.id)?.before === live;
	const cloudSettings = oldAgentLive ? undefined : taken && taken.live === live ? taken.settings : live?.chatSettings;
	const sharingRef = useRef<Promise<unknown>>(Promise.resolve());
	const liveStateRef = useRef({ live, settings: cloudSettings });
	liveStateRef.current = { live, settings: cloudSettings };
	// The mode being saved from here now.
	const [saving, setSaving] = useState<{ key: string; mode?: ApprovalMode }>();
	const closedRef = useRef(false);
	useEffect(() => {
		closedRef.current = false;
		return () => { closedRef.current = true; };
	}, []);
	const shareSettings = useMutation({
		// `approvalOnly` leaves the model and effort another device saved as they are.
		mutationFn: ({ approvalOnly, ...picked }: CloudTurnSettings & { approvalOnly?: boolean }) => {
			if (!approvalOnly) modelUnsavedRef.current.set(settingsKey, {});
			const modelUnsaved = modelUnsavedRef.current.get(settingsKey);
			const agent = agentsRef.current.get(session.id);
			const listedAtPick = listedModelsRef.current;
			const share = async (failed?: unknown) => {
				if (!cloud) return;
				// A pick for the agent before a switch is not the new one's.
				if (agentsRef.current.get(session.id) !== agent) return;
				// The mode as it stands now: another device may have changed it since the pick.
				const shown = settingsRef.current.key === settingsKey;
				const next = shown ? { ...picked, approvalMode: settingsRef.current.settings.approvalMode } : picked;
				const held = shown ? liveStateRef.current : undefined;
				// The save before it got no answer: what Cloud holds is read again first.
				if (!held?.live && unanswered(failed)) throw failed;
				const saved = approvalOnly && !modelUnsavedRef.current.has(settingsKey) && held?.settings && Object.keys(held.settings).length > 0 ? held.settings : undefined;
				const { models: listed, pendingModel: pending, inheritedModel } = shown ? listedModelsRef.current : listedAtPick;
				const model = cloudCatalogModel(listed, next.model ?? inheritedModel ?? pending) ?? listed.find((item) => item.default);
				const fastMode = next.fastMode && model?.supportsFast;
				const leftOut = !saved && next.fastMode && !fastMode;
				if (leftOut) setFastLeftOut(settingsKey);
				const shared = saved
					? { ...saved, ...(next.approvalMode ? { approvalMode: next.approvalMode } : {}) }
					: toSessionChatSettings({ ...next, model: modelForTurn(next, inheritedModel, fastMode), fastMode });
				setSaving({ key: settingsKey, mode: shared.approvalMode });
				try {
					await client.setSessionChatSettings(cloud.orgId, session.id, shared);
				} catch (error) {
					if (unanswered(error)) {
						if (settingsRef.current.key === settingsKey) liveStateRef.current = { live: undefined, settings: undefined };
						reconnectCloudSessionEvents({ baseUrl, orgId: cloud.orgId, sessionId: session.id });
					}
					throw error;
				} finally {
					setSaving(undefined);
				}
				if (!saved && !leftOut) setFastLeftOut(undefined);
				if (!saved && modelUnsavedRef.current.get(settingsKey) === modelUnsaved) modelUnsavedRef.current.delete(settingsKey);
				if (!held?.live || settingsRef.current.key !== settingsKey || closedRef.current) return;
				setTaken({ live: held.live, settings: shared });
				liveStateRef.current = liveStateRef.current.live === held.live ? { live: held.live, settings: shared } : liveStateRef.current;
				const { approvalMode, unsavedApproval: unsaved } = settingsRef.current.settings;
				// A newer live state may hold another mode, so then the pick stays marked.
				if (!unsaved || !approvalMode) return;
				if (approvalMode === shared.approvalMode && liveStateRef.current.live === held.live) keepApproval(approvalMode);
				else keepApproval(approvalMode, savedCloudApproval({ mode: approvalMode, unsaved }, shared.approvalMode).unsaved);
			};
			// One save at a time, so an older one never lands last.
			const saving = sharingRef.current.then(() => share(), share);
			sharingRef.current = saving;
			return saving;
		},
	});
	// The model last picked by hand here, for a held turn whose own model is not known.
	const handPickedModel = useRef<{ key: string; model: string }>(undefined);
	const cloudApproval = cloudSettings?.approvalMode;
	// The session and agent whose mode was last read from Cloud.
	const approvalReadRef = useRef("");
	// The one the mode was picked for on this visit: a stored unsaved pick may be older than another device's.
	const pickedHereRef = useRef<{ key: string; at: number; sent?: ApprovalMode }>(undefined);
	if (pickedHereRef.current?.key !== settingsKey) pickedHereRef.current = undefined;
	const pickedJustNow = useCallback(() => pickedHereRef.current !== undefined && Date.now() - pickedHereRef.current.at < CLOUD_SETTINGS_WAIT_MS, []);
	const updateSettings = (picks: CloudTurnSettings) => {
		if (settingsLocked) return;
		const { approvalMode: mode, unsavedApproval: unsaved, ...before } = settingsRef.current.settings;
		const picked = picks.approvalMode !== undefined && picks.approvalMode !== mode;
		const { unsaved: unsavedApproval } = picked
			// With the stream down, the kept mode is the one Cloud held when last read.
			? pickCloudApproval({ mode, unsaved }, picks.approvalMode!, live?.canConfigure === true || approvalReadRef.current === settingsKey, live?.canConfigure ? cloudApproval : mode)
			: { unsaved };
		if (picked) pickedHereRef.current = { key: settingsKey, at: Date.now(), sent: sentApproval };
		const next: CloudTurnSettings = { ...picks, unsavedApproval };
		const approvalOnly = picked && (Object.keys(picks) as (keyof CloudTurnSettings)[]).every((key) =>
			key === "approvalMode" || key === "unsavedApproval" || picks[key] === before[key]);
		manualSelectionRef.current.version++;
		if (next.model && next.model !== settings.model) handPickedModel.current = { key: settingsKey, model: next.model };
		settingsRef.current = { key: settingsKey, settings: next };
		setSelected({ key: settingsKey, settings: next });
		try {
			writeCloudTurnSettings(settingsKey, next);
		} catch {
			// The choice still applies for this mounted session when storage is unavailable.
		}
		if (live?.canConfigure) shareSettings.mutate({ ...next, approvalOnly });
	};
	const keepApproval = useCallback((approvalMode: ApprovalMode, unsaved?: CloudApprovalPick["unsaved"]) => {
		const settings = { ...settingsRef.current.settings, approvalMode, unsavedApproval: unsaved };
		settingsRef.current = { key: settingsKey, settings };
		setSelected({ key: settingsKey, settings });
		try {
			writeCloudTurnSettings(settingsKey, { ...readCloudTurnSettings(settingsKey), approvalMode, unsavedApproval: unsaved });
		} catch {
			// It still applies for this mounted session.
		}
	}, [settingsKey]);
	// The model catalog comes from the session's worker, so it is asked for only
	// while a worker is connected. Until then (a sandbox still starting, an
	// idle-paused one waking, a restore) there is nothing to report: the picker
	// keeps the saved choice, and the query runs by itself once the session
	// list reports the worker connected, however long that takes. The catalog is
	// always stale, so a reconnect the session list sees refreshes it too.
	const workerConnected = session.runtimeConnected === true;
	// A worker that has just connected can still be preparing the workspace (a
	// slow checkout takes minutes) and answers nothing until it is ready, so the
	// catalog waits for that too (useCloudWorkspaceReady).
	const workspaceReady = useCloudWorkspaceReady(session);
	const liveRef = useRef({ connected: workerConnected, terminated: session.isTerminated === true });
	liveRef.current = { connected: workerConnected, terminated: session.isTerminated === true };
	const hasNativeCatalog = session.provider === "codex" || session.provider === "claude-code" || session.provider === "agy";
	const modelsQuery = useQuery({
		// A deleted session has no worker and cannot be resumed (only restored),
		// so it is not asked. Keying on the worker generation reloads the
		// catalog for each new worker, including the one a restore starts,
		// instead of keeping an answer from a worker that is gone. An agent
		// switch keeps the worker generation, so the agent keys it too.
		queryKey: ["cloud-chat-models", cloud?.orgId ?? "", session.id, session.provider, session.terminalGeneration ?? ""],
		enabled: Boolean(cloud && ready && workspaceReady && !switching && session.isTerminated !== true && hasNativeCatalog),
		// The TUI may change its native model while Chat is unmounted.
		staleTime: 0,
		refetchOnMount: "always",
		// The session list can still call a worker connected for a few seconds
		// after it left (a pause), or after a quick pause and resume it never saw.
		// Keep asking only while it does; once it reports the worker gone, the
		// query waits for the next connection instead. A worker's first catalog
		// read can outlast one request (it prepares the agent's tools first), so
		// a timed-out request is asked again a few times before it shows.
		// A worker still preparing its workspace (WORKER_STARTING, or a timeout
		// from a control plane that predates it) is asked again after the
		// session's shared backoff, as long as it stays connected and the
		// session's starting budget lasts (cloud-worker-starting).
		retry: (failures, error) => liveRef.current.connected && !liveRef.current.terminated &&
			((error instanceof CloudAgentChanged && failures < 3) || isWorkerUnavailable(error) || cloudWorkerStartingWaits(error) || (isTransportTimeout(error) && failures < 3) ||
				(isWorkerOperationFailed(error) && failures < MODELS_FAILED_RETRIES) ||
				(isAgentSettingUp(error) && failures < AGENT_SETUP_RETRIES)),
		// WORKER_STARTING is asked again after its Retry-After; a timeout or an
		// absent worker keeps the catalog's own quicker retry.
		retryDelay: (failures, error) => isWorkerStarting(error) && cloudWorkerStartingWaits(error)
			? cloudWorkerStartingRetryDelay(cloud?.orgId ?? "", session.id, failures, error)
			: modelsRetryDelay(failures, error),
		queryFn: async ({ signal }) => {
			const selectionVersionAtFetch = catalogSyncRef.current.version;
			const sequenceAtFetch = queryClient.getQueryData<CloudCpClientEvent[]>(["cloud-chat-events", cloud!.orgId, session.id])?.at(-1)?.sequence;
			const catalog = await cloudWorkerRequest(cloud!.orgId, session.id, () => client.listChatModels(cloud!.orgId, session.id, { signal }));
			const { session: latest } = await client.getSession(cloud!.orgId, session.id, { signal });
			if (latest.harness && latest.harness !== session.provider) {
				void refreshCloudSessionLifecycle(queryClient);
				throw new CloudAgentChanged(appI18n.t("agentSwitch.switchingNow"));
			}
			// The worker listed the account's own models, which the control plane
			// keeps as the account's Cloud list: every New Task and settings picker
			// for this agent reads it again now rather than on its next refresh.
			if (catalog.accountListed && userId) {
				void invalidateCloudModelCatalogs(queryClient, { baseUrl, userId, orgId: cloud!.orgId, agent: session.provider });
			}
			return { ...catalog, currentModel: latest.currentModel ?? latest.model, customModel: latest.customModel?.modelId, currentEffort: latest.currentReasoningEffort, selectionVersionAtFetch, sequenceAtFetch };
		},
	});
	const skillsEnabled = Boolean(cloud && ready && workspaceReady && session.isTerminated !== true);
	const skillsQuery = useQuery({
		queryKey: ["cloud-chat-skills", cloud?.orgId ?? "", session.id, session.provider, session.terminalGeneration ?? ""],
		enabled: skillsEnabled,
		staleTime: CLOUD_SKILLS_POLL_MS,
		refetchInterval: CLOUD_SKILLS_POLL_MS,
		retry: (failures, error) => liveRef.current.connected && !liveRef.current.terminated &&
			(isWorkerUnavailable(error) || cloudWorkerStartingWaits(error) || failures < (isWorkerBusy(error) ? SKILLS_BUSY_RETRIES : 3)),
		retryDelay: (failures, error) => isWorkerStarting(error) && cloudWorkerStartingWaits(error)
			? cloudWorkerStartingRetryDelay(cloud?.orgId ?? "", session.id, failures, error)
			: modelsRetryDelay(failures, error),
		queryFn: async ({ signal }) =>
			(await cloudWorkerRequest(cloud!.orgId, session.id, () => client.listChatSkills(cloud!.orgId, session.id, { signal }))).skills,
	});
	const skills = useMemo<ChatSkill[]>(
		() => (skillsQuery.data ?? []).map((skill) => ({ ...skill, displayName: skill.displayName || skill.name })),
		[skillsQuery.data],
	);
	// A failure from a worker that has since gone is not shown: the query waits
	// for the next one, and asks again once it connects.
	const skillsFailed = skillsEnabled && skillsQuery.isError && skillsQuery.data === undefined && !skillsQuery.isFetching;
	const refetchSkills = skillsQuery.refetch;
	const retrySkills = useCallback(() => { void refetchSkills(); }, [refetchSkills]);
	const streaming = useCloudChatEventStream(cloud?.orgId, session.id, Boolean(cloud && ready));
	const eventsQuery = useQuery({
		queryKey: ["cloud-chat-events", cloud?.orgId ?? "", session.id],
		enabled: Boolean(cloud && ready),
		gcTime: CHAT_EVENTS_CACHE_MS,
		// Each opening needs a history read, even within the cache's freshness
		// window, to exclude refusals that happened while the chat was closed.
		staleTime: 0,
		refetchOnMount: "always",
		// The event stream delivers events as they are committed; the poll only
		// catches what a dropped or not-yet-open stream missed. An open stream
		// counts from the moment it opens, so an idle chat slows down at once.
		refetchInterval: streaming ? CHAT_EVENTS_SAFETY_POLL_MS : CHAT_EVENTS_FALLBACK_POLL_MS,
		// The newest page first, then only what came after the newest event held.
		queryFn: async () => cloud ? loadCloudChatHistory(queryClient, client, cloud.orgId, session.id) : [] as CloudCpClientEvent[],
	});
	// An orchestrator still starting in place for the first time (no worker has
	// ever connected, so it is not waking) has no history: it starts with no
	// message. Decided as the session opens, so a worker that connects before
	// the first read answers does not turn it into one being restored.
	const opensNew = session.kind === "orchestrator" && cloudChatStartingInPlace(session) && !cloud?.workerEpoch;
	const [opened, setOpened] = useState({ id: session.id, isNew: opensNew });
	if (opened.id !== session.id) setOpened({ id: session.id, isNew: opensNew });
	const openedNew = opened.id === session.id ? opened.isNew : opensNew;
	// What the list holds of the history; older pages load on demand. Kept as
	// long as the list is, so a kept list never reads as the whole history.
	const historyKey = cloudChatHistoryKey(cloud?.orgId ?? "", session.id);
	const history = useQuery<CloudChatHistory | null>({
		queryKey: historyKey,
		queryFn: () => queryClient.getQueryData<CloudChatHistory | null>(historyKey) ?? null,
		enabled: false,
		staleTime: Infinity,
		gcTime: Infinity,
	}).data ?? undefined;
	const loadOlder = useCallback((recent?: boolean) => {
		if (cloud) void loadOlderCloudChatEvents(queryClient, client, cloud.orgId, session.id, { recent }).catch(() => {});
	}, [client, cloud, queryClient, session.id]);
	// The half hour before the first page follows it at once, or once a page
	// another read has in flight lands: a read under way (the timeline filling
	// a view no row fills yet) turns this one away, and the half hour must still
	// be read before the read back starts.
	const recentPending = Boolean(history?.recentPending && eventsQuery.data);
	const olderInFlight = Boolean(history?.loadingOlder);
	useEffect(() => {
		if (recentPending && !olderInFlight) loadOlder(true);
	}, [loadOlder, olderInFlight, recentPending]);
	const onLoadOlder = useCallback(() => loadOlder(), [loadOlder]);
	const { agentAccounts, ownLogin, bound } = accountSwitch;
	const providerConnections = useProviderConnections(ownLogin);
	const connection = providerConnections.data?.find((item) =>
		item.provider === session.provider && item.label === "default" && item.validationState === "valid");
	const matchesDefault = !agentAccounts ||
		(bound?.isDefault && bound.validationState === "valid" && bound.id === connection?.id && bound.updatedAt === connection.updatedAt);
	const identityConfirmed = Boolean(accountSwitch.meUserId) && ownLogin;
	const allowFallback = !switching && ready && identityConfirmed && !session.isTerminated && !accountMoving &&
		!accountSwitch.moving && providerConnections.isSuccess && providerConnections.fetchStatus === "idle" &&
		Boolean(connection?.id && connection.updatedAt && matchesDefault);
	const catalogQuery = useQuery({
		...cloudModelCatalogQueryOptions({ client, baseUrl, userId, orgId: cloud?.orgId ?? "", agent: session.provider, connection }),
		enabled: allowFallback && (!modelsQuery.data || session.provider === "agy"),
		refetchInterval: false,
		refetchOnWindowFocus: false,
	});
	const fallbackCatalog = allowFallback ? catalogQuery.data : undefined;
	const lastSwitchEvent = useMemo(() => eventsQuery.data?.findLast((entry) => entry.type === "chat.agent_switched"), [eventsQuery.data]);
	const lastSwitch = useMemo(() => lastSwitchEvent && agentSwitchedActivity(lastSwitchEvent)?.detail, [lastSwitchEvent]);
	const returnedAt = progress?.awaitingProvider && session.provider !== progress.pick.harness && lastSwitch?.targetHarness === session.provider &&
		lastSwitchEvent && lastSwitchEvent.sequence > (recentSwitch?.after ?? 0) ? lastSwitchEvent.sequence : undefined;
	const confirmedAt = returnedAt !== undefined && progress?.transitionId
		? eventsQuery.data?.find((event) => event.type === "chat.agent_switched" && eventPayload(event).transitionId === progress.transitionId)?.sequence : undefined;
	const returnedProvider = useQuery({
		queryKey: ["cloud-switch-provider", baseUrl, userId, cloud?.orgId, session.id, recentSwitch?.clientMessageId, returnedAt],
		enabled: Boolean(cloud && ready && returnedAt !== undefined && confirmedAt === undefined),
		gcTime: 0,
		refetchInterval: CHAT_EVENTS_FALLBACK_POLL_MS,
		queryFn: async ({ signal }) => (await client.getSession(cloud!.orgId, session.id, { signal })).session.harness ?? null,
	});
	useEffect(() => {
		if (!cloud || !recentSwitch || !progress?.awaitingProvider) return;
		const switchedBack = returnedAt !== undefined && (confirmedAt !== undefined
			? returnedAt > confirmedAt : returnedProvider.data === session.provider);
		if (session.provider !== progress.pick.harness && !switchedBack) return;
		settleCloudSend(queryClient, cloud.orgId, session.id, recentSwitch.clientMessageId, { agentSwitch: { ...progress, awaitingProvider: false } });
	}, [cloud, confirmedAt, progress, queryClient, recentSwitch, returnedAt, returnedProvider.data, session.id, session.provider]);
	// A turn sent without a pick runs the session's own model: the last one its
	// messages were sent with, else the agent's default (lastChosenChatSettings).
	// While the catalog stands in for the worker's list, the composer names that
	// model, as the worker does once it answers. Nothing is named until the
	// session's messages have loaded, so the label does not switch from a
	// catalog's default to the session's model: until then no default is marked
	// and nothing falls back to one. It is only shown: it is not saved as a pick, and a
	// turn still carries no model unless one is picked.
	const lastChosen = useMemo(() => lastChosenChatSettings(eventsQuery.data), [eventsQuery.data]);
	// With no model named, the default is the control plane's catalog's, once it
	// has answered (or failed): the device's own may differ.
	const catalogDefaultUnknown = !modelsQuery.data &&
		(!eventsQuery.data || (!lastChosen && allowFallback && catalogQuery.isPending && catalogQuery.fetchStatus !== "idle"));
	// Named from the session's own list, as New Task names Cloud's catalog: Claude's
	// "haiku" is the model its description names, which this worker's CLI runs.
	const agyFallbackCatalog = session.provider === "agy" && modelsQuery.data && !modelsQuery.data.accountListed && (fallbackCatalog?.models.length ?? 0) > 0;
	const listedModels = useMemo(() => ((agyFallbackCatalog ? fallbackCatalog?.models : modelsQuery.data?.models) ?? fallbackCatalog?.models ?? []).map((model) => ({
		...model,
		displayName: cloudModelLabel(session.provider, model),
		...(catalogDefaultUnknown && model.default ? { default: false } : {}),
	})), [agyFallbackCatalog, catalogDefaultUnknown, fallbackCatalog, modelsQuery.data, session.provider]);
	const pendingSettings: Pick<CloudTurnSettings, "model" | "reasoningEffort"> | undefined =
		modelsQuery.data || !eventsQuery.data ? undefined
			: lastChosen ?? (fallbackCatalog && { model: fallbackCatalog.models.find((model) => model.default)?.id });
	const pendingModel = pendingSettings?.model;
	const pendingEffort = pendingSettings?.reasoningEffort;
	const eventsSettled = eventsQuery.isSuccess || eventsQuery.isError;
	// Read, or could not be, since this chat was opened: a cached list may lack its newest messages.
	const historyReadRef = useRef("");
	if (!eventsQuery.isFetchedAfterMount) historyReadRef.current = "";
	else if (!eventsQuery.isFetching) historyReadRef.current = settingsKey;
	const historyRead = historyReadRef.current === settingsKey;
	const liveCanConfigure = live?.canConfigure === true;
	const liveSettingsEmpty = live ? Object.keys(live.chatSettings ?? {}).length === 0 : false;
	const shareSettingsNow = shareSettings.mutate;
	const sentApproval = useMemo(() => lastSentApproval(eventsQuery.data, me), [eventsQuery.data, me]);
	const approvalReadyRef = useRef<string>(undefined);
	const { approvalMode: ownApproval, unsavedApproval } = ownSettings;
	const savingMode = saving?.key === settingsKey ? saving.mode : undefined;
	// The owner's mode follows them between devices: Cloud's, unless this
	// window's pick is still on its way there.
	useLayoutEffect(() => {
		approvalReadyRef.current = live && !oldAgentLive && (settingsLocked || cloudApproval || historyRead) ? settingsKey : undefined;
		// History that loads just after a pick is older than it.
		if (pickedHereRef.current && pickedJustNow()) pickedHereRef.current.sent = sentApproval;
		if (oldAgentLive && cloudOrgId) reconnectCloudSessionEvents({ baseUrl, orgId: cloudOrgId, sessionId: session.id });
		if (!liveCanConfigure || oldAgentLive) return;
		approvalReadRef.current = settingsKey;
		if (!cloudApproval && !historyRead) return;
		const allowed = (mode: ApprovalMode | undefined) => mode && sessionApprovalModes.includes(mode) ? mode : undefined;
		const current = settingsRef.current.settings;
		const kept = readCloudTurnSettings(settingsKey);
		// A mode only remembered for the project gives way to this chat's own.
		const pick: CloudApprovalPick = current.unsavedApproval || kept.approvalMode ? { mode: current.approvalMode, unsaved: current.unsavedApproval } : {};
		const cloudMode = allowed(cloudApproval);
		if (pick.unsaved && !pick.unsaved.replaces && pickedJustNow()) pick.unsaved = { replaces: cloudMode && cloudMode !== pick.mode ? [cloudMode] : [] };
		const newest = pick.unsaved && pickedHereRef.current && pickedHereRef.current.sent === sentApproval;
		const { mode, unsaved } = settleCloudApproval(session.provider, pick, cloudMode, newest ? undefined : allowed(sentApproval), savingMode);
		if (!mode || (mode === current.approvalMode && unsaved === current.unsavedApproval && mode === kept.approvalMode)) return;
		keepApproval(mode, unsaved);
	}, [baseUrl, cloudApproval, cloudOrgId, historyRead, live, keepApproval, liveCanConfigure, oldAgentLive, ownApproval, pickedJustNow, savingMode, sentApproval, session.id, session.provider, sessionApprovalModes, settingsKey, settingsLocked, unsavedApproval]);
	// The owner opening a session whose settings were never set makes their
	// current choice the session's, once. A mode Cloud does not hold (its save
	// failed, or an older app dropped it) is saved again until it does. The
	// history comes first, as it may name the chat's own mode.
	const seededSettingsRef = useRef("");
	const approvalUnsaved = liveCanConfigure && (Boolean(unsavedApproval) || (!liveSettingsEmpty && !live?.chatSettings?.approvalMode && !cloudApproval && Boolean(ownApproval)));
	const { isPending: sharing, isError: shareFailed } = shareSettings;
	const awaitingAgyCatalog = allowFallback && session.provider === "agy" && Boolean(modelsQuery.data && !modelsQuery.data.accountListed) &&
		catalogQuery.isPending && catalogQuery.fetchStatus !== "idle";
	// The agent's own model is never "unavailable": it is what the session runs.
	const inheritedModel = cloudSettings?.model ?? modelsQuery.data?.currentModel;
	const outgoingModel = settings.model || inheritedModel;
	const unavailablePick = modelsQuery.isFetchedAfterMount && modelsQuery.data && !awaitingAgyCatalog && listedModels.length > 0 && outgoingModel &&
		outgoingModel !== modelsQuery.data.model && outgoingModel !== modelsQuery.data.customModel &&
		!cloudCatalogOffers(listedModels, outgoingModel) ? outgoingModel : undefined;
	const unavailablePickReason = unavailablePick && appI18n.t("newTask.cloudModelUnavailable", { model: unavailablePick, agent: agentLabel(session.provider) });
	const shownSettings = useMemo<CloudTurnSettings>(() => settings.model ? settings : {
		...settings,
		model: inheritedModel || pendingModel,
		reasoningEffort: settings.reasoningEffort ?? (inheritedModel ? cloudSettings?.reasoningEffort ?? modelsQuery.data?.currentEffort : pendingEffort),
	}, [inheritedModel, cloudSettings?.reasoningEffort, modelsQuery.data?.currentEffort, pendingEffort, pendingModel, settings]);
	listedModelsRef.current = { models: listedModels, pendingModel, inheritedModel };
	const fastModel = fastLeftOut === settingsKey && settings.fastMode && live?.canConfigure && live.chatSettings?.fastMode !== true
		? (cloudCatalogModel(listedModels, shownSettings.model) ?? listedModels.find((model) => model.default))
		: undefined;
	const fastShareKey = fastModel?.supportsFast ? `${settingsKey}:${fastModel.id}` : undefined;
	const fastSharedRef = useRef<string | undefined>(undefined);
	const [fastShareAttempt, setFastShareAttempt] = useState(0);
	useEffect(() => {
		if (!fastShareKey || fastSharedRef.current === fastShareKey || settingsRef.current.key !== settingsKey) return;
		fastSharedRef.current = fastShareKey;
		let retry: ReturnType<typeof setTimeout> | undefined;
		shareSettingsNow(settingsRef.current.settings, {
			onError: () => {
				if (fastSharedRef.current !== fastShareKey) return;
				fastSharedRef.current = undefined;
				retry = setTimeout(() => setFastShareAttempt((attempt) => attempt + 1), CLOUD_SETTINGS_SHARE_RETRY_MS);
			},
		});
		return () => clearTimeout(retry);
	}, [fastShareAttempt, fastShareKey, settingsKey, shareSettingsNow]);
	// Offered without an entry of its own ("opusplan" where opus is listed).
	const unnamedPick = !unavailablePick && modelsQuery.data && !awaitingAgyCatalog && listedModels.length > 0 && settings.model &&
		!cloudCatalogModel(listedModels, settings.model) ? settings.model : undefined;
	const ownPick = unavailablePick || unnamedPick;
	const selectedModel: (typeof listedModels)[number] | undefined = ownPick
		? { id: ownPick, displayName: ownPick, default: false }
		: cloudCatalogModel(listedModels, shownSettings.model) ?? listedModels.find((model) => model.default);
	// The session's approval modes the selected model can run: Claude offers
	// Auto-approve only for models that support it (not Haiku).
	const selectedModelApprovalModes = selectedModel?.approvalModes;
	const approvalModes = useMemo(
		() => modelApprovalModes(sessionApprovalModes, selectedModelApprovalModes ? { approvalModes: selectedModelApprovalModes } : undefined),
		[sessionApprovalModes, selectedModelApprovalModes],
	);
	// Opening Chat wakes an idle-paused session once, the way opening its
	// terminal does. It is not repeated while Chat stays open, so an open tab
	// does not keep an idle session from pausing.
	const [wakeError, setWakeError] = useState<CloudCpError>();
	// A wake the plan refused for its usage window or week (an older control
	// plane says so only here): the limit nudge shows it, with its reset.
	const [wakePlanPause, setWakePlanPause] = useState<{ sessionId: string; pause: CloudPlanPause }>();
	// The control plane already says the plan holds the session paused (a wake
	// would only be refused), or its auto-resume is off (the person resumes it
	// from the limit nudge): opening Chat does not wake it.
	const planHeld = planHoldsOpenWake(cloud);
	useEffect(() => {
		setWakeError(undefined);
		if (!cloud || !ready || planHeld || liveRef.current.connected || liveRef.current.terminated) return;
		let active = true;
		// Shared with the session view's own resume, so opening sends one request.
		resumeCloudSession(client, cloud.orgId, session.id).catch((error: unknown) => {
			if (!active || !(error instanceof CloudCpError)) return;
			// A session deleted under this view says so, and a plan's usage limit
			// shows in the limit nudge; any other refusal leaves the session's own
			// lifecycle state to explain itself.
			if (error.code === "SESSION_TERMINATED") setWakeError(error);
			const pause = planPauseFromRefusal(error);
			if (pause) setWakePlanPause({ sessionId: session.id, pause });
		});
		return () => { active = false; };
	}, [client, cloud?.orgId, ready, session.id, planHeld]);
	// The refusal was this pause's: once the session is seen running again, a
	// later pause (idle, say) is not the plan's.
	const seenNotPaused = Boolean(cloud) && cloud?.desiredState !== "paused";
	useEffect(() => {
		if (seenNotPaused) setWakePlanPause(undefined);
	}, [seenNotPaused]);
	// Bumped when the shown pause's reset passes: nothing else changes then
	// (an unchanged poll keeps the same session), so a notice- or
	// refusal-based pause would stay up past its reset, and the strip would
	// keep saying "paused until" a time that has gone.
	const [planNow, setPlanNow] = useState(() => Date.now());
	const planPause = useMemo(() => {
		if (session.cloud?.desiredState !== "paused") return undefined;
		const refused = wakePlanPause?.sessionId === session.id && !planResetPassed(wakePlanPause.pause.resetsAt, planNow) ? wakePlanPause.pause : undefined;
		return planPauseFromSession(session)
			?? planPauseFromNotice(session, eventsQuery.data ?? [], planNow)
			?? refused;
	}, [session, eventsQuery.data, wakePlanPause, planNow]);
	// A bot takes every message straight away: while the plan holds it paused, none is queued or steered.
	const botPlanHeld = useContext(SendsDirectly) && planPause !== undefined;
	const planPauseResetsAt = planPause?.resetsAt;
	useEffect(() => {
		const at = planPauseResetsAt ? Date.parse(planPauseResetsAt) : Number.NaN;
		if (!Number.isFinite(at)) return;
		const wait = at - Date.now();
		if (wait <= 0) return;
		// A week at most, well inside setTimeout's range.
		const timer = setTimeout(() => setPlanNow(Date.now()), Math.min(wait, 2 ** 31 - 1) + 50);
		return () => clearTimeout(timer);
	}, [planPauseResetsAt]);
	const oldestSequence = eventsQuery.data?.[0]?.sequence;
	const historyReadsRef = useRef({ key: settingsKey, count: 0 });
	useEffect(() => {
		const native = modelsQuery.data;
		if (switching || settingsLocked || !modelsQuery.isFetchedAfterMount || !modelsQuery.isSuccess || !native || awaitingAgyCatalog) return;
		const chosenSince = native.selectionVersionAtFetch !== manualSelectionRef.current.version;
		catalogSyncRef.current = { key: settingsKey, version: manualSelectionRef.current.version };
		const current = settingsRef.current.key === settingsKey ? settingsRef.current.settings : readSettings();
		const catalog = native.models ?? [];
		// A person's pick stays until they pick again or the agent's own model
		// changes after it (the TUI's /model). A report that only catches up
		// with the default's name or with a turn Chat ran is no such change.
		const seen = readSeenNativeSettings(nativeKey);
		const same = (a: string, b: string) => sameCloudModel(catalog, a, b);
		if (seen?.switched && ((current.model && (!native.model || !same(current.model, native.model))) ||
			(current.reasoningEffort && native.reasoningEffort && current.reasoningEffort !== native.reasoningEffort))) return;
		const unlisted = current.model && current.model === seen?.model && !seen.terminal &&
			catalog.length > 0 && !cloudCatalogOffers(catalog, current.model) && current.model !== native.customModel;
		if (unlisted && !eventsSettled) return;
		const staleNative = unlisted && lastSwitch?.targetHarness === session.provider && lastSwitch.sourceModel === current.model &&
			lastSwitch.targetModel !== current.model && lastChosen?.model !== current.model && native.currentModel !== current.model && native.model !== current.model;
		const picked = !staleNative && Boolean(current.model || current.reasoningEffort);
		const differs = Boolean(seen?.model && native.model && !same(seen.model, native.model)) ||
			Boolean(seen?.reasoningEffort && native.reasoningEffort && seen.reasoningEffort !== native.reasoningEffort);
		if (picked && differs && !seen?.terminal && !eventsSettled) return;
		const turns = seen?.terminal ? [] : chatTurnSelections(eventsQuery.data ?? [], seen?.sequence);
		const historyReachesReport = seen?.terminal || (eventsQuery.data !== undefined && (!history?.hasOlder ||
			(oldestSequence !== undefined && seen?.sequence !== undefined && oldestSequence <= seen.sequence + 1 &&
				!hasTurnSentEarlier(eventsQuery.data, seen.sequence))));
		const modelChanged = Boolean(seen?.model && native.model) &&
			![seen!.model, ...turns.map((turn) => turn.model)].some((model) => model !== undefined && same(model, native.model!));
		const effortChanged = Boolean(seen?.reasoningEffort && native.reasoningEffort) &&
			(!current.model || !native.model || same(current.model, native.model)) &&
			![seen!.reasoningEffort, ...turns.map((turn) => turn.reasoningEffort)].includes(native.reasoningEffort);
		if (picked && (modelChanged || effortChanged) && !historyReachesReport) {
			// A Chat turn not loaded yet may explain the report: keep the pick, and read a few older pages to tell.
			if (historyReadsRef.current.key !== settingsKey) historyReadsRef.current = { key: settingsKey, count: 0 };
			if (history?.hasOlder && !history.recentPending && !history.loadingOlder && historyReadsRef.current.count < CLOUD_CHAT_READ_BACK_PAGES) {
				historyReadsRef.current.count++;
				loadOlder();
			}
			return;
		}
		const keepsSeenModel = !staleNative && !native.model && Boolean(seen?.model);
		writeSeenNativeSettings(nativeKey, {
			model: native.model || (keepsSeenModel && seen?.model) || catalog.find((model) => model.default)?.id,
			reasoningEffort: native.reasoningEffort || (keepsSeenModel ? seen?.reasoningEffort : undefined),
			sequence: keepsSeenModel && !seen?.terminal ? seen?.sequence : native.sequenceAtFetch,
		});
		if (chosenSince || (!staleNative && !native.model && !native.reasoningEffort) || (picked && !modelChanged && !effortChanged)) return;
		if (session.provider === "agy" && native.model && !cloudCatalogOffers(catalog, native.model)) return;
		const adoptsModel = !picked || modelChanged;
		const next: CloudTurnSettings = {
			...current,
			...(staleNative ? { model: undefined, fastMode: undefined } : {}),
			...(adoptsModel && native.model ? { model: native.model } : {}),
			reasoningEffort: native.reasoningEffort || undefined,
		};
		if (next.fastMode && !(cloudCatalogModel(catalog, next.model ?? inheritedModel) ?? catalog.find((model) => model.default))?.supportsFast) next.fastMode = undefined;
		settingsRef.current = { key: settingsKey, settings: next };
		setSelected({ key: settingsKey, settings: next });
		// The owner's window shares the worker's model with the session, so the
		// others see, and their turns run with, the model the owner sees.
		if (live?.canConfigure) {
			seededSettingsRef.current = settingsKey;
			shareSettings.mutate(next);
		}
		// The native model and effort are saved; the approval mode stays the one
		// the user picked in this session, if any.
		try { writeCloudTurnSettings(settingsKey, { ...next, approvalMode: readCloudTurnSettings(settingsKey).approvalMode, unsavedApproval: next.unsavedApproval }); } catch { /* keep the mounted choice */ }
	}, [switching, settingsLocked, lastSwitch, lastChosen, modelsQuery.isSuccess, session.provider, awaitingAgyCatalog, catalogQuery.dataUpdatedAt, eventsSettled, history?.hasOlder, history?.loadingOlder, history?.recentPending, modelsQuery.dataUpdatedAt, oldestSequence, settingsKey]);
	const verifyingNative = Boolean(hasNativeCatalog && settings.model && readSeenNativeSettings(nativeKey)?.model === settings.model &&
		(!eventsSettled || !modelsQuery.isFetchedAfterMount || !modelsQuery.isSuccess || awaitingAgyCatalog));
	useEffect(() => {
		if (switching || verifyingNative || unavailablePick || modelsQuery.failureReason instanceof CloudAgentChanged || !liveCanConfigure || oldAgentLive || !historyRead || settingsRef.current.key !== settingsKey) return;
		const seeds = liveSettingsEmpty && seededSettingsRef.current !== settingsKey && Object.keys(toSessionChatSettings(settingsRef.current.settings)).length > 0;
		seededSettingsRef.current = settingsKey;
		if (seeds) shareSettingsNow(settingsRef.current.settings);
		if (seeds || !approvalUnsaved || sharing) return;
		const retry = setTimeout(() => shareSettingsNow({ ...settingsRef.current.settings, approvalOnly: true }), shareFailed ? CLOUD_SETTINGS_SHARE_RETRY_MS : 0);
		return () => clearTimeout(retry);
	}, [switching, verifyingNative, unavailablePick, modelsQuery.failureReason, approvalUnsaved, historyRead, liveCanConfigure, oldAgentLive, liveSettingsEmpty, settingsKey, shareFailed, shareSettingsNow, sharing]);
	// A waking session's worker connects in these events, polled every second,
	// before the sessions list's slower poll says so: refresh the session then,
	// so Chat stops waiting for a worker that is already back.
	const seenEventRef = useRef<{ sessionId: string; sequence: number } | undefined>(undefined);
	useEffect(() => {
		const events = eventsQuery.data;
		if (!events?.length) return;
		const seen = seenEventRef.current?.sessionId === session.id ? seenEventRef.current.sequence : undefined;
		seenEventRef.current = { sessionId: session.id, sequence: events.at(-1)!.sequence };
		// New events say when a worker connects (its workspace is being
		// prepared) and when the workspace is ready, ahead of any request.
		if (cloud) {
			for (const event of events) if (seen === undefined || event.sequence > seen) recordCloudWorkspaceStartupEvent(cloud.orgId, session.id, event);
		}
		if (seen === undefined || session.runtimeConnected === true) return;
		if (events.some((event) => event.sequence > seen && (event.type === "worker.connected" || event.type === "worker.ready"))) {
			void refreshCloudSessionLifecycle(queryClient);
		}
	}, [cloud?.orgId, eventsQuery.data, queryClient, session.id, session.runtimeConnected]);
	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: ["cloud-chat-events", cloud?.orgId ?? "", session.id] });
	const myRole = live?.viewers.find((viewer) => viewer.userId === me)?.role;
	// A guest's grant is per session, so their chat box opens only once the
	// server has said which role this session gives them.
	const readOnly = myRole === "viewer" || (myRole === undefined && cloud?.shared === true);
	const together = useSharedComposer({ client, orgId: cloud?.orgId, sessionId: session.id, me, live, canWrite: !readOnly });
	const collaboration = together.collaboration;
	const lease = useComposerLease({ client, orgId: cloud?.orgId, sessionId: session.id, userId: me, live, canWrite: !readOnly && !collaboration });
	const leaseRef = useRef(lease);
	leaseRef.current = lease;
	const attachmentSource = useMemo(
		() => cloud && ready && baseUrl ? { baseUrl, orgId: cloud.orgId, sessionId: session.id } : undefined,
		[baseUrl, cloud, ready, session.id],
	);
	// Files are offered only while the control plane takes them (attachments in
	// the session organization's offering), up to its per-file limit.
	const offering = useCloudOffering(Boolean(cloud), cloud?.orgId);
	const attachmentMaxBytes = offering.maxAttachmentBytes;
	// No more than the main process carries in one request, either.
	const cloudAttachments = useMemo(() => attachmentMaxBytes === undefined
		? undefined : { maxBytes: Math.min(attachmentMaxBytes, MAX_CLOUD_CP_BINARY_BYTES) }, [attachmentMaxBytes]);
	// A file attached in the composer is uploaded to the session right away;
	// the composer lists it by reference until the message is sent.
	const stageAttachments = useMemo(() => {
		if (!attachmentSource || !cloudAttachments || readOnly || session.isTerminated === true) return undefined;
		return (attachments: { mimeType: string; data: string; name?: string }[], signal?: AbortSignal) => Promise.all(attachments.map(async (attachment) =>
			cloudAttachmentReference(rememberCloudUpload(await uploadCloudAttachment(attachmentSource.baseUrl, attachmentSource.orgId, attachmentSource.sessionId, {
				name: attachment.name || "attachment", data: attachment.data,
			}, { signal })))));
	}, [attachmentSource, cloudAttachments, readOnly, session.isTerminated]);
	// The newest accepted send's event per session, so a later send that fails
	// cannot hide an earlier one still waiting for its turn. Sequences only grow,
	// so a record stops mattering once the chat has read that far.
	const [acceptedThrough, setAcceptedThrough] = useState<Readonly<Record<string, number>>>({});
	// Turns the control plane answered TURN_FINISHED for, per session, with the newest sequence the chat held then.
	const [endedTurns, setEndedTurns] = useState<Readonly<Record<string, Readonly<Record<string, EndedTurnMarker>>>>>({});
	const heldSequence = (sessionId: string) => queryClient.getQueryData<CloudCpClientEvent[]>(["cloud-chat-events", cloud?.orgId ?? "", sessionId])?.at(-1)?.sequence ?? 0;
	// Read before the refused request, so a later attempt started while it was on its way still counts as a restart.
	const markTurnEnded = (sessionId: string, turnId: string, held: number) =>
		setEndedTurns((current) => {
			const markers = current[sessionId] ?? {};
			const next = markEndedTurn(markers, turnId, held);
			return next === markers ? current : { ...current, [sessionId]: next };
		});
	useEffect(() => {
		const markers = endedTurns[session.id];
		if (!markers || !eventsQuery.data) return;
		const next = retireEndedTurns(eventsQuery.data, markers);
		if (next !== markers) setEndedTurns((current) => current[session.id] === markers ? { ...current, [session.id]: next } : current);
	}, [endedTurns, eventsQuery.data, session.id]);
	const settleSend = (orgId: string | undefined, sessionId: string, clientMessageId: string | undefined, change?: Partial<CloudSentMessage>) => {
		if (orgId && clientMessageId) settleCloudSend(queryClient, orgId, sessionId, clientMessageId, change);
	};
	const showSend = (sent: Omit<CloudSentMessage, "createdAt" | "after">) => {
		if (!cloud) return;
		const facts = cloudSessionFacts(session);
		const delivery = facts && cloudDelivery(facts);
		const wakes = delivery?.state === "held" && (delivery.reason === "archived" || (delivery.reason === "paused" && !isPlanPausedReason(session.cloud?.pausedReason)));
		recordCloudSend(queryClient, cloud.orgId, session.id, {
			...sent,
			createdAt: new Date().toISOString(),
			...(eventsQuery.data ? { after: eventsQuery.data.at(-1)?.sequence ?? 0 } : {}),
			...(sent.kind === "message" && wakes ? { wakes } : {}),
		});
	};
	// The live state never came: messages go without waiting until it does.
	const liveMissingRef = useRef("");
	if (live) liveMissingRef.current = "";
	const sentApprovalRef = useRef(sentApproval);
	sentApprovalRef.current = sentApproval;
	/**
	 * The settings a message goes with. Until the live state says which mode
	 * Cloud holds, one picked on another device would be missed and the turn
	 * would run with full permissions, so the message waits for it. If it never
	 * comes, the strictest mode known here goes: with an unsaved pick, another
	 * device may have picked since.
	 */
	const settingsToSend = async (): Promise<CloudTurnSettings> => {
		if (settingsRef.current.key !== settingsKey) return {};
		let before = settingsRef.current.settings;
		if (sessionApprovalModes.length === 0 || cloud?.orchestratorV2 || before.executionMode === "plan") return before;
		const agent = agentsRef.current.get(session.id);
		let sentBefore = sentApprovalRef.current;
		const shown = () => settingsRef.current.key === settingsKey;
		const settled = () => approvalReadyRef.current === settingsKey || Boolean(settingsRef.current.settings.unsavedApproval && pickedJustNow());
		// After a dropped connection the stream may pause longer before its next try than the message waits.
		if (!settled() && !liveStateRef.current.live && !streaming && cloudOrgId && (before.unsavedApproval || approvalReadRef.current === settingsKey)) {
			reconnectCloudSessionEvents({ baseUrl, orgId: cloudOrgId, sessionId: session.id });
		}
		if (liveMissingRef.current !== settingsKey || before.unsavedApproval) await cloudSettingsReady(() => {
			if (!shown()) return true;
			before = settingsRef.current.settings;
			sentBefore = sentApprovalRef.current;
			return closedRef.current || settled();
		});
		if (agentsRef.current.get(session.id) !== agent) throw new AoError(AGENT_SWITCH_FAILED, appI18n.t("agentSwitch.switchFailed"));
		if (!shown()) return { ...before, approvalMode: unreadCloudApproval(session.provider, { mode: before.approvalMode, unsaved: before.unsavedApproval }, sentBefore) };
		const problem = guardForSend().deliveryProblem;
		if (problem) throw new AoError("validation_error", problem);
		if (!settled()) {
			liveMissingRef.current = settingsKey;
			const { approvalMode, unsavedApproval: unsaved } = settingsRef.current.settings;
			const stricter = unreadCloudApproval(session.provider, { mode: approvalMode, unsaved }, sentApprovalRef.current);
			if (stricter && stricter !== approvalMode && sessionApprovalModes.includes(stricter)) keepApproval(stricter);
		}
		return settingsRef.current.settings;
	};
	const send = useMutation({
		// `sessionId` and `orgId` name the session the send went to: this surface
		// outlives it, and a send that first restored an archived session can run
		// after another session was opened here.
		mutationFn: async ({ text, attachmentIds, clientMessageId, display, mentions, afterSwitch, continuation, quotedCommandRunId, sessionId, orgId }: { text: string; attachmentIds?: string[]; clientMessageId?: string; display?: { text: string; content: ConversationContentSummary[] }; mentions?: ComposerMention[]; afterSwitch?: ConfirmedSwitch; continuation?: boolean; quotedCommandRunId?: string; sessionId: string; orgId?: string }) => {
			if (!cloud || !orgId) throw new Error("Cloud session context is unavailable.");
			// The picks, mode and composer lease below are the shown session's. A
			// message to a session no longer shown goes without them, and its worker
			// derives them from that session.
			const shown = sessionId === session.id && orgId === cloud.orgId;
			// A message sent with an agent switch goes to the new agent, which
			// starts on the model and effort the switch named: the old agent's
			// picks are not its.
			const ownEpoch = leaseRef.current.epoch;
			const selectedSettings: CloudTurnSettings = afterSwitch
				? { model: afterSwitch.model, reasoningEffort: afterSwitch.effort }
				: shown ? await settingsToSend() : {};
			// Without the user's pick the turn carries no approval mode: the
			// worker derives it from the session's mode. A pick the turn's model
			// cannot run is sent as the mode the composer shows in its place.
			const picked = selectedSettings.approvalMode && sessionApprovalModes.includes(selectedSettings.approvalMode)
				? selectedSettings.approvalMode : undefined;
			// The list may have been read again while the message waited.
			const listed = shown && settingsRef.current.key === settingsKey ? listedModelsRef.current : { models: listedModels, pendingModel, inheritedModel };
			const turnModel = cloudCatalogModel(listed.models, selectedSettings.model ?? listed.inheritedModel ?? listed.pendingModel) ?? listed.models.find((model) => model.default);
			const approvalMode = afterSwitch ? afterSwitch.approvalMode
				: picked && (effectiveApprovalMode(session.provider, picked, modelApprovalModes(sessionApprovalModes, turnModel)) ?? picked);
			const mode = afterSwitch ? afterSwitch.mode : !shown ? undefined : selectedSettings.executionMode === "plan" && modelsQuery.data?.modes?.includes("plan")
				? "read-only" : cloud.permissionMode;
			const composerEpoch = !shown ? undefined : settingsRef.current.key === settingsKey ? leaseRef.current.epoch : ownEpoch;
			const fastMode = selectedSettings.fastMode && turnModel?.supportsFast;
			const model = afterSwitch ? afterSwitch.model : modelForTurn(selectedSettings, listed.inheritedModel, fastMode);
			const request = {
				text,
				...(afterSwitch ? { expectedAgentSwitch: { transitionId: afterSwitch.transitionId, harness: afterSwitch.harness } } : {}),
				...(attachmentIds?.length ? { attachmentIds } : {}),
				...(model ? { model } : {}),
				...(selectedSettings.reasoningEffort ? { reasoningEffort: selectedSettings.reasoningEffort } : {}),
				...(fastMode ? { fastMode: true } : {}),
				...(mode ? { mode } : {}),
				...(approvalMode && mode !== "read-only" ? { approvalMode } : {}),
				...(composerEpoch !== undefined ? { composerEpoch } : {}),
				// The agent reads the text, where each chip is written as @Name; the
				// people and teams it names travel beside it.
				...(mentions?.length ? { mentions: mentions.map(mentionToken) } : {}),
				...(continuation ? { continuation } : {}),
				...(quotedCommandRunId ? { quotedCommandRunId } : {}),
			};
			const message = cloudMessageBody(text, display);
			// A session whose work is moving takes no messages; the user is told
			// why in their language (SESSION_MOVING).
			const post = (body: typeof request) =>
				client.sendSessionMessage(orgId, sessionId, body, { idempotencyKey: clientMessageId, ...(quotesComment(text) ? { quotesOthers: true } : {}) }).catch((error: unknown) => {
					throw withMoveStateText(error);
				});
			try {
				if (!message.content) return await post(request);
				try {
					return await post({ ...request, ...message });
				} catch (error) {
					// A control plane from before message displays refuses the fields,
					// and one that finds the display text missing from the text refuses
					// it (both 400). The text already carries the quotes and captures,
					// so it goes as text alone, with the same key.
					if (!(error instanceof CloudCpError) || error.status !== 400) throw error;
					return await post(request);
				}
			} catch (error) {
				if (afterSwitch && error instanceof CloudCpError) {
					if (error.code === "AGENT_SWITCH_CHANGED") void refreshCloudSessionLifecycle(queryClient);
					if (error.status === 400 && error.code === "invalid_request") throw new AoError("validation_error", apiErrorMessage(error));
				}
				throw mentionRefusedError(error, Boolean(mentions?.length));
			}
		},
		onError: (_error, { sessionId, orgId, clientMessageId }) => settleSend(orgId, sessionId, clientMessageId, { unanswered: true }),
		onSuccess: (data, { sessionId, orgId, clientMessageId }) => {
			settleSend(orgId, sessionId, clientMessageId, { sequence: data?.event?.sequence, turnId: data?.event && eventTurnID(data.event) });
			// The send released the lease to whoever is next in line.
			if (sessionId === session.id) leaseRef.current.sent();
			const sequence = data?.event?.sequence;
			if (typeof sequence === "number") {
				setAcceptedThrough((current) => (current[sessionId] ?? 0) >= sequence ? current : { ...current, [sessionId]: sequence });
			}
			// A message that tags people started an aside: it opens beside the
			// conversation of the session the send went to.
			const asideId = data && typeof data === "object" && "event" in data ? asideIdOf(data.event) : undefined;
			if (asideId) openAside(sessionId, asideId);
			void invalidate();
		},
	});
	// A queued message is edited in place while the agent has not started on
	// it. The composer hands over the message with its kept and added files
	// listed by reference, as it sends one; the files go as attachment ids.
	const editQueued = useMutation({
		mutationFn: async ({ turnId, text }: { turnId: string; text: string }) => {
			if (!cloud) throw new Error("Cloud session context is unavailable.");
			const message = cloudMessageAttachments(text, undefined, []);
			try {
				return await client.editQueuedMessage(cloud.orgId, session.id, turnId, {
					text: message.text,
					...(message.attachmentIds.length ? { attachmentIds: message.attachmentIds } : {}),
				});
			} catch (error) {
				// The agent took the message, it was stopped, or its session ended
				// meanwhile: the queue editor lets go of it, keeping the edit's text,
				// as it does for a local turn that is no longer queued.
				if (error instanceof CloudCpError && (error.code === "TURN_NOT_QUEUED" || error.code === "SESSION_TERMINATED")) {
					const reason = error.code === "SESSION_TERMINATED"
						? "This session has ended, so this message can no longer be edited." : error.message;
					throw Object.assign(new Error(reason), { code: "CHAT_TURN_NOT_QUEUED" });
				}
				// Any other refusal (a text too long, files the worker cannot take)
				// left the message as it was, so the editor gets the edit back with
				// the reason. A server error, a rate limit or no answer stays
				// pending for the editor to retry.
				if (error instanceof CloudCpError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
					throw Object.assign(new Error(error.message), { code: "CHAT_QUEUED_EDIT_REFUSED" });
				}
				throw error;
			}
		},
		onSuccess: () => void invalidate(),
	});
	const queuedEditOffered = offering.features.includes(QUEUED_EDIT_FEATURE) && !readOnly && session.isTerminated !== true;
	const chatControls = useCloudChatControls({
		client, orgId: cloud?.orgId, sessionId: session.id, features: offering.features,
		disabled: readOnly || session.isTerminated === true, events: eventsQuery.data,
		composerEpoch: () => leaseRef.current.epoch, refresh: () => void invalidate(),
	});
	const ownTurns = useMemo(() => ownMessageTurns(eventsQuery.data, me), [eventsQuery.data, me]);
	// Only the author's own message, and only one whose text alone is what the
	// agent receives. The control plane takes an edit of a message with quotes
	// or captures but drops them, and they are inlined in the text the agent
	// gets, which the composer cannot rebuild, so such a message offers no Edit.
	// Nor does a thread "Also send to agent" sent: its text is the thread, drawn
	// as the thread's card; to change it, comment in the thread.
	const canEditQueuedMessage = useCallback(
		(message: ConversationMessage) => Boolean(message.turnId && ownTurns.has(message.turnId) && !message.senderSessionId && !message.content?.length && !message.fromAside && !message.continuation),
		[ownTurns],
	);
	// A queued message is taken back before the agent starts on it. Where the
	// control plane offers queued-delete, that never stops a turn the agent
	// took meanwhile (deleteQueuedMessage, 409 TURN_NOT_QUEUED), as a local
	// chat's Delete does; an older one only stops turns (cancelTurn). It lets
	// whoever may direct the turn do it: the message's author, whoever
	// started the session, the organization's owners and admins, and the
	// composer lease holder.
	const queuedDeleteOffered = offering.features.includes(QUEUED_DELETE_FEATURE);
	const cancelQueued = useMutation({
		mutationFn: async (turnId: string) => {
			if (!cloud) throw new Error("Cloud session context is unavailable.");
			// The newest event the chat holds: a steer's answer comes after it.
			const heldThrough = eventsQuery.data?.at(-1)?.sequence ?? 0;
			let pending = false;
			try {
				if (queuedDeleteOffered) pending = (await client.deleteQueuedMessage(cloud.orgId, session.id, turnId)).pending === true;
				else await client.cancelTurn(cloud.orgId, session.id, turnId);
			} catch (error) {
				const refusal = queuedDeleteRefusal(error);
				if (refusal) throw refusal;
				return;
			}
			if (!pending) return;
			// The agent was taking the message as a steer: its answer decides.
			// Deleted if it did not take it; delivered, and said so, if it did.
			// Read from the events the chat already holds on, not from the
			// session's first event.
			let after = heldThrough;
			const deadline = Date.now() + QUEUED_STEER_STALE_MS;
			while (Date.now() < deadline) {
				let page: Awaited<ReturnType<typeof client.listChatEvents>>;
				try {
					page = await client.listChatEvents(cloud.orgId, session.id, { after, limit: 100 });
				} catch {
					await new Promise((resolve) => setTimeout(resolve, 1000));
					continue;
				}
				for (const event of page.events) {
					const payload = eventPayload(event);
					if (event.type === "chat.turn_interrupted" && payload.turnId === turnId && payload.reason === "deleted") return;
					if (event.type === "chat.turn_steered" && payload.queuedTurnId === turnId) throw new AlreadyDeliveredError();
				}
				after = page.nextAfter > after ? page.nextAfter : after;
				if (!page.hasMore) await new Promise((resolve) => setTimeout(resolve, 500));
			}
		},
		onSettled: () => void invalidate(),
	});
	const directsEveryTurn = Boolean(cloud && (
		(me && cloud.createdByUserId === me) || lease.holding || collaboration?.steer === "any" ||
		(!cloud.shared && offering.org?.id === cloud.orgId && (offering.org.role === "owner" || offering.org.role === "admin"))
	));
	const canCancelQueuedMessage = useCallback(
		(message: ConversationMessage) => Boolean(message.turnId && (directsEveryTurn || ownTurns.has(message.turnId))),
		[directsEveryTurn, ownTurns],
	);
	const cancelQueuedOffered = !readOnly && session.isTerminated !== true;
	const deletingTurnId = cancelQueued.isPending ? cancelQueued.variables : undefined;
	const cancelQueuedAsync = cancelQueued.mutateAsync;
	const pendingSteerDelete = useMemo(() => cancelQueuedOffered ? {
		canDelete: (turnId: string) => !turnId.startsWith(LOCAL_TURN_PREFIX) && (directsEveryTurn || ownTurns.has(turnId)),
		onDelete: cancelQueuedAsync,
		deletingTurnId,
	} : undefined, [cancelQueuedAsync, cancelQueuedOffered, deletingTurnId, directsEveryTurn, ownTurns]);
	// A pick the session no longer allows (its mode dropped while Chat was
	// open) is neither sent nor shown. One the selected model cannot run shows
	// as the mode that runs instead, the one the worker would step down to.
	const wantedApprovalMode = settings.approvalMode && sessionApprovalModes.includes(settings.approvalMode)
		? settings.approvalMode : shownDefaultApprovalMode;
	const shownApprovalMode = wantedApprovalMode && (effectiveApprovalMode(session.provider, wantedApprovalMode, approvalModes) ?? wantedApprovalMode);
	const selectedModelName = selectedModel?.displayName.split(" · ")[0] || selectedModel?.id || "this model";
	const approvalModeLimits = useMemo<ApprovalModeLimits | undefined>(() => {
		const unavailable = sessionApprovalModes.filter((mode) => !approvalModes.includes(mode));
		return unavailable.length > 0 ? {
			model: selectedModelName,
			unavailable,
			requested: wantedApprovalMode !== shownApprovalMode ? wantedApprovalMode : undefined,
		} : undefined;
	}, [approvalModes, selectedModelName, sessionApprovalModes, shownApprovalMode, wantedApprovalMode]);
	const startFailed = Boolean(workspaceFailure);
	// A connected worker reporting agent_start_failed is a live VM whose turn queue is held, not a dead controller.
	const agentStartBlocked = workspaceFailure?.code === "agent_start_failed" && session.runtimeConnected === true;
	const chatInFront = !workspaceFileActive && !workspaceActiveTabKey && !reviewerTarget && !reviewerChatSelected && !shellTarget;
	// Latest-render hold and retry state, read when a send finishes.
	const retryGate = useRef<{ sessionId: string; failureKey?: string; blocked: boolean; busy: boolean }>({ sessionId: session.id, blocked: false, busy: false });
	retryGate.current = { sessionId: session.id, failureKey, blocked: agentStartBlocked, busy: retryStart.isPending || startRequestInFlight || rerunning };
	const startStopped = startFailed && !rerunning && !agentStartBlocked;
	// Opening a mention lands on its message. With nothing cached for the
	// session yet, the message shows from the notification's own text (at its
	// own sequence, so the real event takes its row) until the rest loads.
	const mentionFocus = useMentionFocus(session.id);
	const fallbackEvents = useMemo(
		() => eventsQuery.data === undefined ? mentionFallbackEvents(mentionFocus) : undefined,
		[eventsQuery.data, mentionFocus],
	);
	// The brief this device started the session with: shown from the first frame,
	// until the control plane's chat holds the session's first human message, and
	// timed from when it was sent, so the start reads as one conversation.
	const opening = useCloudOpening(cloud?.orgId, session.id);
	const chatHasHumanMessage = useMemo(
		() => (eventsQuery.data ?? []).some((event) => event.type === "chat.user_message"),
		[eventsQuery.data],
	);
	const openingBehindSends = Boolean(opening && !chatHasHumanMessage && sends.length > 0);
	const log = useMemo(() => withCloudSends(eventsQuery.data ?? fallbackEvents ?? [], opening && openingBehindSends
		? [{ clientMessageId: opening.clientMessageId, kind: "message", payload: { text: opening.text }, createdAt: opening.createdAt }, ...sends]
		: sends, me), [eventsQuery.data, fallbackEvents, me, opening, openingBehindSends, sends]);
	// The clock an unanswered steer is read against, moved on when the oldest
	// one would turn stale, so it then shows as failed.
	const [steerClock, setSteerClock] = useState(() => Date.now());
	// A cached log can lack an answer that came while the chat was closed.
	const historySettled = !recentPending && !olderInFlight;
	const caughtUpNow = eventsQuery.isSuccess && eventsQuery.isFetchedAfterMount && historySettled;
	const [activation, setActivation] = useState({ id: session.id, caughtUp: false });
	if (activation.id !== session.id || (caughtUpNow && !activation.caughtUp)) setActivation({ id: session.id, caughtUp: caughtUpNow });
	const caughtUp = activation.id === session.id && activation.caughtUp;
	const steerNow = caughtUp ? steerClock : undefined;
	const steerHistoryRead = caughtUp && historySettled && !history?.recentUnread;
	const steerDeadline = useMemo(() => nextQueuedSteerDeadline(log.events, steerClock), [log.events, steerClock]);
	useEffect(() => {
		if (steerDeadline === undefined) return;
		const timer = window.setTimeout(() => setSteerClock(Date.now()), steerDeadline - Date.now() + 250);
		return () => window.clearTimeout(timer);
	}, [steerClock, steerDeadline]);
	// Choosing another agent only records the choice; the switch runs with the next message.
	const agentSwitchAllowed = cloudSwitch.available && !readOnly && !settingsLocked && !accountSwitch.agentMismatch;
	const [choice, setChoice] = useState<{ key: string; pick: PendingAgentSwitch }>();
	const preparedPick = progress && !progress.transitionId && progress.sourceHarness === session.provider ? progress.pick : undefined;
	const chosenSwitch = choice?.key === settingsKey ? choice.pick : preparedPick;
	const setChosenSwitch = useCallback((pick?: PendingAgentSwitch) => setChoice(pick ? { key: settingsKey, pick } : undefined), [settingsKey]);
	const pendingSwitch = agentSwitchAllowed && chosenSwitch && cloudSwitch.agents.some((agent) => agent.id === chosenSwitch.harness)
		? chosenSwitch : undefined;
	useEffect(() => {
		if (choice && (choice.key !== settingsKey || !chatInFront)) setChoice(undefined);
	}, [chatInFront, choice, settingsKey]);
	const [switchError, setSwitchError] = useState<unknown>();
	useEffect(() => {
		if (switchError) uiUsage.errorShown("composer_send_failed", "inline", "composer", AGENT_SWITCH_FAILED);
	}, [switchError]);
	const startPickedSwitch = async (pick: PendingAgentSwitch, clientMessageId?: string, receipt?: CloudSwitchReceipt) => {
		const requested = { pick, sourceHarness: session.provider, sourceModel: shownSettings.model };
		try {
			if (!cloud || pick !== pendingSwitch || pickProblem) throw new Error(appI18n.t("agentSwitch.switchFailed"));
			const response = await cloudSwitch.start(pick);
			const transitionId = response?.transition?.id;
			if (!transitionId || (receipt && !receipt.bind(transitionId))) throw new Error(appI18n.t("agentSwitch.switchFailed"));
			if (clientMessageId) settleSend(cloud.orgId, session.id, clientMessageId, { agentSwitch: { ...requested, transitionId } });
			await cloudSwitch.finished(pick.harness, transitionId);
			const targetKey = `cloud-chat-settings:${cloud.orgId}:${session.id}:${pick.harness}`;
			const target = { key: targetKey, settings: readSettings(rememberAgentSwitchPick(targetKey, pick), pick.harness) };
			if (settingsRef.current.key === targetKey) {
				settingsRef.current = target;
				manualSelectionRef.current.version++;
			}
			setSelected(target);
			if (clientMessageId) settleSend(cloud.orgId, session.id, clientMessageId, { agentSwitch: { ...requested, transitionId, confirmed: true, awaitingProvider: true } });
			void refreshCloudSessionLifecycle(queryClient);
			return transitionId;
		} finally {
			setChoice((current) => current === choice ? undefined : current);
		}
	};
	const displayedSwitch = switchingSend?.agentSwitch?.pick ?? pendingSwitch;
	const targetAgent = displayedSwitch?.harness;
	const targetCatalog = useQuery({
		...cloudModelCatalogQueryOptions({ client, baseUrl, userId, orgId: cloud?.orgId ?? "", agent: targetAgent ?? "",
			connection: providerConnections.data?.find((item) => item.provider === targetAgent && item.label === "default" && item.validationState === "valid") }),
		enabled: false,
	}).data;
	const targetModel = displayedSwitch?.model ? cloudCatalogModel(targetCatalog?.models ?? [], displayedSwitch.model)
		: targetCatalog?.models.find((model) => model.default);
	const targetModes = useMemo(() => targetAgent
		? modelApprovalModes(allowedApprovalModes(targetAgent, cloud?.permissionMode), targetModel)
		: sessionApprovalModes, [targetAgent, cloud?.permissionMode, targetModel, sessionApprovalModes]);
	const targetApproval = displayedSwitch?.approvalMode ?? (targetAgent
		? readSettings(readCloudTurnSettings(`cloud-chat-settings:${cloud?.orgId}:${session.id}:${targetAgent}`), targetAgent).approvalMode : undefined);
	const unavailableTarget = pendingSwitch?.model && targetCatalog?.unavailableModels?.find((model) => model.id === pendingSwitch.model);
	const pickProblem = !pendingSwitch ? unavailablePickReason
		: unavailableTarget ? appI18n.t("newTask.cloudModelUnavailable", { model: unavailableTarget.id, agent: agentLabel(pendingSwitch.harness) })
		: targetApproval && !targetModes.includes(targetApproval) ? appI18n.t("agentSwitch.modeUnsupported", { agent: agentLabel(pendingSwitch.harness) })
		: undefined;
	const agentUnsettled = runningSwitch || accountSwitch.agentMismatch || modelsQuery.failureReason instanceof CloudAgentChanged ||
		(!pendingSwitch && verifyingNative && modelsQuery.isFetching && lastSwitch?.sourceModel === settings.model);
	const deliveryProblem = agentUnsettled ? appI18n.t("agentSwitch.switchingNow") : pickProblem;
	const switchBlock = switchingSend || agentUnsettled ? appI18n.t("agentSwitch.switchingNow") : undefined;
	const delivery = { orgId: cloud?.orgId, sessionId: session.id, settingsKey, pendingSwitch, targetApproval, deliveryProblem, switchingSend };
	const deliveryGuard = useRef(delivery);
	useLayoutEffect(() => {
		deliveryGuard.current = delivery;
	});
	const showingSendSession = () => deliveryGuard.current.orgId === cloud?.orgId && deliveryGuard.current.sessionId === session.id;
	const guardForSend = () => showingSendSession() ? deliveryGuard.current : delivery;
	const restoreInFlight = useSessionRestoreInFlight(session);
	const agentSignedOut = agentAccounts
		? bound?.validationState === "invalid"
		: identityConfirmed && providerConnections.isSuccess && !connection;
	const snapshot = useMemo(() => {
		// While the shown branch is unknown the conversation waits rather than showing every branch's turns.
		const projected = toSnapshot(session, chatControls.branchesUnknown ? [] : withEndedTurns(log.events, activeEndedTurns(endedTurns[session.id])), me, {
			partial: history?.hasOlder || Boolean(fallbackEvents), branches: chatControls.branches, editable: chatControls.editable,
			sentIds: log.sentIds, wakingTurnIds: log.wakingTurnIds, now: steerNow,
		});
		// A failed Setup is reported by the checklist while the start is failed, as a
		// failed local start does; once a retry passes, only the Setup that passed stays.
		const failedSetupDropped = withoutFailedSetupAttempts(projected.items, startFailed);
		const items = withRunningAgentSwitch(failedSetupDropped, runningSwitch, sends);
		// No agent runs until a retry prepares the workspace, as a failed local start reports.
		const controller = startStopped ? { ...projected.controller, state: "stopped" as const } : projected.controller;
		return withCloudLoginRefusal({ ...projected, items, controller, settings: { ...shownSettings, approvalMode: shownApprovalMode } }, agentSignedOut);
	}, [agentSignedOut, chatControls.branches, chatControls.branchesUnknown, chatControls.editable, endedTurns, fallbackEvents, history?.hasOlder, log, me, runningSwitch, sends, session, shownSettings, shownApprovalMode, startFailed, startStopped, steerNow]);
	// An orchestrator's chat shows only what its filter keeps (Orchestrator V2).
	const shownSnapshot = useMemo(
		() => (itemFilter ? { ...snapshot, items: itemFilter(snapshot.items) } : snapshot),
		[itemFilter, snapshot],
	);
	// Read before the filter drops the prompts that mark them.
	const wakeTurnIds = useMemo(() => (itemFilter ? daemonTurnIds(snapshot) : undefined), [itemFilter, snapshot]);
	const hiddenWorkerReports = useWorkerUpdateIndex(itemFilter ? snapshot.items : undefined);
	const latestFailedTurn = latestLoginCandidate(snapshot)?.id;
	const failedLogin = latestFailedTurn && ownLogin && ready
		? JSON.stringify([baseUrl, userId, cloud?.orgId, session.id, session.provider, latestFailedTurn, agentAccounts]) : undefined;
	const seenFailedTurn = useRef(failedLogin);
	useEffect(() => {
		if (!latestFailedTurn) seenFailedTurn.current = undefined;
		if (!failedLogin || !cloud?.orgId || seenFailedTurn.current === failedLogin) return;
		seenFailedTurn.current = failedLogin;
		void refreshAccountQueries(queryClient, { queryKey: providerConnectionsKey(baseUrl, userId), exact: true });
		if (!agentAccounts) return;
		void refreshAccountQueries(queryClient, { queryKey: cloudAgentAccountsListKey(baseUrl, userId), exact: true });
		void refreshAccountQueries(queryClient, {
			queryKey: cloudSessionAccountKey(baseUrl, userId, cloud.orgId, session.id, session.provider), exact: true,
		});
	}, [agentAccounts, baseUrl, cloud?.orgId, failedLogin, latestFailedTurn, queryClient, session.id, session.provider, userId]);
	// Newest events that show none of the conversation (a paused session's pull
	// request updates can fill a page and its half hour; comments between people,
	// or an edit whose message is older, show none either) read further back, a
	// bounded number of pages per list, until some of it shows or nothing older
	// remains; "Load earlier messages" reads on from there. Until the read back
	// ends the history reads as pending, never as a new chat's.
	const quietPage = Boolean(eventsQuery.data && history?.hasOlder && !showsConversation(snapshot.items));
	const readingBack = history?.readBack === "running" || (quietPage && !history?.readBack);
	const readBackReady = quietPage && !history?.readBack && !recentPending && !history?.recentPending && !olderInFlight;
	const conversationOf = useRef({ session, me });
	conversationOf.current = { session, me };
	useEffect(() => {
		if (!readBackReady || !cloud) return;
		void readBackToCloudChat(queryClient, client, cloud.orgId, session.id, {
			holdsConversation: (events) => showsConversation(toSnapshot(conversationOf.current.session, events, conversationOf.current.me, { partial: true }).items),
		}).catch(() => {});
	}, [client, cloud, queryClient, readBackReady, session.id]);
	// Refusals present when this chat opened are history; a new refusal while
	// it is open explains the limit above the composer.
	const refusalKey = `${cloud?.orgId ?? ""}:${session.id}`;
	const refusalBaseline = useRef<{ key: string; openedAt: number; through: number; seen?: Set<string> }>(undefined);
	const [planRefusal, setPlanRefusal] = useState<{ key: string; code: string }>();
	useEffect(() => {
		const key = refusalKey;
		if (refusalBaseline.current?.key !== key) {
			refusalBaseline.current = { key, openedAt: Date.now(), through: 0 };
			setPlanRefusal(undefined);
		}
		const baseline = refusalBaseline.current;
		// Events cached from an earlier opening are history too, until refetched.
		if (eventsQuery.dataUpdatedAt < baseline.openedAt) return;
		const refusals = snapshot.items.filter((item) => planRefusalCode(item));
		if (!baseline.seen) {
			// Stream writes also advance dataUpdatedAt. Wait for opening history
			// to finish before deciding which failures were already present.
			if (!eventsQuery.isSuccess || eventsQuery.fetchStatus !== "idle") return;
			baseline.seen = new Set(refusals.map((item) => item.id));
			baseline.through = eventsQuery.data?.at(-1)?.sequence ?? 0;
			return;
		}
		// Older pages can add failed tools after opening. Only an activity
		// updated beyond the last observed event can report a new refusal.
		const updated = new Set<string>();
		for (const event of eventsQuery.data ?? []) {
			if (event.sequence <= baseline.through || event.type !== "chat.activity") continue;
			const activity = eventPayload(event).activity;
			if (activity && typeof activity === "object" && "id" in activity) updated.add(`cloud-activity-${eventTurnID(event)}:${activity.id}`);
		}
		baseline.through = Math.max(baseline.through, eventsQuery.data?.at(-1)?.sequence ?? 0);
		let code: string | undefined;
		for (const item of refusals) {
			if (baseline.seen.has(item.id) || !updated.has(item.id)) continue;
			const refusal = planRefusalCode(item);
			if (!refusal) continue;
			baseline.seen.add(item.id);
			code ??= refusal;
			if (!cloud?.shared) reportPlanRefusal(refusal, false, "chat");
		}
		if (!code) return;
		setPlanRefusal({ key, code });
	}, [cloud?.shared, eventsQuery.data, eventsQuery.dataUpdatedAt, eventsQuery.fetchStatus, eventsQuery.isSuccess, refusalKey, snapshot]);
	const openingEchos = useMemo(
		() => opening && !chatHasHumanMessage && !openingBehindSends
			? [{ clientMessageId: opening.clientMessageId, text: opening.text, createdAt: opening.createdAt, opening: true as const }]
			: undefined,
		[chatHasHumanMessage, opening, openingBehindSends],
	);
	const openingSettled = snapshot.turns.some((turn) => turn.state !== "running" && turn.state !== "queued");
	useEffect(() => {
		if (opening && chatHasHumanMessage && openingSettled && cloud?.orgId) forgetCloudOpening(queryClient, cloud.orgId, session.id);
	}, [chatHasHumanMessage, cloud?.orgId, opening, openingSettled, queryClient, session.id]);
	const heldQueueNotice = agentStartBlocked && openingSettled && !rerunning ? workspaceFailure : undefined;
	const heldQueueKey = heldQueueNotice ? `${failureKey}:${retryFailures}` : undefined;
	const [dismissedHeldQueueKey, setDismissedHeldQueueKey] = useState<string>();
	const showHeldQueueNotice = Boolean(heldQueueNotice && heldQueueKey !== dismissedHeldQueueKey);
	const chatSession = useMemo<WorkspaceSession>(() => {
		const startup = cloudStartupChecklist(session, eventsQuery.data ?? [], heldQueueNotice ? undefined : workspaceFailure, rerunning);
		return startup ? { ...session, ...startup } : session;
	}, [eventsQuery.data, heldQueueNotice, rerunning, session, workspaceFailure]);
	const activeTurn = snapshot.turns.find((turn) => turn.state === "running");
	// The running turn a worker took: the only one Stop or a steer acts on. A
	// message shown as running that no worker has taken yet (unclaimed) is still
	// queued on the control plane, and cancelling it would withdraw it.
	const workerTurn = activeTurn && !activeTurn.unclaimed ? activeTurn : undefined;
	const canSteer = workerTurn && collaboration?.steer !== "none" && (!chosenSwitch || pendingSwitch) && !switchingSend && !agentUnsettled && snapshot.capabilities?.includes("steer");
	// A long turn's prompt can be above the loaded history: who sent it is read on its own.
	const firstLoaded = history?.hasOlder ? eventsQuery.data?.[0]?.sequence : undefined;
	const authorlessTurns = collaboration && !directsEveryTurn && firstLoaded !== undefined
		? [activeTurn?.id, ...snapshot.items.map((item) => item.kind === "activity" && item.status === "pending" ? item.detail?.askedInTurnId : undefined)]
			.filter((turnId, index, all): turnId is string => Boolean(turnId) && all.indexOf(turnId) === index && !eventsQuery.data?.some((event) => event.type === "chat.user_message" && eventTurnID(event) === turnId))
		: [];
	// One lookup per turn, so what is known of one outlasts changes to the others.
	const earlierOwnTurns = useQueries({
		queries: authorlessTurns.map((turnId) => ({
			queryKey: ["cloud-turn-author", cloud?.orgId ?? "", session.id, turnId],
			enabled: Boolean(cloud && ready),
			staleTime: Infinity,
			queryFn: async ({ signal }: { signal: AbortSignal }) => {
				for (let before = firstLoaded; before !== undefined;) {
					const page = await client.listChatEvents(cloud!.orgId, session.id, { before, limit: 100, types: ["chat.user_message"] }, { signal });
					const prompt = page.events.find((event) => event.type === "chat.user_message" && eventTurnID(event) === turnId);
					if (prompt) return { turnId, author: eventPayload(prompt).authorUserId };
					const older: number | undefined = page.hasOlder ? page.nextBefore ?? page.events[0]?.sequence : undefined;
					before = older !== undefined && older < before ? older : undefined;
				}
				return { turnId, author: undefined };
			},
		})),
		combine: useCallback((turns: { data?: { turnId: string; author: unknown } }[]) => turns.flatMap(({ data }) => data && me && data.author === me ? [data.turnId] : []), [me]),
	});
	const directsTurn = useCallback((turnId: string | undefined) => directsEveryTurn || Boolean(turnId && (ownTurns.has(turnId) || earlierOwnTurns.includes(turnId))), [directsEveryTurn, earlierOwnTurns, ownTurns]);
	const directsRequest = useCallback((request: ConversationActivity) => directsTurn(request.turnId ?? request.detail?.askedInTurnId), [directsTurn]);
	const waitingInChat = Boolean(collaboration) && (together.metOthers || snapshot.turns.some((turn) => turn.state === "queued" && !ownTurns.has(turn.id)));
	const request = collaboration && activeTurn
		? snapshot.items.findLast((item): item is ConversationActivity => item.kind === "activity" && (item.activityKind === "approval" || item.activityKind === "user_input") && item.status === "pending" && (item.turnId ?? item.detail?.askedInTurnId) === activeTurn.id)
		: undefined;
	const waitingFor = request && !directsRequest(request) ? answererNames(snapshot.items, activeTurn?.id, together.people, cloud?.createdByUserId) : undefined;
	const sharedStrip = collaboration ? { people: together.people, collaboration, canWrite: !readOnly, waitingFor } : undefined;
	const sharedNotice = sharedStrip
		? sharedComposerStripShows(sharedStrip) && myRole !== undefined && session.isTerminated !== true ? (
			<SharedComposerStrip
				{...sharedStrip}
				writing={together.draft.writing}
				hidden={together.draft.hidden}
				onHiddenChange={together.draft.setHidden}
				lookingAt={together.lookingAt?.userId}
				onLookAt={together.lookAt}
				asking={together.asking}
				onAskToWrite={together.askToWrite}
				decidingId={together.decidingId}
				onDecide={together.decide}
				error={together.error}
			/>
		) : null
		: live && sharedComposerNoticeShows(live, lease, me) ? <SharedComposerNotice live={live} lease={lease} userId={me} /> : null;
	// A palette chat hit opens here scrolled to its message. A reply hit names
	// the reply by its first event, which is the reply's own sequence.
	const snapshotRef = useRef(snapshot);
	snapshotRef.current = snapshot;
	// This surface stays mounted from session to session, so the target is kept
	// for the session it names and dropped once the chat applied it.
	const annotationNavigation = useChatNavigationRequest<{ id: string; text: string; messageId?: string }>(session.id);
	const navigateToMessage = annotationNavigation.navigate;
	const focusMessage = useCallback((target: ChatMessageFocusTarget) => {
		const replySequence = /^cloud-search-.+-(\d+)$/.exec(target.messageId)?.[1];
		const reply = replySequence === undefined ? undefined
			: snapshotRef.current.items.find((item) => item.kind === "message" && item.role === "assistant" && item.sequence === Number(replySequence));
		navigateToMessage({ id: target.id, text: target.text, messageId: reply?.id ?? target.messageId });
	}, [navigateToMessage]);
	useChatMessageFocus(sessionUiKey(session.id), undefined, eventsQuery.isSuccess, focusMessage);
	// A message the control plane accepted whose event this chat has not read yet.
	// Its turn is not in the snapshot until then, but a next message would wait
	// behind it all the same. A refused send records nothing, and another
	// session's send is not this chat's.
	const acceptedSequence = acceptedThrough[session.id];
	const sendAwaitingTurn = acceptedSequence !== undefined &&
		(eventsQuery.data?.at(-1)?.sequence ?? 0) < acceptedSequence;
	// A next-message suggestion once a turn settles, as a local chat offers, only
	// while this person can send and the chat is in front.
	const promptSuggestion = useCloudPromptSuggestion(session, snapshot,
		chatInFront && !send.isPending && !sendAwaitingTurn && !activeTurn && !startFailed && !readOnly && !lease.locked && !newWorkDisabled && !controllerTransitioning);
	const queuedTurnCount = snapshot.turns.filter((turn) => turn.state === "queued").length;
	const [stoppedTurnId, setStoppedTurnId] = useState<string>();
	const openPullRequestLink = usePullRequestLinkOpen(session);
	const interrupt = useMutation({
		mutationFn: async () => {
			if (!cloud || !workerTurn) return;
			const held = heldSequence(session.id);
			try {
				await client.cancelTurn(cloud.orgId, session.id, workerTurn.id);
			} catch (error) {
				// The turn ended before the Stop landed: that answers the Stop.
				if (!cloudTurnEnded(error)) throw error;
				markTurnEnded(session.id, workerTurn.id, held);
			}
		},
		onSettled: () => void invalidate(),
	});
	// The turn its agent's usage limit holds: Resume runs it again now, and
	// auto-resume runs it at the reset. Both answer with the hold as it is now,
	// which the session's next read carries.
	const refreshHeldLimit = () => {
		void queryClient.invalidateQueries({ queryKey: cloud?.shared ? sharedCloudWorkspacesQueryKey : cloudSessionsQueryKey });
		void queryClient.invalidateQueries({ queryKey: ["cloud-session"] });
		void invalidate();
	};
	// With another agent picked, the session switches to it first. Nothing is sent with the
	// switch: the held turn itself runs there, so one that fails leaves it held, to resume later.
	const resumeHeldLimit = useMutation({
		mutationFn: async ({ turnId, pick, settings }: { turnId: string; pick?: PendingAgentSwitch; settings?: CloudTurnSettings; on?: string }) => {
			if (!cloud) throw new AoError("CLOUD_SESSION_UNAVAILABLE", "Cloud session context is unavailable.");
			if (pick) {
				await startPickedSwitch(pick);
			} else if (settings) {
				// The control plane runs the turn on the model it has for the session, which an earlier save may not have reached.
				await shareSettings.mutateAsync(settings);
			}
			return client.resumeSessionAgentUsageLimit(cloud.orgId, session.id, turnId);
		},
		onSettled: refreshHeldLimit,
	});
	const heldLimitAutoResume = useMutation({
		mutationFn: async ({ turnId, enabled }: { turnId: string; enabled: boolean }) => {
			if (!cloud) throw new AoError("CLOUD_SESSION_UNAVAILABLE", "Cloud session context is unavailable.");
			return client.setSessionAgentUsageLimitAutoResume(cloud.orgId, session.id, turnId, enabled);
		},
		onSettled: refreshHeldLimit,
	});
	const heldLimit = session.cloud?.agentUsageLimit;
	const heldModel = useMemo(() => heldLimit ? turnModel(log.events, heldLimit.turnId) : undefined, [heldLimit, log.events]);
	const movedModel = settings.model && (heldModel ? !sameCloudModel(listedModels, heldModel, settings.model)
		: handPickedModel.current?.key === settingsKey && handPickedModel.current.model === settings.model);
	const pickedModel = live?.canConfigure && movedModel ? settings.model : undefined;
	const resumingHeld = resumeHeldLimit.isPending && resumeHeldLimit.variables.turnId === heldLimit?.turnId;
	const resumeOn = resumingHeld ? resumeHeldLimit.variables.on
		: pendingSwitch ? agentLabel(pendingSwitch.harness)
			: pickedModel ? cloudCatalogModel(listedModels, pickedModel)?.displayName ?? pickedModel : undefined;
	const resumeHeld = (turnId: string) => {
		setSwitchError(undefined);
		// Also when the pick is the held turn's own model: another may be what was saved last.
		return resumeHeldLimit.mutateAsync({ turnId, pick: chosenSwitch, on: resumeOn,
			settings: live?.canConfigure && settings.model ? settings : undefined });
	};
	const heldLimitControl: ChatRetryControl | undefined = heldLimit && !readOnly && session.isTerminated !== true ? {
		retry: resumeHeld,
		// The control plane runs the held turn ahead of the messages queued behind it.
		resumeOnPick: resumeHeld,
		resumeOn,
		pending: resumingHeld,
		error: resumeHeldLimit.error ? apiErrorMessage(resumeHeldLimit.error) : undefined,
		turnId: resumeHeldLimit.variables?.turnId,
		setAutoResume: (turnId, enabled) => heldLimitAutoResume.mutateAsync({ turnId, enabled }),
		autoResumePending: heldLimitAutoResume.isPending,
		autoResumeError: heldLimitAutoResume.error ? apiErrorMessage(heldLimitAutoResume.error) : undefined,
		autoResumeTurnId: heldLimitAutoResume.variables?.turnId,
	} : undefined;
	const decide = useMutation({
		mutationFn: async ({ requestId, decisionId }: { requestId: string; decisionId: string; key: string; leavesPlanFor?: ApprovalMode }) => {
			if (!cloud) throw new Error("Cloud session context is unavailable.");
			await client.decideChatApproval(cloud.orgId, session.id, requestId, decisionId);
		},
		// An approved plan ends Plan mode, as it does in local Chat: the agent
		// carries on in the mode it was approved with, and so do later turns.
		onSuccess: (_, { key, leavesPlanFor }) => {
			if (!leavesPlanFor || settingsRef.current.key !== key) return;
			const current = settingsRef.current.settings;
			updateSettings({
				...current,
				executionMode: "agent",
				approvalMode: sessionApprovalModes.includes(leavesPlanFor) ? leavesPlanFor : current.approvalMode,
			});
		},
		onSettled: () => void invalidate(),
	});
	const steer = useMutation({
		mutationFn: async ({ text, clientMessageId, mentions }: { text: string; clientMessageId?: string; mentions?: ComposerMention[] }) => {
			if (!cloud || !workerTurn) return { status: "not-accepted" as const, reason: "There is no active turn." };
			const key = clientMessageId ?? crypto.randomUUID();
			const composerEpoch = leaseRef.current.epoch;
			const held = heldSequence(session.id);
			showSend({ clientMessageId: key, kind: "steer", payload: { turnId: workerTurn.id, text, ...(mentions?.length ? { mentions } : {}) } });
			let accepted;
			try {
				accepted = await client.steerTurn(cloud.orgId, session.id, workerTurn.id, {
					text,
					...(composerEpoch !== undefined ? { composerEpoch } : {}),
					...(mentions?.length ? { mentions: mentions.map(mentionToken) } : {}),
				}, { idempotencyKey: key });
			} catch (error) {
				settleSend(cloud.orgId, session.id, key, { unanswered: true });
				// Nothing was delivered: the chat sends the text as a new message.
				if (cloudTurnEnded(error)) {
					markTurnEnded(session.id, workerTurn.id, held);
					return { status: "not-accepted" as const, reason: "chat.draft.steerTurnEnded", code: "TURN_FINISHED" };
				}
				const reason = refusedSendReason(mentionRefusedError(error, Boolean(mentions?.length)));
				if (reason !== undefined) return { status: "not-accepted" as const, reason };
				throw error;
			}
			leaseRef.current.sent();
			// Guidance that tags people started an aside: it opens beside the conversation.
			const steerAside = asideIdOf(accepted.event);
			if (steerAside) openAside(session.id, steerAside);
			settleSend(cloud.orgId, session.id, key, { sequence: accepted.event.sequence });
			return { status: "accepted" as const, pending: true as const };
		},
		onSettled: () => void invalidate(),
	});
	// A queued message steered into the running turn (the queue's Steer). The
	// control plane records the request and its outcome on the queued turn's
	// events, so the chat reads them back after a remount: the message shows as
	// steering until the agent takes it, and back in the queue, with the reason,
	// when it does not. Without queued-steer the queue offers no Steer: a
	// control plane that cannot record it would leave the message queued.
	const queuedSteerOffered = offering.features.includes(QUEUED_STEER_FEATURE) && !readOnly && session.isTerminated !== true;
	const continueOffered = offering.features.includes(TURN_CONTINUE_FEATURE) && !readOnly && session.isTerminated !== true;
	// One id per stopped turn until the control plane answers, so a click after an unanswered Continue cannot send it twice.
	const continueIntent = useRef<{ turnId: string; clientMessageId: string; sequence: number }>(undefined);
	// A continuation in history, even one deleted since (a single read can hold both), settles a Continue whose answer was lost.
	const latestContinuation = useMemo(() => (eventsQuery.data ?? []).findLast((event) =>
		event.type === "chat.user_message" && eventPayload(event).continuation === true)?.sequence ?? 0, [eventsQuery.data]);
	const awaitingOwnEvent = log.events !== (eventsQuery.data ?? fallbackEvents);
	useEffect(() => {
		const intent = continueIntent.current;
		if (!intent) return;
		if (latestContinuation > intent.sequence || (!awaitingOwnEvent && !snapshot.continueTurnId && snapshot.latestSequence > intent.sequence)) continueIntent.current = undefined;
	}, [awaitingOwnEvent, latestContinuation, snapshot.continueTurnId, snapshot.latestSequence]);
	// The lease each steer with files was sent with: that send hands it to the next in line.
	const steerSendEpochs = useRef(new Map<string, number>());
	const steerQueued = useMutation({
		mutationFn: async (turnId: string) => {
			if (!cloud) throw new Error("Cloud session context is unavailable.");
			const composerEpoch = leaseRef.current.epoch ?? steerSendEpochs.current.get(turnId);
			steerSendEpochs.current.delete(turnId);
			const key = crypto.randomUUID();
			if (workerTurn) showSend({ clientMessageId: key, kind: "steer", payload: { turnId: workerTurn.id, queuedTurnId: turnId } });
			settleSend(cloud.orgId, session.id, log.sentIds.get(turnId), { steerInto: undefined });
			let after: number;
			try {
				const accepted = await client.steerQueuedMessage(cloud.orgId, session.id, turnId,
					composerEpoch !== undefined ? { composerEpoch } : {}, { idempotencyKey: key });
				after = accepted.event.sequence;
				settleSend(cloud.orgId, session.id, key, { sequence: after });
			} catch (error) {
				settleSend(cloud.orgId, session.id, key);
				throw queuedSteerRefusal(error);
			}
			leaseRef.current.sent();
			const deadline = Date.now() + QUEUED_STEER_STALE_MS;
			while (Date.now() < deadline) {
				let page: Awaited<ReturnType<typeof client.listChatEvents>>;
				try {
					page = await client.listChatEvents(cloud.orgId, session.id, { after, limit: 100 });
				} catch {
					// The steer is recorded; its outcome reaches the chat's events
					// once the connection is back. Ask again.
					await new Promise((resolve) => setTimeout(resolve, 1000));
					continue;
				}
				for (const event of page.events) {
					if (eventPayload(event).queuedTurnId !== turnId) continue;
					if (event.type === "chat.turn_steered") return;
					// Deleted while it was being steered: the delete says how it ended.
					if (event.type === "chat.turn_steer_failed" && eventPayload(event).deleteRequested === true) return;
					if (event.type === "chat.turn_steer_failed") throw new Error(cloudQueuedSteerErrors([event])[turnId]);
				}
				after = page.nextAfter > after ? page.nextAfter : after;
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
			throw new Error(couldNotSteer("the agent did not answer in time"));
		},
		onSettled: () => void invalidate(),
	});
	const queuedSteerErrors = useMemo(() => cloudQueuedSteerErrors(log.events, steerNow), [log.events, steerNow]);
	const steeringQueuedTurnIds = useMemo(() => cloudSteeringQueuedTurns(log.events, steerNow), [log.events, steerNow]);
	const readSteerOutcomes = useMemo(() => {
		const answered = new Set(sends.filter((sent) => sent.sequence !== undefined).map((sent) => sent.clientMessageId));
		return cloudSteerOutcomes(log.events.filter((event) => Number.isInteger(event.sequence) || answered.has(String(eventPayload(event).clientMessageId))), steerNow);
	}, [log.events, sends, steerNow]);
	const steerOutcomesRef = useRef(readSteerOutcomes);
	if (!sameOutcomes(steerOutcomesRef.current, readSteerOutcomes)) steerOutcomesRef.current = readSteerOutcomes;
	const steerOutcomes = steerOutcomesRef.current;
	const sentMessageIds = useMemo(() => new Set(sends.filter((sent) => !sent.unanswered).map((sent) => sent.clientMessageId)), [sends]);
	const prepareSend = (clientMessageId: string, preview: PreparedSend) => {
		if (/^\/btw(?:\s|$)/i.test(preview.text)) return undefined;
		const attachments = preview.files.map((file) => ({ id: `local-${file.id}`, fileName: file.name, contentType: file.mimeType, size: file.bytes ?? 0 }));
		rememberSentAttachments(preview.files.map((file, index) => ({
			path: cloudAttachmentReference(attachments[index]), mimeType: file.mimeType, bytes: file.bytes ?? 0, file: file.file, data: file.data,
		})));
		showSend({
			clientMessageId, kind: "message",
			...(pendingSwitch && !preview.steer ? { agentSwitch: { pick: pendingSwitch, sourceHarness: session.provider, sourceModel: shownSettings.model } } : {}),
			...(preview.steer ? { steerInto: workerTurn?.id } : {}),
			payload: {
				...cloudMessageBody(preview.text, { text: preview.text, content: cloudAnnotationContent(preview.excerpts, preview.fileReferences) }),
				attachments,
				...(preview.mentions?.length ? { mentions: preview.mentions } : {}),
			},
		});
		return () => settleSend(cloud?.orgId, session.id, clientMessageId);
	};
	const planOptions: ChatConfigOption[] | undefined =
		session.provider === "claude-code" && modelsQuery.data?.modes?.includes("plan")
			? [{
				id: "mode", name: "Mode", category: "mode", type: "select",
				currentValue: cloud?.permissionMode === "read-only" || settings.executionMode === "plan" ? "plan" : "agent",
				choices: [
					...(cloud?.permissionMode === "read-only" || !modelsQuery.data.modes.includes("default")
						? [] : [{ value: "agent", name: "Agent" }]),
					{ value: "plan", name: "Plan" },
				],
			}]
			: undefined;
	// A session deleted under this view says so in its own words, which say how
	// to recover. A worker that is not connected is not an error: the catalog
	// loads once one is.
	const deletedError = modelsQuery.error instanceof CloudCpError && modelsQuery.error.code === "SESSION_TERMINATED"
		? modelsQuery.error
		: workerConnected ? undefined : wakeError;
	const modelsError = deletedError
		? deletedError.message
		// An error kept from an earlier worker is not this one's.
		: workerConnected && modelsQuery.error instanceof Error && !isWorkerUnavailable(modelsQuery.error)
			? `Model choices unavailable: ${modelsQuery.error.message}`
			: switchingSend ? undefined : pickProblem;
	// Claude's model and effort as provider options, the shape local Claude Chat gets from its agent.
	// Effort levels are named as the local chat and New Task name them ("Extra high" for xhigh).
	const claudeOptions: ChatConfigOption[] = session.provider === "claude-code" && listedModels.length > 0 ? [
		{ id: "model", name: "Model", category: "model", type: "select", currentValue: selectedModel?.id, choices: [
			...(unavailablePick ? [{ value: unavailablePick, name: unavailablePick, unavailableReason: unavailablePickReason }] : []),
			...(unnamedPick ? [{ value: unnamedPick, name: unnamedPick }] : []),
			...listedModels.map((model) => ({ value: model.id, name: model.displayName, description: model.description })),
		] },
		...(selectedModel?.efforts?.length
			? [{ id: "effort", name: "Effort", category: "thought_level", type: "select" as const, currentValue: shownSettings.reasoningEffort ?? selectedModel.defaultEffort, choices: selectedModel.efforts.map((value) => ({ value, name: formatEffortLabel(value, appI18n.t) })) }]
			: []),
		...(selectedModel?.supportsFast
			? [{ id: "fast", name: "Fast mode", category: "model_config", type: "boolean" as const, currentBoolean: Boolean(shownSettings.fastMode), choices: [] }]
			: []),
	] : [];
	const providerOptions = [...(planOptions ?? []), ...claudeOptions];
	const requestWorkspaceFileOpen = useUiStore((state) => state.requestWorkspaceFileOpen);
	const openArtifactFromChat = useCallback((path: string) => {
		if (cloudOrgId && !artifactAtPath(session.artifactFiles, path)) {
			void retryCloudArtifactFiles(queryClient, baseUrl, cloudOrgId, session.id, cloud?.shared);
		}
		if (onOpenArtifact) onOpenArtifact({ path });
		else requestWorkspaceFileOpen(session.id, path, undefined, "artifact");
	}, [baseUrl, cloud?.shared, cloudOrgId, onOpenArtifact, queryClient, requestWorkspaceFileOpen, session.artifactFiles, session.id]);
	// A file link in the transcript opens the file it names in the workspace, as
	// the same file from the Files tab does (one tab for both). A file the agent
	// wrote to this session's artifact directory opens in Artifacts instead, since
	// the file view cannot read outside the checkout (HTTP 422). Artifacts shows
	// it once the session lists it, so one written moments ago opens too; the list
	// is read again now rather than at its next poll.
	const openFileFromChat = useCallback((path: string) => {
		if (!onOpenFile && !onOpenArtifact) return;
		const artifact = sessionArtifactPath(path, session.id);
		if (artifact) return openArtifactFromChat(artifact);
		if (!onOpenFile) return;
		if (!path.startsWith("/") || !cloud) {
			onOpenFile(path);
			return;
		}
		void cloudWorkspaceFilePath(path, async (query) =>
			(await client.searchWorkspaceReview(cloud.orgId, session.id, { query, limit: 100 })).results.map((result) => result.path),
		).then((relative) => onOpenFile(relative ?? path));
	}, [client, cloud, onOpenArtifact, onOpenFile, openArtifactFromChat, session.id]);
	const openChatSessionLink = useCallback((url: string, options?: SessionOpenOptions) => {
		const target = parseArtifactLink(url);
		if (onOpenArtifact && target?.sessionId === session.id && target.projectId === session.workspaceId) {
			openArtifactFromChat(target.path);
			return;
		}
		openSessionLink(url, options);
	}, [onOpenArtifact, openArtifactFromChat, openSessionLink, session.id, session.workspaceId]);
	// "@" offers the workspace's files as a local chat does. A Cloud workspace is
	// searched rather than listed, so what follows "@" is asked of the worker
	// (shortly after typing stops). An empty query lists the folder the `@` menu
	// has open, its top level at first, folders included so the menu can open them.
	type FileQuery = { query: string; folder?: string };
	const [fileQuery, setFileQuery] = useState<FileQuery>();
	const [debouncedFileQuery, setDebouncedFileQuery] = useState<FileQuery>();
	const onFileQuery = useCallback((query: string, folder?: string) => setFileQuery({ query, folder }), []);
	useEffect(() => {
		if (fileQuery === undefined) return;
		const timer = window.setTimeout(() => setDebouncedFileQuery({ query: fileQuery.query.trim(), folder: fileQuery.folder }), fileQuery.query ? 150 : 0);
		return () => window.clearTimeout(timer);
	}, [fileQuery]);
	const listedFolder = debouncedFileQuery?.query ? undefined : debouncedFileQuery?.folder || undefined;
	const filesQuery = useQuery<ComposerFileList>({
		queryKey: ["cloud-composer-files", cloud?.orgId ?? "", session.id, debouncedFileQuery?.query ?? "", ...(listedFolder ? [listedFolder] : [])],
		// A worker still preparing its workspace is not asked (useCloudWorkspaceReady),
		// and a "still starting" answer is asked again after the session's
		// backoff, so the list shows what it had rather than an error.
		enabled: Boolean(cloud && ready && workspaceReady && session.isTerminated !== true && debouncedFileQuery !== undefined),
		staleTime: COMPOSER_FILES_STALE_MS,
		...cloudWorkerReadRetry(cloud?.orgId ?? "", session.id, () => false),
		placeholderData: (previous) => previous,
		queryFn: async ({ signal }) => {
			const query = debouncedFileQuery?.query ?? "";
			if (!query) {
				const folder = listedFolder ?? "";
				const tree = await cloudWorkerRequest(cloud!.orgId, session.id, () => client.getWorkspaceReviewTree(cloud!.orgId, session.id, folder ? folder.replace(/\/$/, "") : undefined, { signal }));
				// A folder ends in a slash, as the menu's folder rows do.
				return {
					paths: tree.entries.map((entry) => {
						const path = folder && !entry.path.startsWith(folder) ? `${folder}${entry.path}` : entry.path;
						return entry.type === "dir" ? `${path.replace(/\/$/, "")}/` : path;
					}),
					truncated: tree.truncated,
				};
			}
			for (let length = query.length - 1; length > 0; length--) {
				const key = ["cloud-composer-files", cloud?.orgId ?? "", session.id, query.slice(0, length)];
				const narrowed = narrowComposerFiles(queryClient.getQueryData<ComposerFileList>(key), query, COMPOSER_FILES_STALE_MS);
				if (narrowed) return narrowed;
			}
			return cloudWorkerRequest(cloud!.orgId, session.id, () => searchComposerFiles(client, cloud!.orgId, session.id, query, signal));
		},
	});
	// The composer's agent and model picker, with the agent's mark, as a local
	// chat has. Where the control plane can switch the session's agent, choosing
	// another one records the choice and the next message switches to it, as a
	// local chat does; otherwise the picker offers only the session's models.
	// Its models are Cloud's for the account (cloudOrgId), as every Cloud picker's are.
	// The account the session runs on sits in the picker's bottom row, as a local chat's does.
	const account = readOnly || newWorkDisabled || accountSwitch.loading ? undefined : accountSwitch.choice;
	const agentSwitch = useMemo<AgentSwitchProps>(() => ({
		projectId: session.workspaceId,
		cloudOrgId: cloud?.orgId,
		agents: agentSwitchAllowed ? cloudSwitch.agents : [{ id: session.provider, label: agentLabel(session.provider) }],
		pending: displayedSwitch && targetApproval ? { ...displayedSwitch, approvalMode: targetApproval } : displayedSwitch,
		chatPermissionMode: targetAgent ? defaultApprovalMode(targetAgent, targetModes, cloud?.permissionMode) : undefined,
		onPendingChange: agentSwitchAllowed ? setChosenSwitch : () => undefined,
		// Switching is refused while the agent is working or a switch runs.
		disabled: !agentSwitchAllowed || Boolean(activeTurn) || switching || cloudSwitch.switching,
		harnessView: "cloud",
		pendingPermissionModes: targetModes,
		account,
	}), [account, activeTurn, agentSwitchAllowed, cloud?.orgId, cloudSwitch.agents, cloudSwitch.switching, displayedSwitch, setChosenSwitch, switching, session.provider, session.workspaceId, targetAgent, targetApproval, targetModes, cloud?.permissionMode]);
	const pickerModels = useMemo(() => [
		...listedModels,
		...(fallbackCatalog ? unavailableCloudModels(session.provider, fallbackCatalog) : [])
			.filter((model) => !listedModels.some((listed) => listed.id === model.id))
			.map(({ id, label, unavailableReason }) => ({ id, displayName: label, default: false, unavailableReason })),
		...(unavailablePick && !(fallbackCatalog?.unavailableModels ?? []).some((model) => model.id === unavailablePick)
			? [{ id: unavailablePick, displayName: unavailablePick, default: false, unavailableReason: unavailablePickReason }] : []),
		...(unnamedPick && !(fallbackCatalog?.unavailableModels ?? []).some((model) => model.id === unnamedPick)
			? [{ id: unnamedPick, displayName: unnamedPick, default: false }] : []),
	], [fallbackCatalog, listedModels, session.provider, unavailablePick, unavailablePickReason, unnamedPick]);
	// The worker runs its own Claude Code, so this computer's CLI version gates nothing here.
	const { models, configOptions } = useChatModelChoices(session.provider, pickerModels, providerOptions.length ? providerOptions : undefined, shownSettings.model, undefined, true, false);
	const reportSubagents = useCallback(
		(available: boolean) => useUiStore.getState().setSubagentsAvailable(sessionUiKey(session.id), available),
		[session.id],
	);
	const subagentPanel = useMemo(
		() => subagentContainer === undefined || !onRevealSubagents
			? undefined
			: { container: subagentContainer, reveal: onRevealSubagents, onAvailableChange: reportSubagents, models },
		[models, onRevealSubagents, reportSubagents, subagentContainer],
	);
	const subagentSource = useCloudSubagents(client, session, Boolean(cloud && ready), readOnly, toSnapshot);
	useCloudSubagentStarts(session, snapshot.items);
	// Side chats: a person's own conversations with a second copy of the agent,
	// run in this session's sandbox and kept by the control plane.
	const sideAvailable = useSideChatsAvailable(session) && Boolean(cloud && ready) && !readOnly;
	const sideEnabled = sideAvailable && sideChatsHosted;
	const sideSnapshotRef = useRef(snapshot);
	sideSnapshotRef.current = snapshot;
	const btwExtras = useRef(new Map<string, { attachmentIds: string[]; fileReferences: ChatFileReference[] }>());
	// Holds the kept side chats while this session shows, and for an hour after, as its events are.
	useQuery({
		queryKey: cloudSideChatsKey(cloud?.orgId ?? "", session.id),
		queryFn: () => cloudSideChatsHeld(queryClient, cloud?.orgId ?? "", session.id),
		enabled: false,
		staleTime: Infinity,
		gcTime: CHAT_EVENTS_CACHE_MS,
		notifyOnChangeProps: [],
	});
	const sideBackend = useMemo(() => cloud ? cloudSideChatBackend({
		held: (sessionId) => cloudSideChatsHeld(queryClient, cloud.orgId, sessionId),
		client, orgId: cloud.orgId, storage: typeof window === "undefined" ? undefined : window.localStorage,
		toMessage: (request: SideChatSendRequest) => {
			const extra = btwExtras.current.get(request.clientMessageId);
			const excerpts = (request.references ?? []) as ChatDraftExcerptReference[];
			const fileReferences = extra?.fileReferences ?? [];
			const attachmentIds = [...(request.resources ?? []).flatMap((resource) => cloudAttachmentIdOf(resource.uri) ?? []), ...(extra?.attachmentIds ?? [])];
			const numbered = excerpts.some((ref) => ref.snapshot?.referenceFormat === "numbered-v1") || fileReferences.some((ref) => ref.referenceFormat === "numbered-v1");
			const body = request.text;
			const agentText = numbered
				? body + formatNumberedAnnotations(excerpts, fileReferences)
				: formatCapturedFileReferences(body, fileReferences) + (excerpts.length ? cloudExcerptText(excerpts, sideSnapshotRef.current) : "");
			const content = cloudAnnotationContent(excerpts, fileReferences);
			return {
				text: body === "" ? agentText.replace(/^\s+/, "") : agentText,
				...(content.length ? { displayText: body, content } : {}),
				...(attachmentIds.length ? { attachmentIds } : {}),
			};
		},
	}) : undefined, [client, cloud?.orgId, queryClient]);
	// A side composer's files go to the session's attachments, as the main composer's do.
	const stageSideAttachments = useCallback(async (items: OutgoingAttachment[]) => {
		if (!attachmentSource || !cloudAttachments) throw new AoError("CLOUD_SIDE_CHAT_UNAVAILABLE", appI18n.t("sideChat.sideChatIsUnavailable"));
		return Promise.all(items.map(async (item) => {
			const name = item.name || "attachment";
			const size = item.file && !item.data ? item.file.size : Math.floor(item.data.length * 3 / 4);
			if (size > cloudAttachments.maxBytes) throw new AoError("CLOUD_ATTACHMENT_TOO_LARGE", `${name} is larger than a Cloud chat file may be.`);
			const file = item.file && !item.data ? { name, bytes: new Uint8Array(await item.file.arrayBuffer()) } : { name, data: item.data };
			return cloudAttachmentReference(await uploadCloudAttachment(attachmentSource.baseUrl, attachmentSource.orgId, attachmentSource.sessionId, file));
		}));
	}, [attachmentSource, cloudAttachments]);
	const sideUiSessionId = sessionUiKey(session.id);
	const sidebarShowsSideChat = useUiStore((state) =>
		inspectorIsOpen(state.inspectorSessions, sideUiSessionId) && state.inspectorSessions[sideUiSessionId]?.view === "sideChat");
	const { open: dockedTabs, active: activeDockedTab } = usePRTabs(sideUiSessionId);
	const sideChatTab = panelTabId("sideChat");
	const mainViewVisible = useMainViewVisible();
	const sideChatShown = mainViewVisible && !filesMaximized && (dockedTabs.includes(sideChatTab) ? activeDockedTab === sideChatTab : sidebarShowsSideChat);
	const sideComposerOptions = useMemo(() => ({
		filePaths: filesQuery.data?.paths,
		onFileQuery: (query: string | undefined) => setFileQuery(query === undefined ? undefined : { query }),
		pasteAsFiles: true,
		harness: session.provider,
		agentSwitch: {
			projectId: session.workspaceId,
			cloudOrgId: cloud?.orgId,
			agents: [{ id: session.provider, label: agentLabel(session.provider) }],
			onPendingChange: () => undefined,
			disabled: true,
			sideChat: true,
			harnessView: "cloud" as const,
		},
		configOptions,
	}), [cloud?.orgId, configOptions, filesQuery.data?.paths, session.provider, session.workspaceId]);
	const sideChats = useIndependentSideChats(
		session.id, models, [], stageSideAttachments, false, Boolean(sideEnabled && sideBackend),
		(annotation) => {
			onSelectChat?.();
			navigateToMessage({ ...annotation, id: crypto.randomUUID() });
		},
		undefined,
		Boolean(sideEnabled && sideBackend),
		undefined,
		sideBackend,
		sideComposerOptions,
		shownSettings,
		sideChatShown,
		onSideChatTabsChange,
		Boolean(sideChatContainer && !sideChatContainer.closest('[data-tab-dock-body="sidebar"]')),
	);
	const { attachToSide, openSideInspector, panel: sideChatPanel, working: sideWork } = useSideChatSurface(
		sideUiSessionId, session.id, sideChats, {
			container: sideChatContainer, onTabsChange: onSideChatTabsChange, onStateChange: onSideChatsChange,
			unavailable: !sideEnabled || !sideBackend,
		},
	);
	useEffect(() => {
		onConversationWorkChange?.({
			controllerBusy: snapshot.controller.state === "busy" || sideWork,
			hasRunningTurn: Boolean(activeTurn) || sideWork,
			queuedTurnCount,
		});
	}, [activeTurn, onConversationWorkChange, queuedTurnCount, snapshot.controller.state, sideWork]);
	// The row a mention opens at: the message, or the steer its event asked for.
	const mentionFocusItemId = useMemo(() => {
		if (!mentionFocus || mentionFocus.sequence === undefined) return undefined;
		const sequence = mentionFocus.sequence;
		const requested = eventsQuery.data?.find((event) => event.sequence === sequence && event.type === "chat.turn_steer_requested");
		const steerKey = requested ? eventPayload(requested).clientMessageId : undefined;
		const steerRow = snapshot.items.find((item) => item.kind === "activity" && item.detail?.event === "steer" &&
			(typeof steerKey === "string" ? item.detail.clientMessageId === steerKey : item.sequence === sequence));
		// An agent's answer (a thread opened from the threads view) is found by its first event.
		const answer = steerRow ? undefined : snapshot.items.find((item) => item.kind === "message" && item.role === "assistant" && item.sequence === sequence);
		return steerRow?.id ?? answer?.id ?? mentionMessageId(sequence);
	}, [eventsQuery.data, mentionFocus, snapshot.items]);
	const mentionFocusLoaded = eventsQuery.data !== undefined;
	const chatMentionFocus = useMemo(
		() => mentionFocus && mentionFocusItemId ? { messageId: mentionFocusItemId, key: `${mentionFocus.nonce}:${mentionFocusLoaded ? "loaded" : "fallback"}` } : undefined,
		[mentionFocus, mentionFocusItemId, mentionFocusLoaded],
	);
	const mentionFocusSession = session.id;
	const onMentionFocusDone = useCallback((key: string | number) => {
		// Shown from the notification's text, it lands again once the conversation loads.
		const [nonce, source] = String(key).split(":");
		if (source === "loaded") clearMentionFocus(mentionFocusSession, Number(nonce));
	}, [mentionFocusSession]);
	useEffect(() => {
		if (mentionFocus && mentionFocus.sequence === undefined) clearMentionFocus(mentionFocus.sessionId, mentionFocus.nonce);
	}, [mentionFocus]);
	// The @ menu: people who can open this session and the workspace's teams, as
	// the control plane lists them, on a control plane that has mentions.
	const { org: activeOrg } = useCloudOrg();
	// Mentions and comment threads show only while the control plane offers
	// them; without the feature this session draws as it did before them.
	const mentionsOffered = offering.features.includes(MENTIONS_FEATURE);
	const inboxSupport = useCloudInboxSupport(baseUrl);
	const mentionsOn = Boolean(cloud && ready && mentionsOffered && inboxSupport === "supported" && session.isTerminated !== true && !readOnly);
	const [mentionQuery, setMentionQuery] = useState<string>();
	const [settledMentionQuery, setSettledMentionQuery] = useState<string>();
	useEffect(() => {
		const timer = window.setTimeout(() => setSettledMentionQuery(mentionQuery), mentionQuery ? 150 : 0);
		return () => window.clearTimeout(timer);
	}, [mentionQuery]);
	const mentionCandidates = useQuery<CloudCpMentionCandidates>({
		queryKey: ["cloud-mention-candidates", baseUrl, cloud?.orgId ?? "", session.id, (settledMentionQuery ?? "").trim()],
		enabled: mentionsOn && settledMentionQuery !== undefined,
		staleTime: 30_000,
		retry: false,
		placeholderData: (previous) => previous,
		queryFn: ({ signal }) => probeCloudInbox(baseUrl, () =>
			client.listMentionCandidates(cloud?.orgId ?? "", session.id, { q: (settledMentionQuery ?? "").trim(), limit: 20 }, { signal })),
	});
	const composerMentions = useMemo<ComposerMentionSource | undefined>(() => mentionsOn ? {
		onQuery: setMentionQuery,
		candidates: mentionCandidates.data,
		workspaceName: activeOrg?.id === cloud?.orgId ? mentionWorkspaceName(activeOrg?.displayName) : undefined,
		selfUserId: me,
	} : undefined, [activeOrg?.displayName, activeOrg?.id, cloud?.orgId, me, mentionCandidates.data, mentionsOn]);
	// A chip naming this person, or a team a mention reached them through, is tinted.
	// Read from the cache: the shell's bell is the inbox's one fetching observer.
	const inbox = useCachedQueryData<CloudCpNotificationListResponse>(cloudInboxQueryKey(baseUrl, userId), true);
	const mentionTint = useMemo<MentionTint>(() => {
		const teamIds = new Set<string>();
		for (const row of inbox?.items ?? []) {
			const teamId = mentionMetadata(row)?.teamId;
			if (teamId) teamIds.add(teamId);
		}
		if (mentionFocus?.teamId) teamIds.add(mentionFocus.teamId);
		return { userId: me || undefined, teamIds };
	}, [inbox?.items, me, mentionFocus?.teamId]);
	// Comments: threads between people about a message (a tagged message
	// starts one too). The list gives every message's comment icon, its unread
	// state and the passages to highlight; a control plane without comments
	// answers it with an error, and then every message draws as before.
	const chatEvents = eventsQuery.data ?? fallbackEvents;
	const asidesOn = Boolean(cloud && ready && mentionsOffered);
	const asides = useQuery<CloudCpAsideListResponse>({
		queryKey: cloudAsidesKey(cloud?.orgId ?? "", session.id),
		enabled: asidesOn,
		staleTime: 30_000,
		retry: 1,
		queryFn: ({ signal }) => client.listSessionAsides(cloud?.orgId ?? "", session.id, { signal }),
	});
	// A new tagged message, comment, resolve or reopen: read the list again.
	const newestAsideEvent = useMemo(() => (chatEvents ?? []).reduce((newest, event) =>
		(event.type === ASIDE_REPLY_EVENT && asideReplyOf(event)) || ASIDE_STATE_EVENTS.has(event.type) || asideIdOf(event) ? Math.max(newest, event.sequence) : newest, 0), [chatEvents]);
	// The newest thread event the list has been read against; undefined until the
	// conversation loads, so a first thread after none (0) still reads it again.
	// The first history to load may hold a thread event the list (read before
	// it) does not know, so a conversation with any reads the list once more.
	const asidesSeen = useRef<number | undefined>(undefined);
	const chatEventsLoaded = chatEvents !== undefined;
	useEffect(() => {
		if (!asidesOn || !chatEventsLoaded) return;
		const first = asidesSeen.current === undefined;
		if (asidesSeen.current === newestAsideEvent || (first && newestAsideEvent === 0)) {
			asidesSeen.current = newestAsideEvent;
			return;
		}
		asidesSeen.current = newestAsideEvent;
		void queryClient.invalidateQueries({ queryKey: cloudAsidesKey(cloud?.orgId ?? "", session.id) });
	}, [asidesOn, chatEventsLoaded, cloud?.orgId, newestAsideEvent, queryClient, session.id]);
	const openAsideState = useOpenAside(session.id);
	const shownAside = cloud && chatInFront && mentionsOffered ? openAsideState : undefined;
	const commentMarkers = useMemo<CommentMarkers | undefined>(() => {
		if (!asidesOn || !asides.isSuccess) return undefined;
		const open = (asides.data?.items ?? []).filter(asideIsOpen);
		return {
			canComment: session.isTerminated !== true,
			forMessage: (sequence, asideId) => {
				const threads = open
					.filter((aside) => (asideId !== undefined && aside.asideId === asideId) || (sequence !== undefined && aside.anchor.sequence === sequence))
					.sort((a, b) => (Date.parse(b.lastReplyAt ?? "") || 0) - (Date.parse(a.lastReplyAt ?? "") || 0));
				if (threads.length === 0) return undefined;
				const ids = threads.map((aside) => aside.asideId);
				const active = (shownAside?.asideId !== undefined && ids.includes(shownAside.asideId)) || (sequence !== undefined && shownAside?.messageSequence === sequence);
				const comments: MessageComments = {
					state: active ? "active" : threads.some((aside) => aside.unread) ? "unread" : "idle",
					asideIds: ids,
					quotes: threads.flatMap((aside) => aside.quote ? [{ asideId: aside.asideId, quote: aside.quote, active: shownAside?.asideId === aside.asideId }] : []),
				};
				return comments;
			},
			openMessage: (sequence, comments) => {
				if (comments.asideIds.length === 1) toggleAside(session.id, comments.asideIds[0]!);
				else if (shownAside?.messageSequence === sequence) closeAside(session.id);
				else openMessageComments(session.id, sequence);
			},
			openThread: (asideId) => openAside(session.id, asideId),
			startComment: (draft) => openCommentDraft(session.id, draft),
		};
	}, [asides.data?.items, asides.isSuccess, asidesOn, session.id, session.isTerminated, shownAside?.asideId, shownAside?.messageSequence]);
	const attentive = useWindowAttention();
	// Opened from a notification with nothing cached: what it said shows until the thread loads.
	const asideFallback = useMemo<AsideFallback | undefined>(() => mentionFocus && mentionFocus.kind !== "orchestrator_message" && shownAside?.asideId && mentionFocus.asideId === shownAside.asideId && mentionFocus.body.trim() !== ""
		? { kind: mentionFocus.kind, body: mentionFocus.body, authorName: mentionFocus.authorName, createdAt: mentionFocus.createdAt }
		: undefined, [mentionFocus, shownAside?.asideId]);
	const paneWorkspace = cloud && activeOrg?.id === cloud.orgId ? mentionWorkspaceName(activeOrg?.displayName) : undefined;
	// Whether a thread's message is on screen: shown, gone (its sequence is
	// within the loaded history but nothing draws it: a withdrawn or rolled back
	// message), or unknown (older than what is loaded).
	const anchorShown = useMemo(() => {
		const sequences = new Set<number>();
		const tagged = new Set<string>();
		for (const item of snapshot.items) {
			if (item.kind === "message") {
				if (item.sequence !== undefined) sequences.add(item.sequence);
				if (item.asideId) tagged.add(item.asideId);
			} else if (item.detail?.event === "steer") {
				if (item.sequence !== undefined) sequences.add(item.sequence);
				if (item.detail.asideId) tagged.add(item.detail.asideId);
			}
		}
		const oldest = chatEvents?.[0]?.sequence;
		const newest = chatEvents?.at(-1)?.sequence;
		return (aside: Pick<CloudCpAside, "asideId" | "anchor">): boolean | undefined => {
			if (tagged.has(aside.asideId) || sequences.has(aside.anchor.sequence)) return true;
			// Outside the loaded history (older, or newer than its tail) nothing is known.
			return oldest === undefined || newest === undefined || aside.anchor.sequence < oldest || aside.anchor.sequence > newest ? undefined : false;
		};
	}, [chatEvents, snapshot.items]);
	const listedThreads = shownAside?.messageSequence !== undefined
		? (asides.data?.items ?? []).filter((aside) => asideIsOpen(aside) && aside.anchor.sequence === shownAside.messageSequence)
		: [];
	const asidePane = !shownAside || !cloud ? undefined : shownAside.draft ? (
		<CloudCommentDraftPane
			draft={shownAside.draft}
			focusKey={shownAside.focusKey}
			key={`draft:${shownAside.focusKey ?? 0}`}
			onClose={() => closeAside(session.id)}
			orgId={cloud.orgId}
			sessionId={session.id}
			sessionTitle={session.title}
			workspaceName={paneWorkspace}
		/>
	) : shownAside.asideId ? (
		<CloudAsidePane
			asideId={shownAside.asideId}
			attentive={attentive}
			canPrompt={!readOnly}
			ended={session.isTerminated === true}
			events={eventsQuery.data}
			fallback={asideFallback}
			focusKey={shownAside.focusKey}
			key={shownAside.asideId}
			anchorShown={anchorShown}
			onClose={() => closeAside(session.id)}
			orgId={cloud.orgId}
			sessionId={session.id}
			sessionTitle={session.title}
			workspaceName={paneWorkspace}
		/>
	) : listedThreads.length > 0 ? (
		<CommentThreadListView
			onClose={() => closeAside(session.id)}
			onOpen={(asideId) => openAside(session.id, asideId)}
			sessionTitle={session.title}
			threads={listedThreads.map((aside) => ({
				asideId: aside.asideId,
				...(aside.quote ? { quote: aside.quote } : {}),
				...(aside.startedBy ? { startedBy: aside.startedBy.name } : {}),
				replyCount: aside.replyCount,
				...(aside.lastReplyAt ? { lastAt: aside.lastReplyAt } : {}),
				unread: aside.unread,
			}))}
		/>
	) : undefined;
	const { controls: commandRuns, dialogs: commandRunDialogs } = useCommandRuns({
		orgId: cloud?.orgId,
		sessionId: session.id,
		enabled: offering.features.includes(COMMAND_RUNS_FEATURE),
		sendToAgent: readOnly || session.isTerminated === true || lease.locked || newWorkDisabled || controllerTransitioning || chosenSwitch || switchingSend || deliveryProblem
			? undefined
			: (text, clientMessageId, quotedCommandRunId) => {
				showSend({ clientMessageId, kind: "message", payload: { text } });
				return send.mutateAsync({ sessionId: session.id, orgId: cloud?.orgId, text, clientMessageId, quotedCommandRunId });
			},
	});
	const failedCommand =
		shareSettings.error instanceof Error
			? shareSettings.error
			: interrupt.error instanceof Error
			? interrupt.error
			: decide.error instanceof Error
				? decide.error
				: steer.error instanceof Error
					? steer.error
				// A delete the agent beat: the row left with the steer, so the chat says it.
				: cancelQueued.error instanceof AlreadyDeliveredError
					? cancelQueued.error
			: eventsQuery.error instanceof Error
					? eventsQuery.error
				: chatControls.branchesFailed
					? new AoError("CLOUD_CHAT_BRANCHES_FAILED", appI18n.t("cloud.chat.branchesFailed"))
				: send.error instanceof Error
					? send.error
					: undefined;
	// A control-plane failure says what to do next; its raw text stays one click away.
	const commandFailure = failedCommand ? describeCloudError(failedCommand, appI18n.t, failedCommand.message) : undefined;
	return (
		<CommentMarkersContext.Provider value={commentMarkers}>
		<MentionTintContext.Provider value={mentionTint}>
		<CloudAttachmentSourceProvider source={attachmentSource}>
		{/* Replies pace their reveal to how the stream arrives (a poll at a time while it is down). */}
		<AdaptiveStreamPacingContext.Provider value>
		<PendingSteerDelete.Provider value={pendingSteerDelete}>
		{accountSwitch.dialog}
		{sideChatPanel}
		<ForkSessionContext.Provider value={session}>
		<SubagentSourceContext.Provider value={subagentSource}>
		<CommandRunsContext.Provider value={commandRuns}>
		<HiddenWorkerReportsContext.Provider value={hiddenWorkerReports}>
		<ChatWorkspace
			snapshot={shownSnapshot}
			onAddToSideChat={sideEnabled && sideBackend ? attachToSide : undefined}
			// Until the first read the chat's history is unknown, not empty: a Cloud
			// session says nothing of its messages, so it opens as one that has some.
			// A new orchestrator (openedNew) has none, so it opens as the new chat it
			// is, not docked as one being restored for the moment the read takes. A
			// worker may start with its task, and a woken session has history: both
			// wait for the read. A read that found only session and pull request
			// updates is still pending while it reads back to a message (readingBack).
			historyPending={(Boolean(cloud && ready) && ((eventsQuery.data === undefined && !eventsQuery.isError) || readingBack) && !openedNew) || chatControls.branchesUnknown}
			hasOlder={history?.hasOlder}
			loadingOlder={history?.loadingOlder}
			onLoadOlder={onLoadOlder}
			localEchos={openingEchos}
			sendAwaitingTurn={sendAwaitingTurn}
			openingStartedAt={opening?.createdAt}
			onLinkOpen={openLinkInBrowser}
			onSessionLinkOpen={openChatSessionLink}
			onPullRequestOpen={openPullRequestLink}
			agentSwitch={agentSwitch}
			models={models}
			subagentPanel={subagentPanel}
			skills={sideEnabled && sideBackend ? [{ name: "btw", displayName: "btw", description: "Open a new side chat", source: "AO" }, ...skills.filter((skill) => skill.name !== "btw")] : skills}
			skillsLoading={skillsQuery.data === undefined && skillsQuery.isFetching}
			skillsFailed={skillsFailed}
			skillsError={skillsFailed ? cloudSkillsFailureReason(skillsQuery.error) : undefined}
			onRetrySkills={retrySkills}
			configOptions={configOptions}
			onChooseConfigOption={configOptions?.length ? (id, choice) => {
				if (id === "fast" && "enabled" in choice) {
					updateSettings({ ...settingsRef.current.settings, fastMode: choice.enabled || undefined });
					return;
				}
				if (!("value" in choice)) return;
				if (id === "model") updateSettings({
					...settingsRef.current.settings, model: choice.value, reasoningEffort: undefined,
					fastMode: cloudCatalogModel(listedModels, choice.value)?.supportsFast ? settingsRef.current.settings.fastMode : undefined,
				});
				else if (id === "effort") updateSettings({ ...settingsRef.current.settings, reasoningEffort: choice.value });
				else if (id === "mode" && planOptions?.[0].choices.some((option) => option.value === choice.value)) {
					updateSettings({ ...settingsRef.current.settings, executionMode: choice.value === "plan" ? "plan" : "agent" });
				}
			} : undefined}
			onChooseSettings={(next, picked) => {
				const current = settingsRef.current.settings;
				// The settings bar sends the shown settings back with every change,
				// so only a pick from the approval menu changes the approval mode,
				// even when it is the shown default.
				const approvalMode = picked === "approvalMode" ? next.approvalMode : current.approvalMode;
				// The model and effort shown while the worker's list loads come back
				// too; they are the session's, not a pick, so they are not saved.
				const shownOnly = (key: "model" | "reasoningEffort") =>
					picked !== key && current[key] === undefined && next[key] !== undefined && next[key] === shownSettings[key];
				updateSettings({
					...current,
					...next,
					approvalMode,
					...(shownOnly("model") ? { model: undefined } : {}),
					...(shownOnly("reasoningEffort") ? { reasoningEffort: undefined } : {}),
				});
			}}
			// A turn held at the agent's own usage limit resumes; any other failed turn retries.
			retryControl={heldLimitControl ?? chatControls.retryControl}
			sendBlockedReason={botPlanHeld ? appI18n.t("projectBots.chat.limitComposer") : undefined}
			nextMessageBlockedReason={switchBlock ?? (canSteer ? undefined : pickProblem)}
			onEditMessage={chatControls.onEditMessage}
			editMessagePending={chatControls.editMessagePending}
			editMessageError={chatControls.editMessageError}
			onActivateBranch={chatControls.onActivateBranch}
			activateBranchPending={chatControls.activateBranchPending}
			activateBranchTarget={chatControls.activateBranchTarget}
			activateBranchError={chatControls.activateBranchError}
			onCompact={chatControls.onCompact}
			compacting={chatControls.compacting}
			compactUnavailable={chatControls.compactUnavailable}
			compactNote={chatControls.onCompact ? appI18n.t("cloud.chat.compactNote") : undefined}
			showApprovalMode={sessionApprovalModes.length > 0}
			approvalModes={approvalModes}
			approvalModeLimits={approvalModeLimits}
			onRememberPermissions={sessionApprovalModes.length > 0 ? (mode) => {
				try {
					if (mode) localStorage.setItem(projectKey, JSON.stringify({ approvalMode: mode, approvalModeChosen: true }));
					else localStorage.removeItem(projectKey);
				} catch { /* keep this session's choice */ }
				setRememberedMode({ key: projectKey, mode: mode ?? undefined });
				if (mode) updateSettings({ ...settingsRef.current.settings, approvalMode: mode });
			} : undefined}
			rememberedPermissionMode={rememberedMode.key === projectKey ? rememberedMode.mode : readRememberedApprovalMode(projectKey)}
			onResolveInput={readOnly ? undefined : async (requestId, action, content) => {
				if (!cloud) throw new AoError("CLOUD_CHAT_INPUT_NO_SESSION", "Cloud session context is unavailable.");
				try {
					await client.resolveChatInput(cloud.orgId, session.id, requestId, { action, ...(content ? { content } : {}) });
				} catch (error) {
					if (cloudTurnEnded(error) || (error instanceof CloudCpError && error.code === "STALE_TURN")) throw new AoError("CLOUD_CHAT_INPUT_TURN_ENDED", appI18n.t("chat.input.turnEnded"));
					throw error;
				} finally {
					void invalidate();
				}
			}}
			onDecide={(requestId, decisionId) => decide.mutate({
				requestId, decisionId, key: settingsKey,
				leavesPlanFor: planExitApprovalMode(snapshot.items.find((item) => item.kind === "activity" && item.requestId === requestId), decisionId),
			})}
			busy={send.isPending}
			controllerTransitioning={controllerTransitioning}
			newWorkDisabled={newWorkDisabled}
			accountMoving={accountMoving}
			accountMoveQueues={accountMoveQueues}
			commandError={commandFailure ? commandFailure.summary : modelsError}
			commandErrorDetail={commandFailure?.detail}
			headerActions={headerActions}
			connectorDock={cloud && session.isTerminated !== true && offering.features.includes(REPOSITORY_REQUESTS_FEATURE)
				? <SessionRepositoryRequests key={session.id} orgId={cloud.orgId} projectId={session.workspaceId} sessionId={session.id} version={live?.repositoryRequestsVersion} />
				: undefined}
			composerNotice={
				<>
					<CloudBackgroundTasks client={client} orgId={cloud?.orgId} sessionId={session.id} live={live} />
					<SessionRestoreComposerRow key={`restore-row-${session.id}`} session={session} readOnly={readOnly} />
					{switchError ? (
						<ComposerErrorNotice
							title={appI18n.t("agentSwitch.couldNotSwitch")}
							message={apiErrorMessage(switchError)}
							onDismiss={() => setSwitchError(undefined)}
						/>
					) : accountSwitch.error ? (
						<ComposerErrorNotice
							title={appI18n.t("settings.agentAccounts.switchFailed")}
							message={accountSwitch.error}
							onDismiss={accountSwitch.clearError}
						/>
					) : showHeldQueueNotice && heldQueueNotice ? (
						<>
						<ComposerErrorNotice
							title={appI18n.t("cloud.startupError.title")}
							message={retryError ?? heldQueueNotice.message}
							onDismiss={() => setDismissedHeldQueueKey(heldQueueKey)}
							action={(
								<Button
									type="button"
									variant="link"
									className="mt-1"
									disabled={retryStart.isPending || startRequestInFlight || newWorkDisabled}
									onClick={() => { if (!retryStart.isPending && !newWorkDisabled) retryStart.mutate({ orgId: cloud?.orgId ?? "", sessionId: session.id, failureKey }); }}
								>
									{appI18n.t(retryStart.isPending || startRequestInFlight ? "chat.startup.retrying" : "chat.controller.retry")}
								</Button>
							)}
						/>
						{sharedNotice}
						</>
					) : planRefusal?.key === refusalKey || sharedNotice ? (
						<>
							{planRefusal?.key === refusalKey && (planPause && cloud?.shared !== true
								// The session is paused for the plan: its strip (the reset
								// and Stop auto-resume) says more than the earlier refusal.
								? <CloudChatNudge shared={false} orgId={cloud?.orgId} sessionId={session.id} planPause={planPause} />
								: <PlanLimitNotice code={planRefusal.code} shared={cloud?.shared === true} onDismiss={() => setPlanRefusal(undefined)} />)}
							{sharedNotice}
						</>
					// Nothing else is in the composer's notice slot (an owner alone in a live
					// session included): the plan's usage warning may take it.
					) : <CloudChatNudge shared={cloud?.shared === true} orgId={cloud?.orgId} sessionId={session.id} planPause={planPause} />}
				</>
			}
			// Only the sharer's organization can restore it, and a message to an archived
			// session would wait unanswered, so a guest cannot send one whatever their role.
			composerLockedPlaceholder={session.isTerminated === true && cloud?.shared
				? appI18n.t("chat.shared.archived")
				: session.isTerminated === true && restoreInFlight
				? appI18n.t("shell.restoringSession")
				: readOnly
				? appI18n.t(myRole === "viewer" ? "chat.shared.viewOnly" : "chat.shared.checkingAccess")
				// The attached notice already names the writer and the place in line.
				// An empty placeholder keeps the input locked without repeating it.
				: lease.locked ? "" : undefined}
			onComposerInput={collaboration ? together.draft.noteDraft : lease.noteDraft}
			onComposerPaste={together.draft.notePaste}
			onComposerCleared={collaboration ? together.draft.clear : undefined}
			composerReader={together.lookingAt ? (focusComposer) => (
				<SharedDraftReader person={together.lookingAt!} draft={together.readDraft} onBack={() => {
					flushSync(() => together.lookAt(undefined));
					focusComposer();
				}} />
			) : undefined}
			queuedInChat={waitingInChat}
			canSteerQueuedMessage={collaboration?.steer === "own" ? (message) => Boolean(message.turnId && ownTurns.has(message.turnId)) : undefined}
			steerHint={appI18n.t("chat.together.steerHint")}
			canAnswerRequest={collaboration ? directsRequest : undefined}
			settingsLocked={settingsLocked}
			onOpenFiles={onOpenFiles}
			onOpenFile={openFileFromChat}
			onOpenArtifact={onOpenArtifact}
			onOpenFileAnnotation={onOpenFileAnnotation}
			fileAnnotationResolver={fileAnnotationResolver}
			canInterrupt={!collaboration || directsTurn(activeTurn?.id)}
			onInterrupt={workerTurn && (!collaboration || directsTurn(workerTurn.id)) ? () => {
				setStoppedTurnId(workerTurn.id);
				interrupt.mutate(undefined, { onError: () => setStoppedTurnId(undefined) });
			} : undefined}
			stoppingTurn={workerTurn !== undefined && stoppedTurnId === workerTurn.id}
			// A picked agent takes the next message, which a Continue to the running agent would leave pending.
			onContinueTurn={continueOffered && !chosenSwitch && !switchingSend && !deliveryProblem && !botPlanHeld ? () => {
				const turnId = `${session.id}:${snapshot.continueTurnId ?? ""}`;
				if (continueIntent.current?.turnId !== turnId) continueIntent.current = { turnId, clientMessageId: crypto.randomUUID(), sequence: snapshot.latestSequence };
				const intent = continueIntent.current;
				showSend({ clientMessageId: intent.clientMessageId, kind: "message", payload: { text: CONTINUE_STOPPED_TURN_PROMPT, continuation: true } });
				return send.mutateAsync({
					sessionId: session.id,
					orgId: cloud?.orgId,
					text: CONTINUE_STOPPED_TURN_PROMPT,
					continuation: true,
					clientMessageId: intent.clientMessageId,
				}).then((sent) => {
					// Accepted: a later Continue of the same Stop (after this one is deleted from the queue) is a new message.
					if (continueIntent.current === intent) continueIntent.current = undefined;
					return sent;
				});
			} : undefined}
			onSteer={canSteer ? (text, attachments, clientMessageId, _recoverOnly, mentions) => {
				const files = splitCloudAttachmentReferences(text);
				if (files.attachmentIds.length
					? queuedSteerOffered && offering.features.includes(QUEUED_STEER_ATTACHMENTS_FEATURE)
					: !attachments?.length && quotesComment(files.text)) {
					// A steer cannot carry files or the quotesOthers mark: it goes as a message, then is steered in from the queue.
					const guard = guardForSend();
					if (pendingSwitch || guard.pendingSwitch || guard.switchingSend) return Promise.resolve({ status: "not-accepted" as const, reason: appI18n.t("chat.draft.steerRefused") });
					if (guard.deliveryProblem) return Promise.resolve({ status: "not-accepted" as const, reason: guard.deliveryProblem });
					const composerEpoch = leaseRef.current.epoch;
					const key = clientMessageId ?? crypto.randomUUID();
					showSend({
						clientMessageId: key, kind: "message", ...(queuedSteerOffered ? { steerInto: workerTurn.id } : {}),
						payload: { text: files.text, ...(files.attachmentIds.length ? { attachments: sentCloudAttachments(text, files.attachmentIds) } : {}), ...(mentions?.length ? { mentions } : {}) },
					});
					return send.mutateAsync({
						sessionId: session.id, orgId: cloud?.orgId, text: files.text, attachmentIds: files.attachmentIds, clientMessageId: key, mentions,
					}).then((sent) => {
						if (!queuedSteerOffered || conversationOf.current.session.id !== session.id) {
							settleSend(cloud?.orgId, session.id, key, { steerInto: undefined });
							return { status: "accepted" as const };
						}
						const queuedTurnId = eventTurnID(sent.event);
						if (queuedTurnId && composerEpoch !== undefined) steerSendEpochs.current.set(queuedTurnId, composerEpoch);
						return { status: "accepted" as const, queuedTurnId };
					}, (error: unknown) => {
						const reason = refusedSendReason(error);
						if (reason === undefined) throw error;
						// The composer says why, so the chat does not say it too.
						send.reset();
						return { status: "not-accepted" as const, reason };
					});
				}
				if (attachments?.length || files.attachmentIds.length) return Promise.resolve({ status: "not-accepted" as const, reason: "Cloud steering currently accepts text only." });
				return steer.mutateAsync({ text, clientMessageId, mentions });
			} : undefined}
			steerPending={steer.isPending}
			onPromoteQueuedTurn={queuedSteerOffered && workerTurn && collaboration?.steer !== "none" && snapshot.capabilities?.includes("steer") ? (turnId) => steerQueued.mutateAsync(turnId) : undefined}
			promoteQueuedTurnPendingTurnId={steerQueued.isPending ? steerQueued.variables : undefined}
			queuedSteerErrors={queuedSteerErrors}
			steeringQueuedTurnIds={steeringQueuedTurnIds}
			steerOutcomes={steerOutcomes}
			steerHistoryRead={steerHistoryRead}
			sentMessageIds={sentMessageIds}
			onPrepareSend={prepareSend}
			onEditQueuedTurn={queuedEditOffered ? (turnId, text) => editQueued.mutateAsync({ turnId, text }) : undefined}
			canEditQueuedMessage={canEditQueuedMessage}
			editQueuedTurnPendingTurnId={editQueued.isPending ? editQueued.variables?.turnId : undefined}
			onCancelQueuedTurn={readOnly || session.isTerminated === true ? undefined : (turnId) => cancelQueued.mutateAsync(turnId)}
			canCancelQueuedMessage={canCancelQueuedMessage}
			cancelQueuedTurnPendingTurnId={cancelQueued.isPending ? cancelQueued.variables : undefined}
			excerptsEnabled
			// Agent actions only for people who can prompt it (the same rule as a thread's Also send to agent).
			canAskAgent={!readOnly && session.isTerminated !== true}
			fileReferencesEnabled
			filePaths={filesQuery.data?.paths}
			filePathsTruncated={filesQuery.data?.truncated}
			onFileQuery={onFileQuery}
			fileReferenceDelivery="text"
			messageByteLimit={CLOUD_CHAT_MESSAGE_BYTES}
			onStageAttachments={stageAttachments}
			cloudAttachments={stageAttachments ? cloudAttachments : undefined}
			onSend={async (text, _attachments, sendId, excerpts, fileReferences, displayText, mentions, _resetContext, receipt) => {
				const clientMessageId = sendId ?? crypto.randomUUID();
				const guard = guardForSend();
				const target = receipt?.target;
				const recovery = receipt?.recovered;
				const changed = guard.settingsKey !== settingsKey || guard.pendingSwitch !== pendingSwitch || guard.targetApproval !== targetApproval ||
					(target && (recovery ? !target.transitionId : !pendingSwitch || pendingSwitch.harness !== target.harness ||
						pendingSwitch.model !== target.model || switchEffort(pendingSwitch) !== target.effort || targetApproval !== target.approvalMode));
				const anotherSwitch = guard.switchingSend && guard.switchingSend.clientMessageId !== clientMessageId;
				if (changed || anotherSwitch || guard.deliveryProblem) {
					settleSend(cloud?.orgId, session.id, clientMessageId);
					const reason = guard.deliveryProblem || appI18n.t("agentSwitch.switchFailed");
					if (chosenSwitch || changed || anotherSwitch) {
						const error = new AoError(AGENT_SWITCH_FAILED, reason);
						if (showingSendSession()) setSwitchError(error);
						throw error;
					}
					throw new AoError("validation_error", reason);
				}
				// /btw opens a side chat and asks it there; the main chat keeps its place.
				if (sideAvailable && sideBackend && !sideChatsHosted && /^\/btw(?:\s+|$)/i.test(displayText ?? text)) {
					throw new AoError("CHAT_SIDE_NEEDS_SESSION_PAGE", appI18n.t("sideChat.needsSessionPage"));
				}
				const btw = sideEnabled && sideBackend && !mentions?.length ? /^\/btw(?:\s+|$)/i.exec(displayText ?? text) : null;
				if (btw) {
					const { displayText: shown, attachmentIds } = cloudMessageAttachments(text, displayText, []);
					const question = shown.slice(btw[0].length).trim();
					openSideInspector();
					const handoffId = clientMessageId;
					const side = await sideChats.create(undefined, true, handoffId);
					if (question || excerpts?.length || attachmentIds.length || fileReferences?.length) {
						btwExtras.current.set(handoffId, { attachmentIds, fileReferences: fileReferences ?? [] });
						await sideChats.send(side.id, question, [], excerpts, true, handoffId);
					}
					return SENT_OUTSIDE_TRANSCRIPT;
				}
				// Staged cloud files travel as the message's attachment ids, and the
				// worker writes the real paths: no reference reaches the agent or the
				// transcript. New attachments share one numbered reference section;
				// prepared legacy payloads retain their original formatting.
				const numbered = excerpts?.some(ref => ref.snapshot?.referenceFormat === "numbered-v1") || fileReferences?.some(ref => ref.referenceFormat === "numbered-v1");
				const message = numbered
					? cloudMessageAttachments(displayText ?? text, displayText, [])
					: cloudMessageAttachments(text, displayText, fileReferences);
				const content = cloudAnnotationContent(excerpts, fileReferences);
				const agentText = numbered ? message.text + formatNumberedAnnotations(excerpts ?? [], fileReferences) : excerpts?.length ? message.text + cloudExcerptText(excerpts, snapshot) : message.text;
				// The session this send targets: a retry after it must not follow a later switch.
				const retryTarget = { orgId: cloud?.orgId ?? "", sessionId: session.id };
				const sentText = message.displayText === "" ? agentText.replace(/^\s+/, "") : agentText;
				showSend({
					clientMessageId, kind: "message",
					...(!recovery && pendingSwitch ? { agentSwitch: { pick: pendingSwitch, sourceHarness: session.provider, sourceModel: shownSettings.model } } : {}),
					payload: {
						...cloudMessageBody(sentText, content.length ? { text: message.displayText, content } : undefined),
						...(message.attachmentIds.length ? { attachments: sentCloudAttachments(displayText ?? text, message.attachmentIds) } : {}),
						...(mentions?.length ? { mentions } : {}),
					},
				});
				const unsent = (error: unknown) => {
					settleSend(retryTarget.orgId, retryTarget.sessionId, clientMessageId, { unanswered: true });
					throw error;
				};
				const sendMessage = (afterSwitch?: ConfirmedSwitch) => {
					if (isOrchestratorSession(session)) {
						useSidebarViewStore.getState().touchOrchestrator(sessionUiKey(session.workspaceId, session.hostId), Date.now(), { ensureListed: cloud?.orchestratorV2 === true });
					}
					return send.mutateAsync({
						sessionId: session.id,
						orgId: cloud?.orgId,
						text: sentText,
						attachmentIds: message.attachmentIds,
						clientMessageId,
						...(content.length ? { display: { text: message.displayText, content } } : {}),
						...(mentions?.length ? { mentions } : {}),
						...(afterSwitch ? { afterSwitch } : {}),
					});
				};
				// A new message replaces an earlier switch's failure.
				if (showingSendSession()) setSwitchError(undefined);
				const deliver = () => {
					if (recovery && target?.transitionId) return sendMessage({ ...target, transitionId: target.transitionId });
					if (!chosenSwitch) {
						return sendMessage().then((sent) => {
							const gate = retryGate.current;
							if (gate.sessionId === retryTarget.sessionId && gate.blocked && !gate.busy) retryStart.mutate({ ...retryTarget, failureKey: gate.failureKey });
							return sent;
						});
					}
					return startPickedSwitch(chosenSwitch, clientMessageId, receipt).then(
						(transitionId) => sendMessage({ ...(target ?? { harness: chosenSwitch.harness, model: chosenSwitch.model, effort: switchEffort(chosenSwitch), mode: cloud?.permissionMode, approvalMode: targetApproval }), transitionId }),
						(error: unknown) => {
							if (showingSendSession()) setSwitchError(error);
							throw Object.assign(apiErrorException(error), { code: AGENT_SWITCH_FAILED });
						},
					);
				};
				// An archived session is restored by sending to it, as a local one is: the
				// message goes once the control plane took the restore, and none goes if it
				// refused. One shared from another organization is the sharer's to restore.
				if (session.isTerminated !== true || readOnly || cloud?.shared) return deliver().catch(unsent);
				const restoring = session.id;
				setRestoringId(restoring);
				return restoreSession(restoring, undefined, cloud?.orgId).then((restored) => {
					if (restored.status !== "success") {
						throw Object.assign(new Error(restored.message), { code: "SESSION_RESTORE_FAILED" });
					}
					return deliver();
				}).catch(unsent).finally(() => setRestoringId((current) => current === restoring ? undefined : current));
			}}
			session={chatSession}
			settingsReady={!startStopped}
			// Retry is never dropped: a resume or checkout already in flight is
			// bounded (START_REQUEST_TIMEOUT_MS), and requestWorkspaceRetry waits
			// out a worker that is still waking, so a click is a real request or
			// an error shown here.
			onResumeAgent={workspaceFailure ? () => { if (!retryStart.isPending) retryStart.mutate({ orgId: cloud?.orgId ?? "", sessionId: session.id, failureKey }); } : undefined}
			resumingAgent={retryStart.isPending || startRequestInFlight || restoringId === session.id}
			resumeError={retryError}
			sessionRole={session.kind}
			orchestratorV2={cloud?.orchestratorV2 === true}
			// As on this computer: a V2 orchestrator always runs with permissions bypassed, when its agent can run so.
			permissionsFixed={cloud?.orchestratorV2 === true && sessionApprovalModes.includes("bypass-permissions")}
			wakeTurnIds={wakeTurnIds}
			{...(welcomeHeading !== undefined ? { welcomeHeading } : {})}
			welcomeLead={welcomeLead}
			welcomePrompts={welcomePrompts}
			composerTray={composerTray}
			timelineStart={timelineStart}
			timelineStartWithOlder={timelineStartWithOlder}
			hideComposer={hideComposer}
			{...(openDocked ? { historyUnread: true } : {})}
			sessionTabAction={sessionTabAction}
			sessionTitle={session.title}
			// The chat tab renames the session as a local one does; the rename
			// updates the cached session lists itself, and this catches up the rest.
			onSessionRenamed={() => queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey })}
			reviewerTerminal={reviewerTerminal}
			onOpenReviewerTerminal={onOpenReviewerTerminal}
			reviewerChat={reviewerChat}
			onOpenReviewerChat={onOpenReviewerChat}
			reviewerChatSelected={reviewerChatSelected}
			promptSuggestion={promptSuggestion}
			annotationNavigationRequest={annotationNavigation.request}
			onAnnotationNavigationHandled={annotationNavigation.handled}
			composerMentions={composerMentions}
			sidePane={asidePane}
			focusMessage={chatMentionFocus}
			onFocusMessageDone={onMentionFocusDone}
			reviewerTarget={reviewerTarget}
			onSelectChat={onSelectChat}
			shellTerminals={shellTerminals}
			shellTarget={shellTarget}
			onSelectShellTerminal={onSelectShellTerminal}
			onCloseShellTerminal={onCloseShellTerminal}
			onRenameShellTerminal={onRenameShellTerminal}
			daemonReady={daemonReady}
			theme={theme}
			auxiliaryTabOrder={auxiliaryTabOrder}
			onAuxiliaryTabOrderChange={onAuxiliaryTabOrderChange}
			tabStripAction={tabStripAction}
			workspaceTabs={workspaceTabs}
			workspaceActiveTabKey={workspaceActiveTabKey}
		/>
		</HiddenWorkerReportsContext.Provider>
		{commandRunDialogs}
		</CommandRunsContext.Provider>
		</SubagentSourceContext.Provider>
		</ForkSessionContext.Provider>
		</PendingSteerDelete.Provider>
		</AdaptiveStreamPacingContext.Provider>
		</CloudAttachmentSourceProvider>
		</MentionTintContext.Provider>
		</CommentMarkersContext.Provider>
	);
}

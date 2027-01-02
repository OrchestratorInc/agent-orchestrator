import type { ComposerBot } from "./botMentions";
import type { SessionOpenOptions } from "../../lib/session-panel";
import { uiUsage, useTelemetrySurface } from "../../lib/ui-usage-telemetry";
import { bottomAnchorOffset, bottomAnchorProbe, scrollTopForBottomAnchor } from "../../lib/chat-resize-anchor";
import type { ChatExcerptSnapshot } from "../../../shared/chat-excerpt";
import { excerptSizeError } from "../../../shared/chat-excerpt";
import { captureExcerptSnapshot, captureExcerptTurn } from "../../lib/chat-excerpt-snapshot";
import { isPosted, readRenderSelection } from "../../lib/render-frame";
import { usePendingMove, useSessionMovedTo } from "../../hooks/useSessionMovedTo";
import { moveKey, useMoveStore } from "../../lib/move-runner";
import type { ChatSelectionFrame } from "../../hooks/useChatSelectionPosition";
import { FileAnnotationContext, type FileAnnotationContextValue } from "./FileAnnotationPreview";
import { useChatFind } from "../../hooks/useChatFind";
import { userSideWords } from "../../lib/chat-message-words";
import { occurrenceKey, type FindOccurrence } from "../../lib/chat-find";
import { clearChatFlash, flashChatMessage } from "../../lib/chat-flash";
import "./chat-find.css";
import { ForkableTurnContext, ForkTextCopyNotice, LatestForkTurnContext } from "../SessionForkControls";
import type { ChatFileReference, OpenFileAnnotation } from "../../../shared/chat-file-reference";
import { TurnEndAnnouncement } from "./TurnEndAnnouncement";
import { TurnWorkSummary } from "./TurnWorkSummary";
import { HistoryAnchorSnapshot } from "./HistoryAnchorSnapshot";
import { TurnSettleSnapshot } from "./TurnSettleSnapshot";
import { useChatDraftTranslation } from "../../lib/chat-draft-messages";
import { cloudAttachmentReference } from "../../lib/cloud-attachments";
import { cloudChatStartingInPlace } from "../../lib/cloud-lifecycle";
import { notifyComposerSent } from "../../lib/guided-tour-signals";
import { isSettingsPageOpen, onDedicatedShortcut } from "../../hooks/useAppShortcut";
import { tabShortcutsTargetInspector, useTabShortcutsTargetInspector } from "../../lib/inspector-shortcut-scope";
import { agentAccountProviderFor, useSessionAgentAccounts } from "../../hooks/useAgentAccounts";
import { useLatestCallback, useStableSet } from "../../hooks/useStable";
import { SubagentSourceContext } from "../../hooks/subagent-source";
import { useEdgeFadeRef } from "../../hooks/useEdgeFade";
import { SwipeReplyIcon, useSwipeToReply } from "../../hooks/useSwipeToReply";
import { useTabListTabStop } from "../../hooks/useTabListTabStop";
/**
 * The Chat surface for a session whose persisted mode is `chat`.
 *
 * Rendered from a durable snapshot the daemon serves. The renderer stays thin:
 * items arrive already ordered by sequence and are never re-sorted here, turn
 * state comes from the daemon rather than being inferred from the last message,
 * and a decision is a typed action carrying the provider's request id.
 *
 * State this surface must be able to show, because each one happens: empty,
 * streaming, waiting on an approval, a command still running with no completion,
 * a turn the user stopped, a controller that died mid-turn, and history the user
 * has scrolled away from.
 */

import {
	createContext,
	Fragment,
	memo,
	useContext,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
	useSyncExternalStore,
	type ComponentProps,
	type CSSProperties,
	type MutableRefObject,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
	type Ref,
	type WheelEvent as ReactWheelEvent,
} from "react";
import { registerChatSurface } from "../../lib/chat-context-bus";
import { createPortal, flushSync } from "react-dom";
import { ArrowDown, Bug, Columns2, FlaskConical, ListTodo, Loader2, NotebookPen, Pause, Presentation, ShieldCheck, TriangleAlert, Undo2, Wrench } from "@/components/app-icons";
import { AnimatePresence, motion, usePresence, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ChatSelectionActions } from "./ChatSelectionActions";
import { COMMENT_COLUMN_CLASS, COMMENT_EMPTY_COLUMN_CLASS, CommentMarkersContext, CommentTarget } from "./AsideMarker";
import { ChatAnnotationMarkers, DraftAnnotationMarkers, numberedReferences } from "./ChatAnnotationMarkers";
import { selectionRangesEqual } from "../../lib/selection-toolbar";
import { useScrollFollow } from "../../hooks/useScrollFollow";
import {
	defaultRangeExtractor,
	measureElement,
	observeElementRect,
	useVirtualizer,
	type Virtualizer,
} from "@tanstack/react-virtual";
import { isShownAORender } from "../../lib/mcp-tool";
import { isOrchestratorPlumbing, ranCommand } from "./activity-step";
import { cn } from "../../lib/utils";
import { sessionBranchPresentation } from "../../lib/session-branch";
import { annotationBody, annotationTextMatches, annotationReferenceRange, annotationDiagramBlock, highlightChatAnnotation, revealFoldedRange } from "../../lib/chat-annotation-navigation";
import {
	acknowledgeChatInlineEditMutation,
	beginChatInlineEditMutation,
	cancelChatInlineEditMutation,
	clearAcceptedChatInlineEdit,
	clearRejectedChatInlineEditDelivery,
	clearUncertainChatInlineEditDelivery,
	finishChatInlineEditMutation,
	getChatInlineEditMutation,
	markChatInlineEditDeliveryAccepted,
	prepareChatInlineEditDelivery,
	activateChatDraftScope,
	inspectChatDraftScope,
	chatDraftScopeKey,
	chatQueuedAttachmentScopeKey,
	clearChatElicitationDraft,
	loadChatSessionDraft,
	readChatSessionDraft,
	getChatComposerMutation,
	markChatComposerDeliveryAsSend,
	subscribeChatDraftRuntime,
	writeChatInlineEdit,
	writeChatExcerptReferences,
	writeChatQueuedEdit,
	type ChatDraftQueuedEdit,
	type ChatDraftAttachment,
	type ChatDraftExcerptReference,
	type ChatDraftRetainedAttachment,
	type DraftClearResult,
	type ChatDraftInlineEdit,
	type ChatDraftScope,
	type ChatInlineEditDelivery,
} from "../../lib/chat-drafts";
import { purgeFileAttachments, purgeFileAttachmentsForSession } from "../../hooks/useFileAttachments";
import { setChatDraftBoundary } from "../../lib/chat-draft-boundary";
import { sameContent, useStableList } from "../../lib/stable-list";
import { revealSelectedTab, useTabScrollEdges } from "../../hooks/useTabScrollEdges";
import { useSidebarChromeClearanceRef } from "../../hooks/useSidebarChromeGeometry";
import { apiErrorCode, apiErrorMessage, getApiBaseUrl, subscribeApiBaseUrl } from "../../lib/api-client";
import { SEND_REJECTION_CODES } from "../../lib/composer-send-failure";
import { artifactCommentsHost, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import type { components } from "../../../api/schema";
import { aoBridge } from "../../lib/bridge";
import { isDialogOrMenuOpen } from "../../lib/dom-selectors";
import { clampTerminalFontSize, initialTerminalFontSize, terminalFontSizeStorageKey } from "../../lib/terminal-font-size";
import { createTerminalMux, muxUrlFromApiBase } from "../../lib/terminal-mux";
import { isMacPlatform } from "../../lib/platform";
import { handleTerminalTabListKeyDown } from "../../lib/terminal-tabs";
import { agentLabel } from "../../lib/agent-options";
import { labelForHost } from "../../lib/host-clients";
import { LOCAL_HOST, sessionHostId } from "../../lib/hosts";
import type { ApprovalMode } from "../../types/conversation";
import type { ConversationLocalEcho, UpdateAttachmentLeases } from "../../hooks/useConversation";
import type { ShellTerminal } from "../../hooks/useShellTerminals";
import { useUiStore } from "../../stores/ui-store";
import type { TerminalTarget } from "../../types/terminal";
import {
	isOrchestratorSession,
	sessionAgentExited,
	sessionIsActive,
	STANDALONE_WORKSPACE_ID,
	type SessionKind,
	type WorkspaceSession,
	type SessionProvisionStep,
} from "../../types/workspace";
import { AgentAvatar } from "../AgentAvatar";
import { DraggableWorkspaceTab, SessionPaneTab, SessionTabSlot, WorkspaceTabGroup } from "../CenterPane";
import { useSplitCloseFocused, useSplitHiddenTabKeys } from "../split-pane-context";
import { TabContextMenu, type TabMenuSpec } from "../TabContextMenu";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ConfirmDialog";
import { botEras } from "../../lib/bot-chat";
import { SessionTopbarPortal } from "../SessionTopbarPortal";
import { SessionTabsTopbar } from "../PageTopbar";
import { ShellTerminalTab } from "../ShellTerminalTab";
import { TerminalPane } from "../TerminalPane";
import {
	ActivityRow,
	ApprovalCard,
	approvalAnnouncement,
	AssistantMessage,
	CompactionMarker,
	LiveWorkingMarkOverride,
	ReportChatSetUp,
	HideLiveStartup,
	QUIET_SETUP_MS,
	STALLED_SETUP_MS,
	TurnActionsCopyOnly,
	OrchestratorV1Marker,
	OrchestratorV2Marker,
	PendingV2Marker,
	ProviderSwitchMarker,
	ContinuedMarker,
	HumanMessage,
	humanBubbleClass,
	humanMessageClusterShape,
	humanVisibleText,
	OriginMessage,
	SteerMessage,
	steerActivityClusterShape,
	TurnActions,
	TurnResults,
	TurnOutcome,
	LoginStatusNote,
	useFreshFailureReport,
	LiveResponseStatus,
	LiveStepChoices,
	RevealedChatActivity,
	isLiveStepKind,
	isModelReroute,
	liveTaskLabel,
	reconnectCopy,
	stepInProgress,
	type TurnOutcomeLogin,
	type TurnOutcomeRetryControl,
	TurnCommandRuns,
	BotEraLook,
	ChatBotIdentity,
	BubbleReplies,
	HideTurnChanges,
	ChatHostId,
	FirstNewMessage,
	TimeStampedMessages,
	useTimeStamps,
	QueuedPromptActions,
	type QueuedPromptAction,
} from "./ChatTimelineItems";
import { FollowUpFiredLabel, TurnFollowUpLines, useTurnFollowUps } from "../bots/OrchestratorFollowUpLine";
import { QuickReplies } from "./QuickReplyStrip";
import { BotMessageAction, BotReactions, JoinedReactions, botReactionOf, botTranscript, reactionKey, readRemovedReactions, type BotReaction, REACTION_PREFIX, REPLY_PREFIX, type BotMessageTarget } from "./BotMessageActions";
import { useFirstNewMessageId } from "./chatReadThrough";
import { drawnAsMessage, TimelineStartTime, timeStampedMessageIds } from "./chatTimeStamps";
import { isOrchestratorGreetingNote } from "./orchestratorGreeting";
import { chatFailureReason } from "../../lib/chat-failure-reason";
import {
	type BackgroundTally,
	BackgroundTurnRow,
	BackgroundUpdates,
	BackgroundWorkerRow,
	needsYouNow,
	piggybackedUpdates,
	senderOf,
	FromAgent,
	indexWorkerUpdates,
	isTaskTitleUpdate,
	isWorkerLead,
	relayedVia,
	renamedTitle,
	EndedSpawnsContext,
	SpawnedAgents,
	SpawnedAgentsBubble,
	spawnCommandOf,
	spawnedBy,
	spawnedSessionIds,
	isRoutineWorker,
	spawnedWorker,
	type SpawnedWorker,
	TaskNamedLine,
	terminatedBy,
	useEndedSpawns,
	usePreloadSenderHosts,
	useWorkerUpdateIndex,
	waitingSpawns,
	WorkerUpdateIndexContext,
	BatchedReportsContext,
	type BatchedReports,
	placeBatchedReports,
	ReportsLine,
	SubagentSessionsContext,
	type WorkerUpdate,
	type WorkerUpdateIndex,
	WorkerUpdateRows,
	workerUpdatesOf,
	isOpeningBrief,
	OpeningBrief,
	ChatProject,
	NewChatOffer,
	OpeningBriefTitle,
	openingBriefTitle,
} from "./WorkerUpdates";
import { cssEase, EASE_DRAWER, EASE_OUT, MOTION_MS, MOTION_S } from "@/lib/motion";
import { AutomationMessage, ChatReviewerProvider, isUserAction, pullRequestBursts, pullRequestFeedbackOf, ReplacedNotice, SteeredAutomation, steeredAutomationOf, SteeredBrowserFeedback, steeredBrowserFeedback, type PullRequestRef } from "./AutomationMessage";
import { samePullRequest } from "../../../../../packages/shared/chat/pull-request-automation";
import { indexSplitReplies } from "../../../../../packages/shared/chat/split-replies";
import { SLACK_NEEDED_EVENT, slackPlaceOf } from "../../../../../packages/shared/chat/slack";
import { accountFailure, daemonTurnIds, drawnText, isDeliveredSteer, isHumanSteer, isSlackRecord, joiningAnswer, offeredReplies, replacedBotNotices, saidAfter, shownWakeItems, turnFacts, turnOwnPlan, turnStanding, turnUpdates, userAwaits, withWholeText } from "./background-turns";
import { HumanMessageEditor } from "./HumanMessageEditor";
import { ChatLinkProvider, ChatSubagentLinks, ComposerLinkProvider } from "./ChatMarkdown";
import { admitArrivals, ChatEntrance, createChatEntranceGate, isChatQuiet } from "./chat-entrance";
import { notRendered, pageHidden } from "../../lib/page-hidden";
import { ChatImageSourceProvider } from "./chat-image-source";
import type { AgentSwitchProps } from "./AgentSwitchPicker";
import type { ComposerPromptSuggestion } from "./ComposerEditor";
import { ChatTokenSkills } from "./sentComposerTokens";
import { ComposerChipSourcesContext, type ComposerChipSources } from "./ComposerChip";
import { ChatComposer, type ChatComposerHandle, type ComposerMentionSource, type StoredComposerAttachment } from "./ChatComposer";
import type { ComposerReferenceSource } from "./composerSuggest";
import type { ComposerChatPlace } from "./ComposerSessionSource";
import type { ComposerMention } from "../../lib/cloud-mentions";
import { ContextMeter } from "./ContextMeter";
import { stagedAttachmentParts, attachmentName } from "./messageAttachments";
import type { QueuedMessageEditOptions } from "../../types/conversation";
import { QueuedMessageDock, QueuedRelaySurround, type QueuedMessage, type QueuedRelay } from "./QueuedMessageDock";
import { LOCAL_TURN_PREFIX, type CloudSteerOutcomes, type PreparedSend } from "../../lib/cloud-sent-messages";
import { isDefaultBranchUnresolvedError, SessionStartup, StartupErrorDetail, startupStatusLabel } from "./SessionStartup";
import { ActivityRun } from "./ActivityRun";
import { SubagentPanel, type SubagentPanelHost } from "./SubagentPanel";
import { OpenSubagentContext, SubagentsBubble, SubagentTeam } from "./SubagentTeam";
import { isSubagentLaunch, isSubagentSpawn, isUnfinished, launchedSession, partitionSubagentSteps, readSubagent, subagentEntries, subagentEntryId, unloadedSubagents, withLaunchHarness, withSpawnedSessions, type SessionReport, type SubagentRef, type SubagentSession } from "./subagent-team";
import { aoActionName, dropRepeatedTerminations, isFailedSpawn, isOrdinaryActivity, isStandaloneSessionRename, repeatedClaims } from "./activity-action";
import { isFailedCall } from "./activity-command";
import { TurnPlan } from "./TurnPlan";
import { ComposerModeItems, TurnSettingsBar, type ApprovalModeLimits } from "./TurnSettingsBar";
import { ElicitationDock, ElicitationHistory, questionAnnouncement, QueuedAnswers } from "./ElicitationDock";
import { asksInTimeline, BotQuestion, BotQuestionCard } from "./BotQuestionCard";
import { ReviewQuestionCard } from "./ReviewQuestion";
import { reviewOffer } from "../../lib/review-offer";
import { useBotCall } from "./BotWorkingBubble";
import { bubbleColumnRef } from "./chatBubble";
import { ChatLoginBand, type ChatLoginBandProps } from "./ChatLoginBand";
import { ImportedAgentBlocked, ReauthBanner, ThreadStateBanner, VersionSwitchChip } from "./ChatStatusBanners";
import { HostAwayBanner } from "../HostOfflineStatus";
import type { AgentBlock } from "../../lib/session-import";
import type { OutgoingAttachment } from "../../lib/attachment-uploads";
import { UsageLimitNotice, UsageLimitRow } from "./UsageLimitNotice";
import { UsageLimitSwitchHint } from "./UsageLimitSwitchHint";
import {
	ArtifactNotesCards,
	openArtifactNote,
	releaseCarriedArtifactComments,
	remarkCarriedArtifactComments,
	settleCarriedArtifactComments,
	setCarriedByMessage,
	type CarriedByMessage,
	forgetCarriedByMessage,
	readCarriedByMessage,
	heldArtifactNoteIds,
	artifactNoteSignatures,
	unchangedArtifactNoteIds,
	provideLiveArtifactMessages,
	takeSessionArtifactComments,
	useSessionArtifactNotes,
	type CarriedArtifactComments,
	type SessionArtifactNotes,
} from "./ArtifactNotesCards";
import { AgentSwitchCoachmark } from "./AgentSwitchCoachmark";
import { markAgentSwitched } from "../../lib/agent-switch-coachmark";
import { SessionOwnerCrumb } from "../SessionOwnerCrumb";
import {
	activeTurn,
	activityPlan,
	answeredQuestionRequestId,
	can,
	isCompaction,
	orchestratorModeMarker,
	pendingV2MarkerId,
	isSteer,
	fullQueuedTurnOrder,
	hiddenTimelineTurnIds,
	isUserQueuePrompt,
	needsReauth,
	queuedTurnIds,
	turnsThatDidWork,
	type BatchedDelivery,
	type ConversationPlan,
	type ConversationSnapshot,
	type ControllerState,
	type ChatConfigOption,
	type ChatConfigOptionValue,
	type ChatModel,
	type ChatSkill,
	type ChatSteerOutcome,
	type ChatEditOutcome,
	type ConversationActivity,
	type ConversationBranchPoint,
	latestPendingInteraction,
	outlivesTurn,
	providerLive,
	type ConversationContentSummary,
	type ConversationItem,
	type ConversationMessage,
	type ConversationTurn,
	type ConversationUsageLimit,
	type DiffFile,
	type TurnArtifactChange,
	type TurnDiff,
	type TurnSettings,
} from "../../types/conversation";

const NO_SKILLS: ChatSkill[] = [];

const CHAT_FONT_SIZE_DEFAULT = 14;
const SAVED_QUEUE_EDIT_HOLD_MS = 3000;

/**
 * What a surface's onSend resolves to when the message went somewhere other
 * than the main transcript (a /btw question opens a side chat), so sending it
 * does not move the reader to the end of the main transcript.
 */
export const SENT_OUTSIDE_TRANSCRIPT = Symbol("chat.sentOutsideTranscript");

/** Codes that refuse a send before the daemon accepted anything. */
const SEND_REJECTIONS = new Set<string>(SEND_REJECTION_CODES);

export { CONTINUE_STOPPED_TURN_PROMPT } from "./continue-prompt";

/** The latest turn that still counts is one the user stopped. */
export function continuableTurnId(snapshot: ConversationSnapshot): string {
	return snapshot.continueTurnId ?? "";
}

export interface ChatRetryControl {
	retry: (turnId: string) => void | Promise<unknown>;
	/**
	 * Resume after a usage limit when the composer has another agent picked: the chat moves
	 * to it and carries on there. Without it, Resume replays the prompt on the agent that hit the limit.
	 */
	resumeOnPick?: (turnId: string) => void | Promise<unknown>;
	/** What Resume carries on with now, when the composer has another agent or model picked than the one at its limit. */
	resumeOn?: string;
	pending?: boolean;
	error?: string;
	turnId?: string;
	setAutoResume?: (turnId: string, enabled: boolean) => void | Promise<unknown>;
	autoResumePending?: boolean;
	autoResumeError?: string;
	autoResumeTurnId?: string;
}

type ReviewerTerminalTarget = Extract<TerminalTarget, { kind: "reviewer" }>;
type ShellTerminalTarget = Extract<TerminalTarget, { kind: "shell" }>;
type WorkspaceTab = { key: string; content: ReactNode; onSelect: () => void; onClose?: () => void; menu?: TabMenuSpec };
type ChatAuxiliaryTab =
	| { key: string; kind: "reviewer"; terminal: { handleId: string; harness: string } }
	| { key: string; kind: "reviewer-chat"; terminal: { reviewId: string; harness: string } }
	| { key: string; kind: "shell"; terminal: ShellTerminal }
	| { key: string; kind: "workspace"; tab: WorkspaceTab };

// The tab strip re-renders with every session view update. A shell tab only
// changes with its shell or selection, so it skips the rest; with a dozen
// tabs this is most of the strip's render work.
const ShellTerminalTabEntry = memo(function ShellTerminalTabEntry({
	tabKey,
	shell,
	isActive,
	onSelect,
	onClose,
	onRename,
	stripShells,
}: {
	tabKey: string;
	shell: ShellTerminal;
	stripShells: readonly ShellTerminal[];
	isActive: boolean;
	onSelect: (handleId: string) => void;
	onClose: (handleId: string) => void;
	onRename?: (handleId: string, title: string) => void;
}) {
	return (
		<DraggableWorkspaceTab value={tabKey}>
			<ShellTerminalTab
				appearance="connected"
				isActive={isActive}
				onClose={() => onClose(shell.handleId)}
				onRename={onRename ? (title) => onRename(shell.handleId, title) : undefined}
				onSelect={() => onSelect(shell.handleId)}
				shell={shell}
				stripShells={stripShells}
			/>
		</DraggableWorkspaceTab>
	);
});

const isMac = isMacPlatform();

type MessageEditDraft = ChatDraftInlineEdit;

/** The excerpts and file references a local echo carries, as its message's content. */
export function localEchoContent(echo: Pick<ConversationLocalEcho, "excerpts" | "fileReferences">): ConversationContentSummary[] {
	return [
		...(echo.excerpts ?? []).map((excerpt) => ({
			annotationId: excerpt.id, annotationOrder: excerpt.order,
			type: "excerpt",
			text: excerpt.text,
			comment: excerpt.comment,
			sourceConversationId: excerpt.conversationId,
			sourceMessageId: excerpt.messageId,
			sourceRevision: excerpt.revision, snapshot: excerpt.snapshot,
		})),
		...(echo.fileReferences ?? []).map((fileReference) => ({ type: "file_reference", fileReference, annotationId: fileReference.id, annotationOrder: fileReference.order })),
	];
}

/**
 * A stream refresh replaces the complete snapshot object. Queue prompts do not
 * change while a running turn emits output, so retain the previous list when its
 * contents are equal and avoid redrawing the dock and composer subtree.
 */
function useQueuedMessages(snapshot: ConversationSnapshot, excludeTurnId?: string): QueuedMessage[] {
	const previous = useRef<QueuedMessage[]>([]);
	return useMemo(() => {
		const messagesByTurn = new Map(
			snapshot.items
				.filter((item): item is ConversationMessage => isUserQueuePrompt(item) && Boolean(item.turnId))
				.map((message) => [message.turnId as string, message]),
		);
		const next = snapshot.turns.flatMap((queuedTurn) => {
			if (queuedTurn.state !== "queued" || queuedTurn.id === excludeTurnId) return [];
			const message = messagesByTurn.get(queuedTurn.id);
			return message ? [{ turnId: queuedTurn.id, message, ...(queuedTurn.id.startsWith(LOCAL_TURN_PREFIX) ? { pending: true } : {}), ...(queuedTurn.resetContext ? { resetContext: true } : {}) }] : [];
		});
		const current = previous.current;
		if (
			current.length === next.length &&
			current.every(
				(entry, index) =>
					entry.turnId === next[index]?.turnId && entry.resetContext === next[index]?.resetContext && sameContent(entry.message, next[index]?.message),
			)
		) {
			return current;
		}
		previous.current = next;
		return next;
	}, [excludeTurnId, snapshot.items, snapshot.turns]);
}

const NO_QUEUED_RELAYS: QueuedRelay[] = [];
const queuedRelayKey = (relay: QueuedRelay) => relay.turnId;

/**
 * Queued turns that hold only what someone else sent (another agent's message,
 * a PR event), in send order. The dock lists them with the user's own, so the
 * timeline leaves them out until they start. A turn holding anything else, such
 * as what the user did through AO, stays in the timeline.
 */
function useQueuedRelays(snapshot: ConversationSnapshot, enabled: boolean, excludeTurnId?: string): QueuedRelay[] {
	const relays = useMemo(() => {
		if (!enabled) return NO_QUEUED_RELAYS;
		const delivered = new Set((snapshot.batchedDeliveries ?? []).map((delivery) => delivery.turnId));
		const queued = snapshot.turns
			.filter((turn, index) => turn.state === "queued" && index > 0 && turn.id !== excludeTurnId && !delivered.has(turn.id))
			.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
		if (queued.length === 0) return NO_QUEUED_RELAYS;
		const messages = new Map<string, ConversationMessage[]>(queued.map((turn) => [turn.id, []]));
		const drawnElsewhere = new Set<string>();
		for (const item of snapshot.items) {
			const held = item.turnId ? messages.get(item.turnId) : undefined;
			if (!held) continue;
			if (item.kind === "message" && item.role === "user" && !item.continuation && !isUserQueuePrompt(item) && (!isUserAction(item) || relayedVia(item)) && !isOrchestratorGreetingNote(item)) held.push(item);
			else drawnElsewhere.add(item.turnId!);
		}
		return queued.flatMap((turn) => {
			const held = messages.get(turn.id)!;
			return held.length > 0 && !drawnElsewhere.has(turn.id) ? [{ turnId: turn.id, messages: held }] : [];
		});
	}, [enabled, excludeTurnId, snapshot.batchedDeliveries, snapshot.items, snapshot.turns]);
	return useStableList(relays, queuedRelayKey, sameContent);
}

/** A request to open find in chat; see ChatWorkspaceProps.findRequest. */
export type ChatFindRequest = { id: string; query: string; messageId?: string };

export interface ChatWorkspaceProps {
	onAddToSideChat?: (excerpt: ChatDraftExcerptReference) => void | Promise<void>;
	/** The inspector tab that shows one subagent's conversation. Without it, a subagent opens inline. */
	subagentPanel?: SubagentPanelHost;
	checkingSideChatAvailability?: boolean;
	annotationNavigationRequest?: { id: string; text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number; activitySequence?: number };
	/** Called once the chat applied annotationNavigationRequest, so its owner drops it rather than have a later mount replay it. */
	onAnnotationNavigationHandled?: (id: string) => void;
	/**
	 * Opens find in chat with this query, its first match in messageId: a
	 * session search result handing its search to the session it opens. A new
	 * id opens it again.
	 */
	findRequest?: ChatFindRequest;
	/** Called once the chat applied findRequest, so its owner drops it rather than have a later mount open find again. */
	onFindRequestHandled?: (id: string) => void;
	snapshot: ConversationSnapshot;
	promptSuggestion?: ComposerPromptSuggestion;
	/** Drawn after the last turn, above the prompt spacer: the session's pending browser approval. */
	timelineEnd?: ReactNode;
	/** Drawn before the first turn, such as a bot's setup answers. */
	timelineStart?: ReactNode;
	/** Draws `timelineStart` even while older messages are still unread, such as a bot's open setup question. */
	timelineStartWithOlder?: boolean;
	/** Leaves the composer out, such as while a bot's setup questions are open. */
	hideComposer?: boolean;
	/** Renderer-owned state identity; the snapshot's sessionId remains the daemon wire ID. */
	uiSessionId?: string;
	/** Durable draft owner for a conversation that is not a worker session. */
	draftOwner?: ChatDraftScope;
	/** The session title from the sidebar (matches what users see in the left sidebar) */
	sessionTitle?: string;
	/** The AO role using this shared conversation surface. */
	sessionRole?: SessionKind;
	/** The app is in Orchestrator V2, so an orchestrator chat shows only the user's own turns. */
	orchestratorV2?: boolean;
	/** The chat always runs in one permission mode (a V2 orchestrator whose agent can run bypassed): no permission control. */
	permissionsFixed?: boolean;
	/** The turns AO opened, read before a view dropped their opening messages; read from the snapshot when not given. */
	wakeTurnIds?: ReadonlySet<string>;
	/** Host-specific proxy origin for images and staged attachments. */
	assetBaseUrl?: string;
	/** Session ID used to load staged attachment previews when different from snapshot.sessionId (e.g. a prepared worktree). */
	assetSessionId?: string;
	/** Selected remote host, even while its connection has no proxy origin. */
	remoteHostId?: string;
	sessionLinkSourceKind?: "cloud";
	/** Session-level actions owned above the conversation surface. */
	headerActions?: ReactNode;
	/** Agent-session actions on the primary chat tab (interface switch, handoff). */
	sessionTabAction?: ReactNode;
	/** Pinned beside the tab strip, before the workspace topbar actions. */
	tabStripAction?: ReactNode;
	/** File tabs coordinated by SessionView, appended to the native chat tab strip. */
	workspaceTabs?: WorkspaceTab[];
	workspaceTabActions?: ReactNode;
	workspaceActiveTabKey?: string;
	/** Session-owned order shared with the terminal UI surface. */
	auxiliaryTabOrder?: string[];
	onAuxiliaryTabOrderChange?: (keys: string[]) => void;
	/** Suppress a transient stopped snapshot while a mode handoff installs Chat. */
	controllerTransitioning?: boolean;
	/** The handoff is an account move: the chat stays as it is, with no arrival chrome. */
	accountMoving?: boolean;
	accountMoveQueues?: boolean;
	/** The conversation is still being read on a plain open or navigation: no startup shimmer. */
	loadingQuietly?: boolean;
	/** The history hasn't been read yet and may hold messages: arrive as in a chat that has some, never greet it as a new one. */
	historyPending?: boolean;
	/** The chat's history has not been read, or that failed, so an empty chat is not known to be new. */
	historyUnknown?: boolean;
	/**
	 * The chat opens on a stand-in while an existing session's conversation is
	 * read. Read at mount: the composer starts docked at its final size and stays
	 * there, without the arrival chrome historyPending brings.
	 */
	historyUnread?: boolean;
	/**
	 * A stopped agent is being resumed after the chat opened. Unlike a mode
	 * handoff, the history is final, so it stays readable; only sending waits.
	 */
	agentResuming?: boolean;
	startingSteps?: readonly SessionProvisionStep[];
	settingsReady?: boolean;
	/** The agent's own settings have not arrived; the bar shows the saved ones, disabled. */
	settingsLoading?: boolean;
	settingsHeld?: boolean;
	allowDeviceCatalog?: boolean;
	/** The model this chat's agent last reported running, named while its settings load. */
	lastModel?: string;
	/** Freeze agent-owned Chat controls while a durable session mutation owns input. */
	agentInputDisabled?: boolean;
	/** Fence new agent work without blocking decisions required by the current turn. */
	newWorkDisabled?: boolean;
	/**
	 * A boat or Freestyle cloud orchestrator being created, before its session exists:
	 * drawn as that session's in-place start (prompt suggestions and the queue
	 * placeholder) so the handoff to it changes nothing on screen.
	 */
	pendingInPlaceStart?: boolean;
	reviewerTerminal?: { handleId: string; harness: string };
	onOpenReviewerTerminal?: (target: { handleId: string; harness: string }) => void;
	reviewerChat?: { reviewId: string; harness: string };
	onOpenReviewerChat?: (target: { reviewId: string; harness: string }) => void;
	/** A typed reviewer owns the body while this worker surface remains mounted. */
	reviewerChatSelected?: boolean;
	/** The parent surface owns the shared session tab strip. */
	hideHeader?: boolean;
	/** Reviewer and other secondary chats must not add a page-level heading. */
	primarySessionSurface?: boolean;
	inlineHeader?: boolean;
	/** Older durable history is available but not loaded into the DOM yet. */
	hasOlder?: boolean;
	loadingOlder?: boolean;
	onLoadOlder?: () => void;
	/** The surface's onSend forwards transcript excerpts. Without it, "Add to
	 * chat" is hidden so a selection cannot be cleared from the draft unsent. */
	excerptsEnabled?: boolean;
	/** Whether this person can prompt the agent: without it, a selection offers no way to ask the agent (only Comment, where there are comments). */
	canAskAgent?: boolean;
	fileReferencesEnabled?: boolean;
	fileReferenceDelivery?: import("../../../shared/chat-file-reference").FileReferenceDelivery;
	messageByteLimit?: number;
	freshSessionEnabled?: boolean;
	onSend?: (
		text: string,
		attachments?: { mimeType: string; data: string }[],
		clientMessageId?: string,
		excerpts?: ChatDraftExcerptReference[],
		fileReferences?: ChatFileReference[],
		/** With text delivery, the message as typed, before its file captures were inlined into `text`. */
		displayText?: string,
		/** The people and teams the message mentions. */
		mentions?: ComposerMention[],
		resetContext?: boolean,
	) => void | Promise<unknown>;
	/** People and teams in the composer's @ menu (a shared Cloud session). */
	composerMentions?: ComposerMentionSource;
	/** Sessions, pull requests and changed files in the composer's @ menu (a local session). */
	composerReferences?: ComposerReferenceSource;
	/** A chat with no session yet that will start in Cloud. */
	startsInCloud?: boolean;
	/** The project a chat with no session yet will start in. */
	startsInProjectId?: string;
	composerBots?: readonly ComposerBot[];
	/** Shown beside the conversation, under the tabs: a shared Cloud chat's open aside. */
	sidePane?: ReactNode;
	/**
	 * Open the chat at this message: scroll to it and give it a brief glow
	 * (opening a mention). A new key asks again; onFocusMessageDone reports
	 * that it was shown, or could not be.
	 */
	focusMessage?: { messageId: string; key: string | number };
	onFocusMessageDone?: (key: string | number) => void;
	onDecide?: (requestId: string, decisionId: string) => void;
	onResolveInput?: (
		requestId: string,
		action: "accept" | "decline" | "cancel",
		content?: Record<string, unknown>,
	) => Promise<unknown> | void;
	onInterrupt?: () => void;
	/** Whether this person may stop the running turn at all: false hides Stop. */
	canInterrupt?: boolean;
	/** Stop was accepted for the running turn and the agent is still winding it down. */
	stoppingTurn?: boolean;
	/**
	 * Continues the latest turn after the user stopped it, sending
	 * CONTINUE_STOPPED_TURN_PROMPT as a continuation. Offered on the composer's
	 * button while that turn is the latest and nothing is running.
	 */
	onContinueTurn?: () => Promise<unknown> | void;
	commandError?: string;
	/** The raw failure behind commandError, shown folded under it. */
	commandErrorDetail?: string;
	onResumeAgent?: () => void | Promise<unknown>;
	connectorsMenu?: (fullscreenSurface: HTMLElement | null) => ReactNode;
	connectorDock?: ReactNode;
	goalDock?: ReactNode;
	resumingAgent?: boolean;
	resumeError?: string;
	/** resumeError says another app still holds this chat. */
	resumeOpenElsewhere?: boolean;
	onOpenShell?: () => void;
	openingShell?: boolean;
	shellError?: string;
	/** Open an HTTP(S) link in this session's AO Browser panel. */
	onLinkOpen?: (url: string) => void;
	hostLocalLinks?: boolean;
	onSessionLinkOpen?: (url: string, options?: SessionOpenOptions) => void;
	/** Opens a PR link in the PR view of the session that owns it; false when none does. */
	onPullRequestOpen?: (url: string) => boolean;
	/** A send or decision is in flight. */
	busy?: boolean;
	/** The provider's model catalog. Empty hides the model control. */
	models?: ChatModel[];
	/** Catalog provenance; configured gateways may omit model effort capabilities. */
	catalogSource?: string;
	/** True when the catalog came from a custom endpoint, even when it returned a model list. */
	customEndpointCatalog?: boolean;
	/** Makes the model control one picker for agent, model and effort. */
	agentSwitch?: AgentSwitchProps;
	/** A line above the chat box, such as a switch waiting for the next message. */
	composerNotice?: ReactNode;
	/**
	 * Locks the chat box with this placeholder, as while someone else in a
	 * shared session is writing to the agent. Decisions the current turn needs
	 * stay available.
	 */
	composerLockedPlaceholder?: string;
	/** Someone else's draft shown in place of the chat box, which keeps its own text; its argument puts the caret back in the box. */
	composerReader?: (focusComposer: () => void) => ReactNode;
	/** Draws waiting messages in the chat, tagged "after this turn", instead of above the chat box. */
	queuedInChat?: boolean;
	/** Whether this person may steer a waiting message; every one by default. */
	canSteerQueuedMessage?: (message: ConversationMessage) => boolean;
	/** What a steered message then runs with, said on its Steer. */
	steerHint?: string;
	/** Whether this person may answer what a turn's agent asks for; everyone by default. */
	canAnswerRequest?: (request: ConversationActivity) => boolean;
	/** Overrides the ordinary empty-chat hint, without changing artifact or orchestrator guidance. */
	emptyComposerPlaceholder?: string;
	sendBlockedReason?: string;
	/** The snapshot is a saved copy, so its controller state says nothing about the agent now. */
	savedCopy?: boolean;
	/** The host missed its checks and this chat's last read failed: say it is reconnecting, not that the read broke. */
	hostAway?: boolean;
	importBlock?: AgentBlock;
	/** Every edit of the chat box's draft text or move of its caret. */
	onComposerInput?: (text: string, caret?: number, hadText?: boolean) => void;
	/** Text pasted into the chat box, told just before it lands in the draft. */
	onComposerPaste?: (text: string) => void;
	onComposerCleared?: () => void;
	/**
	 * Shows the turn settings (model, effort, mode) read-only, as for someone
	 * in a shared session whose owner sets them.
	 */
	settingsLocked?: boolean;
	settingsLockedReason?: string;
	/** The AO session this surface renders for. Used to attach the reviewer pane. */
	session?: WorkspaceSession;
	/** Refresh the owning workspace cache after the shared primary tab is renamed. */
	onSessionRenamed?: () => void | Promise<void>;
	/** The selected reviewer pane. Kept even while its tab is temporarily unavailable. */
	reviewerTarget?: ReviewerTerminalTarget;
	/** Switch the active tab back to the chat timeline. */
	onSelectChat?: () => void;
	/** This session's standalone shells, rendered as tabs after the reviewer. */
	shellTerminals?: ShellTerminal[];
	/** The selected shell pane, if any. Mirrors reviewerTarget. */
	shellTarget?: ShellTerminalTarget;
	onSelectShellTerminal?: (handleId: string) => void;
	onCloseShellTerminal?: (handleId: string) => void;
	onRenameShellTerminal?: (handleId: string, title: string) => void;
	/** Daemon readiness for the reviewer terminal pane. */
	daemonReady?: boolean;
	/** Resolved color theme for the reviewer terminal pane. */
	theme?: "light" | "dark";
	/** `picked` names the setting the user chose from its own menu; other changes echo the shown settings. */
	onChooseSettings?: (settings: TurnSettings, picked?: keyof TurnSettings) => void;
	/** `null` forgets the project's remembered mode. */
	onRememberPermissions?: (mode: ApprovalMode | null) => Promise<unknown> | void;
	showApprovalMode?: boolean;
	approvalModes?: ApprovalMode[];
	/** Approval modes the session allows that the selected model cannot run. */
	approvalModeLimits?: ApprovalModeLimits;
	rememberPermissionsPending?: boolean;
	rememberPermissionsError?: string;
	rememberedPermissionMode?: ApprovalMode;
	/** The mode every project starts in, for an agent that has one. */
	appPermissionMode?: ApprovalMode;
	/** Saves the mode every project starts in; `null` clears it. */
	onRememberForAllProjects?: (mode: ApprovalMode | null) => Promise<unknown> | void;
	/** Live provider-owned options, such as ACP model, effort, mode, and fast mode. */
	configOptions?: ChatConfigOption[];
	onChooseConfigOption?: (
		optionId: string,
		value: ChatConfigOptionValue,
	) => Promise<unknown> | void;
	configOptionPending?: boolean;
	configOptionError?: string;
	/** Summarize earlier history to reclaim context. */
	onCompact?: () => void | Promise<unknown>;
	/** A compaction is running provider-side. It takes seconds, not milliseconds. */
	compacting?: boolean;
	/** Why compaction is not available right now, from the daemon's typed refusal. */
	compactUnavailable?: string;
	/** What compacting does, when it is not the agent's own compaction (a Cloud chat restarts the agent from a summary). */
	compactNote?: string;
	/**
	 * Discard a turn and everything after it, restoring the worktree too when the
	 * confirmation listed its files, whose preview's planId is filePlanId. Absent
	 * means the agent cannot undo, and the affordance is not drawn at all rather
	 * than shown and then refused.
	 */
	onRollback?: (turnId: string, filePlanId?: string) => void | Promise<unknown>;
	/** Lists the files a rollback would restore. Absent means only the conversation is rolled back. */
	onPreviewRollback?: (turnId: string) => Promise<RollbackPreview>;
	rollbackPending?: boolean;
	rollbackError?: string;
	/** Opens the session Files inspector from a turn's changed-files Review control. */
	onOpenFiles?: () => void;
	/** Opens the Files inspector focused on one changed path. */
	onOpenFile?: (path: string, line?: number) => void;
	/** Opens a chat file path in the OS default app on local desktop (e.g. Cmd/Ctrl-click). */
	onOpenFileDefault?: (path: string) => void | Promise<void>;
	/** Opens one of the session's artifacts in the inspector's Artifacts tab, by its artifact path. */
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void;
	onOpenFileAnnotation?: OpenFileAnnotation;
	/**
	 * Resolves sent file references where the daemon cannot (a Cloud session).
	 * With text delivery, references are resolved and opened only through it.
	 */
	fileAnnotationResolver?: FileAnnotationContextValue["resolver"];
	/**
	 * Re-dispatch a failed turn's durable prompt as a new turn. Offered only for
	 * eligible failed human turns, so the affordance is drawn on the failed-turn
	 * boundary and never for a turn that is running or already succeeded.
	 */
	retryControl?: ChatRetryControl;
	/** Create a conversation branch by replacing a prior human prompt. */
	onEditMessage?: (
		turnId: string,
		text: string,
		clientMessageId?: string,
	) => void | ChatEditOutcome | Promise<ChatEditOutcome | void>;
	editMessagePending?: boolean;
	editMessageError?: string;
	/** Switch the visible conversation to another branch. */
	onActivateBranch?: (branchId: string) => void | Promise<unknown>;
	activateBranchPending?: boolean;
	activateBranchDisabled?: boolean;
	activateBranchTarget?: string;
	activateBranchError?: string;
	/** The provider's skills. Empty leaves `/` an ordinary character. */
	skills?: ChatSkill[];
	/** The agent's skills are still being read; the `/` menu says so instead of staying shut. */
	skillsLoading?: boolean;
	/** The agent's skills could not be read and none are cached. */
	skillsFailed?: boolean;
	/** Why the skills could not be read. */
	skillsError?: string;
	/** Asks for the skills again after a failure. */
	onRetrySkills?: () => void;
	/** Worktree paths offered for `@`. */
	filePaths?: string[];
	/** The workspace host compares paths without case (Windows), so chat links resolve a case-only match. */
	filePathsCaseInsensitive?: boolean;
	/** Told what follows "@" in the composer, for files that are searched rather than listed (see ChatComposer). */
	onFileQuery?: (query: string, folder?: string) => void;
	/** Something the chat will run in is still starting (a Cloud sandbox started ahead of the brief): the composer shows it. */
	composerStarting?: boolean;
	/** The path list was capped by the daemon rather than being all of them. */
	filePathsTruncated?: boolean;
	filePathsLoading?: boolean;
	/** Renderer-only human messages awaiting their exact durable counterpart. */
	localEchos?: ConversationLocalEcho[];
	/**
	 * A send this surface made was accepted, but the turn it starts is not in the
	 * snapshot yet. For a surface without local echoes (Cloud), which tell this
	 * themselves.
	 */
	sendAwaitingTurn?: boolean;
	/**
	 * Writes staged images into the worktree and answers with the paths the agent
	 * can open. Absent means no attach control is offered — the fixture preview has
	 * no worktree to write into.
	 */
	onStageAttachments?: (attachments: OutgoingAttachment[], signal?: AbortSignal) => Promise<string[]>;
	/** Releases or renews the leases of files staged for the draft; see ChatComposer. */
	onUpdateAttachmentLeases?: UpdateAttachmentLeases;
	/** Staged files are uploaded to AO Cloud, up to maxBytes each; see ChatComposer. */
	cloudAttachments?: { maxBytes: number };
	/** The provider negotiated native image prompt blocks. */
	nativeImages?: boolean;
	/**
	 * Deliver guidance into the turn already running, instead of queueing a message
	 * behind it. Absent means this harness cannot steer and no control is drawn —
	 * Claude answers `CHAT_STEER_UNSUPPORTED`, and an affordance that only ever fails
	 * is worse than none.
	 */
	onSteer?: (
		text: string,
		attachments?: { mimeType: string; data: string }[],
		clientMessageId?: string,
		recoverOnly?: boolean,
		/** The people and teams the steer mentions. */
		mentions?: ComposerMention[],
		/** The chat excerpts the steer replies to. */
		excerpts?: ChatDraftExcerptReference[],
	) => Promise<ChatSteerOutcome | void>;
	sendPending?: boolean;
	steerPending?: boolean;
	/** Why the last steer was refused, from the daemon's typed answer. */
	steerRefusal?: string;
	/**
	 * Steers a queued message into the running turn (the queue's Steer). Absent means this
	 * chat cannot, and the queue offers no Steer: a Steer that reached nothing would show the
	 * message as steered while it stayed queued.
	 */
	onPromoteQueuedTurn?: (turnId: string) => Promise<unknown>;
	/**
	 * Why the last steer of a queued message failed, by its turn, from the host's durable
	 * record (a Cloud chat's events), so the row says so after a remount too.
	 */
	queuedSteerErrors?: Readonly<Record<string, string>>;
	/**
	 * Queued messages the host's record shows being steered (a Cloud chat's events). With it the
	 * snapshot already holds a steer from the moment it is sent: a person's in the running turn,
	 * any other in the queue, marked steering. Without it (a local chat) this chat draws both.
	 */
	steeringQueuedTurnIds?: ReadonlySet<string>;
	steerOutcomes?: CloudSteerOutcomes;
	steerHistoryRead?: boolean;
	/** The ids this device sent messages and steers under, which the snapshot holds from the keypress. */
	sentMessageIds?: ReadonlySet<string>;
	onPrepareSend?: (clientMessageId: string, preview: PreparedSend) => (() => void) | undefined;
	onEditQueuedTurn?: (turnId: string, text: string, options?: QueuedMessageEditOptions) => Promise<unknown>;
	/** Which queued human messages onEditQueuedTurn can edit; every one when absent. */
	canEditQueuedMessage?: (message: ConversationMessage) => boolean;
	onCancelQueuedTurn?: (turnId: string) => Promise<unknown>;
	/** Which queued messages onCancelQueuedTurn can delete; every one when absent. */
	canCancelQueuedMessage?: (message: ConversationMessage) => boolean;
	onReorderQueuedTurns?: (turnIds: string[]) => Promise<unknown>;
	promoteQueuedTurnPendingTurnId?: string;
	/** The agent refused a steer for good: queued messages can start a turn, not join one. */
	steerUnsupported?: boolean;
	cancelQueuedTurnPendingTurnId?: string;
	editQueuedTurnPendingTurnId?: string;
	/** Replaces the turn settings bar, for a chat whose session does not exist yet. */
	draftSettings?: ReactNode;
	/** Shown under the composer, for a chat whose session does not exist yet. */
	draftNotice?: ReactNode;
	/**
	 * When the user sent the brief that started this chat. Until the first turn
	 * settles the chat reads as working from that moment, with no connecting banner.
	 */
	openingStartedAt?: string;
	/**
	 * The composer stays open while the opening brief creates the session, as
	 * its "queue a follow-up" placeholder says: what is typed, and Enter pressed
	 * on it, waits in the box for the surface to hand over (composerRef).
	 */
	followUpWhileOpening?: boolean;
	/** The composer, for a surface that hands its draft on (the new chat page). */
	composerRef?: MutableRefObject<ChatComposerHandle | null>;
	/** A tray tucked under the composer while the chat is empty, e.g. the new chat page's project picker. */
	composerTray?: ReactNode;
	/** Off where another flow owns an unanswered send, such as the new chat page's pending launch. */
	parkUnsentSends?: boolean;
	/** An empty header strip sits above: center the empty chat in the window, not below the strip. */
	centerInWindow?: boolean;
	welcomeHeading?: string;
	/** Shown above the empty chat's heading, such as a bot's mascot. */
	welcomeLead?: ReactNode;
	/** Off where the empty chat should offer no sample prompts, such as a bot's first page. */
	welcomePrompts?: boolean;
	/** The project has a setup script, so the start-up checklist lists that step. */
	showSetupStep?: boolean;
	/** Keep files the workspace cannot take yet in the composer, sent with the message. */
	holdAttachments?: boolean;
	onHeldAttachmentsChange?: ComponentProps<typeof ChatComposer>["onHeldAttachmentsChange"];
	/** Why this chat takes no files, for a draft that brought some (ChatComposer). */
	attachmentsRefusal?: string;
}

type ChatWorkspaceActivation =
	| { key: string; attempt: number; state: "active" }
	| { key: string; attempt: number; state: "failed"; reason: "obsolete" | "storage" };

function OfflineRemoteTerminal() {
	const { t } = useTranslation();
	return <div className="flex h-full items-center justify-center text-sm text-muted-foreground" role="status">{t("remote.hostOffline")}</div>;
}

const NO_ARTIFACT_NOTES: readonly SessionArtifactNotes[] = [];

/**
 * Do not mount any renderer draft owner until the daemon incarnation has
 * authoritatively claimed its storage scope. The activation transition itself
 * owns cleanup of the predecessor; callbacks from that obsolete surface can
 * then only fail closed against the successor lease. If storage alone fails,
 * Chat still mounts, but with an in-memory composer that owns no saved drafts.
 */
export function ChatWorkspace(props: ChatWorkspaceProps) {
	const { snapshot, session, draftOwner, uiSessionId = draftOwner?.sessionId ?? snapshot.sessionId } = props;
	const draftSessionId = draftOwner?.sessionId ?? uiSessionId;
	const draftIncarnation = draftOwner?.incarnation ?? session?.createdAt ?? uiSessionId;
	const draftScope = useMemo<ChatDraftScope>(
		() => ({ sessionId: draftSessionId, incarnation: draftIncarnation }),
		[draftIncarnation, draftSessionId],
	);
	const scopeKey = chatDraftScopeKey(draftScope);
	const arbitrate = Boolean(session?.createdAt || draftOwner);
	const [activationAttempt, setActivationAttempt] = useState(0);
	const [committedActivation, setCommittedActivation] = useState<ChatWorkspaceActivation>();
	const [welcomeHeadingSeed] = useState(() => Math.random());
	const retryDraftPersistence = useCallback(() => setActivationAttempt((attempt) => attempt + 1), []);

	const initialActivation = useMemo(() => {
		void activationAttempt;
		if (!arbitrate) return { state: "active" as const };
		const inspection = inspectChatDraftScope(draftScope);
		if (inspection.state === "needs-claim") {
			const result = activateChatDraftScope(draftScope);
			return result.ok
				? { state: "active" as const }
				: { state: "failed" as const, reason: result.reason };
		}
		return inspection;
	}, [activationAttempt, arbitrate, draftScope]);

	const matchedCommitted =
		committedActivation?.key === scopeKey && committedActivation.attempt === activationAttempt
			? committedActivation
			: undefined;

	useLayoutEffect(() => {
		if (!arbitrate || matchedCommitted || initialActivation.state !== "needs-replacement") return;
		const result = activateChatDraftScope(draftScope);
		if (!result.ok) {
			setCommittedActivation({ key: scopeKey, attempt: activationAttempt, state: "failed", reason: result.reason });
			return;
		}
		if (result.replaced) purgeFileAttachmentsForSession(draftScope.sessionId);
		setCommittedActivation({ key: scopeKey, attempt: activationAttempt, state: "active" });
	}, [activationAttempt, arbitrate, draftScope, initialActivation.state, matchedCommitted, scopeKey]);

	const activation = matchedCommitted
		? matchedCommitted
		: initialActivation.state === "needs-replacement"
			? undefined
			: initialActivation;

	if (!activation) {
		return (
			<section
				aria-label="Chat"
				className="cursor-chat-surface flex h-full min-h-0 flex-col [font-size:var(--chat-font-size)]"
				data-session-mode={snapshot.mode}
				style={{ "--chat-font-size": `${CHAT_FONT_SIZE_DEFAULT}px` } as CSSProperties}
			/>
		);
	}

	const obsolete = activation.state === "failed" && activation.reason === "obsolete";
	if (obsolete) {
		return (
			<section
				aria-label="Chat"
				className="cursor-chat-surface flex h-full min-h-0 flex-col items-center justify-center px-6 [font-size:var(--chat-font-size)]"
				data-session-mode={snapshot.mode}
				style={{ "--chat-font-size": `${CHAT_FONT_SIZE_DEFAULT}px` } as CSSProperties}
			>
				<div className="max-w-lg rounded-lg border border-border bg-card p-4">
					<p className="text-xs text-foreground" role="alert">
						This Chat view belongs to an older session incarnation. Reopen the current session to continue.
					</p>
				</div>
			</section>
		);
	}

	const draftPersistenceAvailable = activation.state === "active";
	return (
		<ChatWorkspaceContent
			key={scopeKey}
			{...props}
			draftScope={draftScope}
			draftPersistenceAvailable={draftPersistenceAvailable}
			onRetryDraftPersistence={draftPersistenceAvailable ? undefined : retryDraftPersistence}
			welcomeHeadingSeed={welcomeHeadingSeed}
		/>
	);
}

function ChatWorkspaceContent({
	onAddToSideChat,
	subagentPanel,
	checkingSideChatAvailability,
	annotationNavigationRequest,
	onAnnotationNavigationHandled,
	findRequest,
	onFindRequestHandled,
	snapshot: sourceSnapshot,
	promptSuggestion,
	timelineEnd,
	timelineStart,
	timelineStartWithOlder,
	hideComposer,
	sessionTitle,
	sessionRole = "worker",
	orchestratorV2 = false,
	permissionsFixed = false,
	wakeTurnIds,
	assetBaseUrl,
	assetSessionId,
	remoteHostId,
	sessionLinkSourceKind,
	headerActions,
	sessionTabAction,
	tabStripAction,
	workspaceTabs,
	workspaceTabActions,
	workspaceActiveTabKey,
	auxiliaryTabOrder,
	onAuxiliaryTabOrderChange,
	controllerTransitioning,
	accountMoving = false,
	accountMoveQueues = false,
	loadingQuietly,
	historyPending = false,
	historyUnknown = false,
	historyUnread = false,
	agentResuming = false,
	startingSteps,
	settingsReady = true,
	settingsLoading = false,
	settingsHeld = false,
	allowDeviceCatalog = false,
	lastModel,
	agentInputDisabled = false,
	newWorkDisabled = false,
	pendingInPlaceStart = false,
	reviewerTerminal,
	onOpenReviewerTerminal,
	reviewerChat,
	onOpenReviewerChat,
	reviewerChatSelected = false,
	hideHeader = false,
	primarySessionSurface = true,
	inlineHeader = false,
	session,
	onSessionRenamed,
	reviewerTarget,
	onSelectChat,
	shellTerminals,
	shellTarget,
	onSelectShellTerminal,
	onCloseShellTerminal,
	onRenameShellTerminal,
	daemonReady,
	theme,
	hasOlder,
	loadingOlder,
	onLoadOlder,
	excerptsEnabled = false,
	canAskAgent = true,
	fileReferencesEnabled = false,
	fileReferenceDelivery,
	messageByteLimit,
	onSend,
	freshSessionEnabled = false,
	onDecide,
	onResolveInput,
	onInterrupt,
	canInterrupt = true,
	stoppingTurn,
	onContinueTurn,
	commandError,
	commandErrorDetail,
	onResumeAgent,
	connectorsMenu,
	connectorDock,
	goalDock,
	resumingAgent,
	resumeError,
	resumeOpenElsewhere,
	onOpenShell,
	openingShell,
	shellError,
	onLinkOpen,
	hostLocalLinks,
	onSessionLinkOpen,
	onPullRequestOpen,
	busy,
	models,
	catalogSource,
	customEndpointCatalog,
	agentSwitch,
	composerNotice,
	composerLockedPlaceholder,
	composerReader,
	queuedInChat = false,
	canSteerQueuedMessage: maySteerQueuedMessage,
	steerHint,
	canAnswerRequest,
	onComposerPaste,
	onComposerCleared,
	emptyComposerPlaceholder,
	sendBlockedReason,
	savedCopy = false,
	hostAway = false,
	importBlock,
	settingsLocked = false,
	settingsLockedReason,
	onComposerInput,
	composerMentions,
	composerReferences,
	startsInCloud,
	startsInProjectId,
	composerBots,
	sidePane,
	focusMessage,
	onFocusMessageDone,
	onChooseSettings,
	onRememberPermissions,
	showApprovalMode,
	approvalModes,
	approvalModeLimits,
	rememberPermissionsPending,
	rememberPermissionsError,
	rememberedPermissionMode,
	appPermissionMode,
	onRememberForAllProjects,
	configOptions,
	onChooseConfigOption,
	configOptionPending,
	configOptionError,
	onCompact,
	compacting,
	compactUnavailable,
	compactNote,
	onRollback,
	onPreviewRollback,
	rollbackPending,
	rollbackError,
	onOpenFiles,
	onOpenFile,
	onOpenFileDefault,
	onOpenArtifact,
	onOpenFileAnnotation,
	fileAnnotationResolver,
	retryControl,
	onEditMessage,
	editMessagePending,
	editMessageError,
	onActivateBranch,
	activateBranchPending,
	activateBranchDisabled,
	activateBranchTarget,
	activateBranchError,
	skills,
	skillsLoading,
	skillsFailed,
	skillsError,
	onRetrySkills,
	filePaths,
	filePathsTruncated,
	filePathsLoading,
	filePathsCaseInsensitive,
	onFileQuery,
	composerStarting = false,
	localEchos: sourceEchos,
	sendAwaitingTurn = false,
	onStageAttachments,
	onUpdateAttachmentLeases,
	cloudAttachments,
	nativeImages,
	onSteer,
	sendPending,
	steerPending,
	steerRefusal,
	onPromoteQueuedTurn,
	queuedSteerErrors,
	steeringQueuedTurnIds,
	steerOutcomes,
	steerHistoryRead,
	sentMessageIds,
	onPrepareSend,
	onEditQueuedTurn,
	canEditQueuedMessage,
	onCancelQueuedTurn,
	canCancelQueuedMessage,
	onReorderQueuedTurns,
	promoteQueuedTurnPendingTurnId,
	steerUnsupported,
	cancelQueuedTurnPendingTurnId,
	editQueuedTurnPendingTurnId,
	draftSettings,
	draftNotice,
	openingStartedAt,
	followUpWhileOpening = false,
	composerRef,
	composerTray,
	parkUnsentSends = true,
	centerInWindow = false,
	welcomeHeading,
	welcomeLead,
	welcomePrompts = true,
	showSetupStep = true,
	holdAttachments,
	onHeldAttachmentsChange,
	attachmentsRefusal,
	draftScope,
	draftPersistenceAvailable,
	onRetryDraftPersistence,
	welcomeHeadingSeed,
}: ChatWorkspaceProps & {
	draftScope: ChatDraftScope;
	draftPersistenceAvailable: boolean;
	onRetryDraftPersistence?: () => void;
	welcomeHeadingSeed: number;
}) {
	const bot = Boolean(useContext(ChatBotIdentity));
	const { snapshot, localEchos, reactionEntries, joinedReactions } = useMemo(() => {
		if (!bot) return { snapshot: sourceSnapshot, localEchos: sourceEchos, reactionEntries: [], joinedReactions: [] };
		let batched: BatchedReports | undefined;
		return botTranscript(sourceSnapshot, sourceEchos, item => {
			if (sessionRole !== "orchestrator") return false;
			if (piggybackedUpdates(item).length) return true;
			if (!sourceSnapshot.batchedDeliveries?.length) return false;
			batched ??= placeBatchedReports(sourceSnapshot.batchedDeliveries, sourceSnapshot.items);
			return batched.under.has(item.id);
		});
	}, [bot, sourceSnapshot, sourceEchos, sessionRole]);
	const draftScopeKey = chatDraftScopeKey(draftScope);
	const uiSessionId = draftScope.sessionId;
	// The session's own chat is here for as long as it is mounted, so its artifacts bring no chat box of their own.
	useLayoutEffect(() => primarySessionSurface ? registerChatSurface(uiSessionId) : undefined, [primarySessionSurface, uiSessionId]);
	const activeRemoteHostId = remoteHostId ?? session?.hostId;
 const fileNavigationGeneration=useRef(0);
 useEffect(()=>{fileNavigationGeneration.current++;return ()=>{fileNavigationGeneration.current++}},[snapshot.sessionId,activeRemoteHostId,workspaceActiveTabKey]);
	const remoteCreateMux = useMemo(
		() => assetBaseUrl ? () => createTerminalMux(muxUrlFromApiBase(assetBaseUrl)) : undefined,
		[assetBaseUrl],
	);
	// The turn the daemon still holds open, whatever the controller is doing. It
	// gates history mutations (continue, rollback, edit, retry): the daemon refuses
	// them while a turn is open, even one settled on screen for a stopped controller.
	const durableTurn = activeTurn(snapshot);
	const canContinue = Boolean(onContinueTurn) && !durableTurn && !newWorkDisabled && Boolean(continuableTurnId(snapshot));
	const latestSettledTurn = snapshot.turns.findLast((entry) =>
		!entry.rolledBack && entry.state !== "queued" && entry.state !== "cancelled",
	);
	const retryableTurns = useMemo(() => retryableFailedTurns(snapshot, retrySourceTurnIds(snapshot)), [snapshot]);
	// Only the session's own chat takes notes: a reviewer's chat shares its session id.
	const notesHere = primarySessionSurface;
	const sessionNotes = useSessionArtifactNotes(snapshot.sessionId, activeRemoteHostId);
	const artifactNotes = notesHere ? sessionNotes : NO_ARTIFACT_NOTES;
	const notesHostRef = useRef(activeRemoteHostId);
	notesHostRef.current = activeRemoteHostId;
	// A file renamed while no view of it is open: its notes take the name it has now.
	const notedArtifacts = notesHere ? session?.artifactFiles : undefined;
	useEffect(() => {
		if (notedArtifacts) useArtifactCommentsStore.getState().follow(snapshot.sessionId, activeRemoteHostId, notedArtifacts);
	}, [activeRemoteHostId, notedArtifacts, snapshot.sessionId]);
	const chatLogin = useChatLogin({
		snapshot,
		retryable: retryableTurns,
		retryControl,
		hostId: activeRemoteHostId,
		cloud: Boolean(session?.cloud),
		newWorkDisabled: Boolean(newWorkDisabled),
	});
	const limitedTurn = latestSettledTurn?.state === "failed" && latestSettledTurn.usageLimit &&
		latestSettledTurn.providerTurnId && !latestSettledTurn.hasRetryAttempt &&
		!snapshot.turns.some((entry) => entry.retryOfTurnId === latestSettledTurn.id) &&
		(latestSettledTurn.hasHumanPrompt || latestSettledTurn.hasEventPrompt)
		? latestSettledTurn : undefined;
	// The primary Chat view wakes a sleeping provider in the background. Its
	// marker clears before the new controller is ready, so an intermediate
	// "stopped" snapshot is still part of that wake, not a crashed agent.
	const wakingFromHibernate = useRef(snapshot.controller.state === "hibernated");
	if (snapshot.controller.state === "hibernated") wakingFromHibernate.current = true;
	if (snapshot.controller.state === "ready" || snapshot.controller.state === "busy") wakingFromHibernate.current = false;
	if (snapshot.controller.state === "stopped" && !resumingAgent) wakingFromHibernate.current = false;
	const suppressStopped = wakingFromHibernate.current && snapshot.controller.state === "stopped";
	// A terminated session has no agent to resume: only a restore brings it back.
	const terminated = Boolean(session && !sessionIsActive(session));
	// While a move runs, the stopped agent is expected, not a failure.
	const moving = useMoveStore((state) => (session ? state.moves[moveKey(session.hostId, session.id)] : undefined));
	// Where a stopped session moved, or is still being moved, as MoveStateProbe reports it.
	const [moveState, setMoveState] = useState<MoveProbeState>({});
	const moveActions = useRef<MoveProbeActions>({});
	const movedToLabel = terminated ? moveState.movedTo?.label : undefined;
	// A message sent to an archived chat restores it first. The restore reads as one
	// step until the agent is back, though the session turns live partway through it.
	// Kept by session id: the Cloud surface shows several sessions in one workspace.
	const restoringArchived = useRef<string | undefined>(undefined);
	if (terminated) restoringArchived.current = session?.id;
	else if (!resumingAgent) restoringArchived.current = undefined;
	const restoring = Boolean(resumingAgent) && restoringArchived.current !== undefined && restoringArchived.current === session?.id;
	// Nothing here resumes a chat that is a saved copy, blocked on its import, archived
	// or mid-restore: the stopped banner and the version chip both stay out of it.
	const resumeHidden = savedCopy || Boolean(importBlock) || terminated || restoring;
	// After a restart the daemon is still verifying this session and reconnects
	// its surviving agent itself. Until it settles, "stopped" is not a state to act on.
	const startupReconnecting = snapshot.controller.state === "stopped" && !resumingAgent && !terminated &&
		session?.statusReadiness === "checking";
	// The daemon can stop the agent before the switch it accepted is reported here.
	const accountSwitching = Boolean(agentSwitch?.account?.switching);
	// The controller is really gone: not a handoff, a wake, a resume or a restart
	// the daemon is still reconnecting. The stopped banner shows on exactly this.
	const controllerStopped = snapshot.controller.state === "stopped" &&
		!(controllerTransitioning || accountSwitching || agentResuming || suppressStopped || resumingAgent || startupReconnecting);
	// A running turn cannot be running without a controller: it settles instead of
	// spinning forever (#6064).
	const turn = activeTurn(snapshot, { controllerStopped });
	const signInRequired = needsReauth(snapshot) && agentAccountProviderFor(snapshot.harness) !== null && !session?.cloud;
	const startupState =
		session?.provisionState === "provisioning" || session?.provisionState === "failed"
			? session.provisionState
			: undefined;
	// While a session starts, its opening brief reads as sent: the setup checklist
	// under it explains why nothing has answered yet. Later messages still queue.
	const plannedSteps = session?.provisionSteps ?? startingSteps;
	// Named tasks keep a setup checkpoint even when the project has no setup script;
	// the checklist names that step only when there is a script to run, or it failed
	// (the step still running when the start failed).
	const provisionSteps = useMemo(
		() => plannedSteps?.filter((step) => step.id !== "setup" || showSetupStep || (startupState === "failed" && step.status === "running")),
		[plannedSteps, showSetupStep, startupState],
	);
	// Ready can arrive before the first turn does. Keep its setup slot through
	// that gap; selecting the first turn also never promotes a queued follow-up.
	const hasStartup = Boolean(
		startupState || (provisionSteps?.length &&
			(snapshot.turns[0]?.state === "queued" || snapshot.turns[0]?.state === "running")),
	);
	const openingTurnId = hasStartup
		? snapshot.turns[0]?.id
		: undefined;
	// A queued message with nothing running and the agent ready waits only because
	// nothing started the queue, as when a failed turn holds it. It can be sent now,
	// and Stop has no turn to stop.
	const queueWaiting = turn?.state === "queued" && snapshot.controller.state === "ready" && !hasStartup && !accountMoveQueues;
	// A turn that did not complete holds the queue until the next send. After one that
	// did, or in Cloud, the queued message is about to start and a next one waits behind it.
	const sendResumesQueue = queueWaiting && !session?.cloud && latestSettledTurn !== undefined && latestSettledTurn.state !== "completed";
	const provisionError = session?.provisionError;
	const provisionErrorDetail = session?.provisionErrorDetail;
	const { branch: sessionBranch, naming: namingBranch } = sessionBranchPresentation(session);
	const startup = useMemo(
		() =>
			hasStartup
				? {
						failed: startupState === "failed",
						steps: provisionSteps ?? [],
						error: provisionError,
						errorDetail: provisionErrorDetail,
						agentName: agentLabel(snapshot.harness),
						branch: sessionBranch,
						namingBranch,
						openingTurnId,
						onRetry: newWorkDisabled ? undefined : onResumeAgent,
						retrying: resumingAgent,
						retryError: resumeError,
					}
				: undefined,
		[
			hasStartup,
			namingBranch,
			newWorkDisabled,
			onResumeAgent,
			openingTurnId,
			provisionError,
			provisionErrorDetail,
			provisionSteps,
			resumeError,
			resumingAgent,
			sessionBranch,
			snapshot.harness,
			startupState,
		],
	);
	// Orchestrator V2 works out of sight, except while the user waits for an answer.
	const quietWork = sessionRole === "orchestrator" && orchestratorV2;
	const hasPendingInteraction = snapshot.items.some(
		(item) =>
			item.kind === "activity" &&
			(item.activityKind === "approval" || item.activityKind === "user_input") &&
			item.status === "pending" &&
			(!item.turnId || item.turnId === turn?.id || outlivesTurn(item)),
	);
	// A bot's chat has no Stop, so Escape does not stop its turn either.
	const bubbleChat = useContext(BubbleReplies);
	const handleChatKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			if (
				bubbleChat ||
				newWorkDisabled ||
				event.key !== "Escape" ||
				// Portaled content (the Subagents panel in the inspector) still bubbles keys
				// here; Escape over there must not stop this chat's turn and its children.
				!(event.target instanceof Node && event.currentTarget.contains(event.target)) ||
				event.defaultPrevented ||
				isDialogOrMenuOpen() ||
				event.altKey ||
				event.ctrlKey ||
				event.metaKey ||
				turn?.state !== "running" ||
				hasPendingInteraction ||
				!onInterrupt
			)
				return;
			event.preventDefault();
			onInterrupt();
		},
		[bubbleChat, hasPendingInteraction, newWorkDisabled, onInterrupt, turn],
	);
	const handleChatSurfaceClick = useCallback((event: ReactMouseEvent<HTMLElement>) => {
		const target = event.target;
		if (!(target instanceof Element)) return;
		// Portal menus (the agent picker) still bubble clicks here; focusing the composer would close them.
		if (!event.currentTarget.contains(target)) return;
		// A click fires after a drag selection ends. Focusing the composer here would
		// collapse the range the user just selected in the transcript.
		if (window.getSelection()?.isCollapsed === false) return;
		// The focusable context tooltip must not redirect focus to the composer.
		if (
			target.closest(
				"button, a, details, input, textarea, select, [contenteditable='true'], [role='button'], [role='option'], [data-context-meter], [role='menuitem'], [role='dialog'], [data-testid='session-terminal'], .xterm, .terminal-surface",
			)
		)
			return;

		const composer = surfaceRef.current?.querySelector<HTMLElement>(
			'[aria-label="Message the agent"]',
		);
		if (composer?.getAttribute("aria-disabled") !== "true") composerFocusRef.current?.focus();
	}, []);
	// Selection is durable UI state; availability only controls whether the tab is
	// offered. Keeping these separate preserves a selected reviewer while an active
	// session temporarily becomes terminated and later returns.
	const reviewerActive = reviewerChatSelected || Boolean(reviewerTarget && session);
	const openReviewerTab = useMemo(
		() =>
			reviewerTerminal && onOpenReviewerTerminal
				? () => onOpenReviewerTerminal(reviewerTerminal)
				: reviewerChat && onOpenReviewerChat
					? () => onOpenReviewerChat(reviewerChat)
					: undefined,
		[onOpenReviewerChat, onOpenReviewerTerminal, reviewerChat, reviewerTerminal],
	);
	const shellActive = Boolean(shellTarget && session);
	// When the conversation panel was last shown again after a terminal or reviewer
	// tab covered it. The transcript is held while covered (HoldWhileHidden), so rows
	// written meanwhile reach it only on return, and must not read as arrivals the
	// reader watched. Adjusted during render, so the held transcript sees it in the
	// same render that catches it up; only a tab change pays for the extra pass.
	const panelCovered = reviewerActive || shellActive;
	const [panelWasCovered, setPanelWasCovered] = useState(panelCovered);
	const [panelShownAt, setPanelShownAt] = useState<number>();
	if (panelCovered !== panelWasCovered) {
		setPanelWasCovered(panelCovered);
		if (!panelCovered) setPanelShownAt(Date.now());
	}
	const splitHiddenTabKeys = useSplitHiddenTabKeys();
	const closeFocusedSplitPane = useSplitCloseFocused();
	const auxiliaryTabs = useMemo<ChatAuxiliaryTab[]>(
		() => [
			...(reviewerTerminal
				? [{ key: `reviewer:${reviewerTerminal.handleId}`, kind: "reviewer" as const, terminal: reviewerTerminal }]
				: []),
			...(!reviewerTerminal && reviewerChat
				? [{ key: `reviewer-chat:${reviewerChat.reviewId}`, kind: "reviewer-chat" as const, terminal: reviewerChat }]
				: []),
			...(shellTerminals ?? []).map((terminal) => ({ key: terminal.handleId, kind: "shell" as const, terminal })),
			...(workspaceTabs ?? []).map((tab) => ({ key: tab.key, kind: "workspace" as const, tab })),
		].filter((tab) => !splitHiddenTabKeys.has(tab.key)),
		[reviewerChat, reviewerTerminal, shellTerminals, splitHiddenTabKeys, workspaceTabs],
	);
	const availableTabKeys = useMemo(() => auxiliaryTabs.map((tab) => tab.key), [auxiliaryTabs]);
	const [tabOrderBySession, setTabOrderBySession] = useState<Record<string, string[]>>({});
	const orderedAuxiliaryTabs = useMemo(() => {
		const preferred = auxiliaryTabOrder ?? tabOrderBySession[uiSessionId] ?? [];
		const byKey = new Map(auxiliaryTabs.map((tab) => [tab.key, tab]));
		const ordered = preferred.flatMap((key) => {
			const tab = byKey.get(key);
			if (!tab) return [];
			byKey.delete(key);
			return [tab];
		});
		return [...ordered, ...byKey.values()];
	}, [auxiliaryTabOrder, auxiliaryTabs, uiSessionId, tabOrderBySession]);
	const activeWorkspaceTab = workspaceActiveTabKey
		? workspaceTabs?.find((tab) => tab.key === workspaceActiveTabKey)
		: undefined;
	const reorderAuxiliaryTabs = useCallback(
		(nextKeys: string[]) => {
			const available = new Set(availableTabKeys);
			const next = nextKeys.filter((key, index) => available.has(key) && nextKeys.indexOf(key) === index);
			for (const key of availableTabKeys) {
				if (!next.includes(key)) next.push(key);
			}
			if (onAuxiliaryTabOrderChange) onAuxiliaryTabOrderChange(next);
			else setTabOrderBySession((current) => ({ ...current, [uiSessionId]: next }));
		},
		[availableTabKeys, onAuxiliaryTabOrderChange, uiSessionId],
	);
	useEffect(() => {
		if (auxiliaryTabOrder) {
			const available = new Set(availableTabKeys);
			const next = auxiliaryTabOrder.filter((key) => available.has(key));
			for (const key of availableTabKeys) {
				if (!next.includes(key)) next.push(key);
			}
			if (!next.every((key, index) => key === auxiliaryTabOrder[index]) || next.length !== auxiliaryTabOrder.length) {
				onAuxiliaryTabOrderChange?.(next);
			}
			return;
		}
		setTabOrderBySession((current) => {
			const currentOrder = current[uiSessionId] ?? [];
			const available = new Set(availableTabKeys);
			const next = currentOrder.filter((key) => available.has(key));
			for (const key of availableTabKeys) {
				if (!next.includes(key)) next.push(key);
			}
			if (next.length === currentOrder.length && next.every((key, index) => key === currentOrder[index])) return current;
			if (next.length === 0) {
				const { [uiSessionId]: _removed, ...rest } = current;
				return rest;
			}
			return { ...current, [uiSessionId]: next };
		});
	}, [auxiliaryTabOrder, availableTabKeys, onAuxiliaryTabOrderChange, uiSessionId]);
	const queuedMessages = useQueuedMessages(snapshot, openingTurnId);
	const queuedAnswers = useMemo(
		() => new Set(queuedMessages.flatMap(({ message }) => answeredQuestionRequestId(message) ?? [])),
		[queuedMessages],
	);
	const [steerStartedAt, setSteerStartedAt] = useState<ReadonlyMap<string, string>>(() => new Map());
	const [steerErrors, setSteerErrors] = useState<Readonly<Record<string, string>>>({});
	const [steerEchoes, setSteerEchoes] = useState<readonly SteerEcho[]>([]);
	// A steer refused because the turn had just ended goes out as a message instead
	// (steer below), so its "send it as a message" notice no longer applies.
	const [steerRefusalSent, setSteerRefusalSent] = useState(false);
	// An acknowledgement must not pull the reader back after an echo already did.
	const [composerSends, setComposerSends] = useState(0);
	const backgroundWakeQueuedTurnIds = useMemo(
		() => new Set(
			(localEchos ?? [])
				.filter((echo) => echo.backgroundWake && echo.turnId)
				.map((echo) => echo.turnId as string)
				.filter((turnId) => snapshot.turns.some((turn) => turn.id === turnId && turn.state === "queued")),
		),
		[localEchos, snapshot.turns],
	);
	// A send made while a turn was active is shown in the dock the moment it is sent,
	// not as a chat bubble that jumps to the dock when the daemon answers. It stays
	// until the daemon's own row for it arrives.
	const pendingQueuedMessages = useMemo((): QueuedMessage[] =>
		(localEchos ?? [])
			.filter((echo) => echo.queued && !snapshot.items.some((item) => echoMatchesItem(echo, item, backgroundWakeQueuedTurnIds)))
			.map((echo) => ({
				turnId: echo.turnId ?? `local:${echo.clientMessageId}`,
				pending: true,
				...(echo.resetContext ? { resetContext: true } : {}),
				message: {
					kind: "message",
					id: `local:${echo.clientMessageId}`,
					turnId: echo.turnId ?? `local:${echo.clientMessageId}`,
					sequence: snapshot.latestSequence + 0.01,
					revision: 0,
					role: "user",
					origin: "human",
					text: echo.text,
				continuation: echo.continuation,
					content: localEchoContent(echo),
					streaming: false,
					delivery: "queued",
					clientMessageId: echo.clientMessageId,
					createdAt: echo.createdAt,
				},
			})),
		[backgroundWakeQueuedTurnIds, localEchos, snapshot.items, snapshot.latestSequence],
	);
	const steerInQueue = steeringQueuedTurnIds !== undefined;
	const waitsInChat = queuedInChat || (quietWork && Boolean(session?.cloud) && turn?.state === "running");
	// The daemon sends the user's message ahead of background work, so it waits in the chat, not the
	// dock, unless a failed turn they started or joined holds the queue.
	const queuedInline = quietWork && !session?.cloud && !(sendResumesQueue &&
		(!(wakeTurnIds ?? daemonTurnIds(snapshot)).has(latestSettledTurn?.id ?? "") ||
			snapshot.items.some((item) => item.turnId === latestSettledTurn?.id && isHumanSteer(item)))) || waitsInChat;
	const visibleQueuedMessages = useMemo(
		() => queuedInline ? [] : [
			...queuedMessages.filter(
				(message) => !backgroundWakeQueuedTurnIds.has(message.turnId) && (steerInQueue || !steerStartedAt.has(message.turnId)),
			),
			...pendingQueuedMessages,
		],
		[backgroundWakeQueuedTurnIds, pendingQueuedMessages, queuedInline, queuedMessages, steerInQueue, steerStartedAt],
	);
	// An orchestrator's chat folds what waits for it into its own line, a shared session keeps what waits in the chat, and a chat without a chat box has no dock.
	const queuedRelays = useQueuedRelays(
		snapshot,
		sessionRole !== "orchestrator" && !queuedInChat && !hideComposer && !importBlock && !(session?.mode === "tui" && session.needsResume),
		openingTurnId,
	);
	const dockedTurnIds = useMemo(() => new Set(queuedRelays.map((relay) => relay.turnId)), [queuedRelays]);
	const queuedDockOpen = useRef<boolean | undefined>(undefined);
	const nothingWaits = visibleQueuedMessages.length === 0 && queuedRelays.length === 0;
	// The next queue opens or folds by its own length.
	useEffect(() => {
		if (nothingWaits) queuedDockOpen.current = undefined;
	}, [nothingWaits]);
	// A steer sent from the composer shows in its turn at once, as a send's echo does.
	// The daemon places its row when the agent accepts the steer, so until then the echo
	// stays last, and from then on it keeps the place it had, with later output below it.
	// The daemon's own row, matched by its client id, replaces it.
	const pendingSteerEchoes = useMemo(
		() => turn?.state === "running"
			? steerEchoes.filter((echo) => echo.turnId === turn.id && !snapshot.items.some((item) => steerEchoArrived(item, echo)))
			: [],
		[snapshot.items, steerEchoes, turn],
	);
	useEffect(() => {
		setSteerEchoes((current) => {
			const next = current.filter((echo) => pendingSteerEchoes.includes(echo));
			return next.length === current.length ? current : next;
		});
	}, [pendingSteerEchoes]);
	const briefTitle = openingBriefTitle(session, sessionTitle || session?.title);
	const timelineSnapshot = useMemo(() => {
		const steering = steerInQueue ? [] : queuedMessages.filter(({ turnId }) => steerStartedAt.has(turnId));
		if (turn?.state !== "running" || (steering.length === 0 && pendingSteerEchoes.length === 0)) return snapshot;
		const items = [...snapshot.items];
		pendingSteerEchoes.forEach((echo, index) => {
			const sequence = (echo.acceptedAfterSequence ?? snapshot.latestSequence) + 0.4 + index / 1000;
			const at = items.findIndex((item) => item.sequence > sequence);
			items.splice(at < 0 ? items.length : at, 0, {
				kind: "activity",
				id: `steer-echo:${echo.clientMessageId}`,
				turnId: turn.id,
				sequence,
				revision: 0,
				activityKind: "system",
				status: "completed",
				summary: echo.text,
				detail: { event: "steer", text: echo.text, origin: "human", clientMessageId: echo.clientMessageId, ...(echo.excerpts ? { content: echo.excerpts.map(steerEchoExcerpt) } : {}) },
				createdAt: echo.createdAt,
			});
		});
		return {
			...snapshot,
			items: [
				...items,
				...steering.map(({ turnId, message }, index): ConversationActivity => ({
					kind: "activity",
					id: `steering:${turnId}`,
					turnId: turn.id,
					sequence: snapshot.latestSequence + 0.5 + index / 100,
					revision: 0,
					activityKind: "system",
					status: "completed",
					summary: message.text,
					detail: { event: "steer", text: message.text, origin: message.origin, clientMessageId: message.clientMessageId },
					createdAt: steerStartedAt.get(turnId)!,
				})),
			],
		};
	}, [pendingSteerEchoes, queuedMessages, snapshot, steerInQueue, steerStartedAt, turn]);
	// The dock omits queued turns that are not the user's own; the daemon needs
	// the whole queue, with those turns left where they were.
	const [pendingQueueReorders, setPendingQueueReorders] = useState(0);
	const reorderQueuedTurns = useCallback(
		(dockOrder: string[]) => {
			if (!onReorderQueuedTurns) return Promise.resolve();
			setPendingQueueReorders((count) => count + 1);
			return onReorderQueuedTurns(fullQueuedTurnOrder(snapshot, dockOrder)).finally(() =>
				setPendingQueueReorders((count) => count - 1),
			);
		},
		[onReorderQueuedTurns, snapshot],
	);
	const stablePromoteQueuedTurn = useStableCallback(onPromoteQueuedTurn);
	const stableCancelQueuedTurn = useStableCallback(onCancelQueuedTurn);
	const [queueEdit, setQueueEdit] = useState<ChatDraftQueuedEdit | undefined>(
		() => (draftPersistenceAvailable ? readChatSessionDraft(draftScope).queuedEdit : undefined),
	);
	const queueEditRef = useRef(queueEdit);
	const [queueDraftError, setQueueDraftError] = useState<string>();
	const [savedQueueEdit, setSavedQueueEdit] = useState<{ turnId: string; revision: number }>();
	useEffect(() => {
		if (!savedQueueEdit) return;
		const timer = window.setTimeout(() => setSavedQueueEdit(undefined), SAVED_QUEUE_EDIT_HOLD_MS);
		return () => window.clearTimeout(timer);
	}, [savedQueueEdit]);
	const unprovenQueueWrite = useRef<{ expectedRevision?: string; written: { revisions: (string | undefined)[] } } | undefined>(undefined);
	const updateQueueDraft = useCallback((edit: Omit<ChatDraftQueuedEdit, "revision"> | undefined, expectedRevision?: string) => {
		const previous = unprovenQueueWrite.current;
		const result = writeChatQueuedEdit(draftScope, edit, expectedRevision, undefined,
			previous?.expectedRevision === expectedRevision ? previous?.written : undefined);
		setQueueDraftError(result.ok ? undefined : "chat.draft.queueSaveLocalFailed");
		setChatDraftBoundary(draftScope.sessionId, "queued-edit", result.ok ? undefined : "persistence-failed");
		if (result.ok) {
			const retired = queueEditRef.current;
			unprovenQueueWrite.current = undefined;
			queueEditRef.current = result.draft.queuedEdit;
			setQueueEdit(result.draft.queuedEdit);
			if (retired && (!result.draft.queuedEdit || retired.ownerId !== result.draft.queuedEdit.ownerId)) {
				purgeFileAttachments(chatQueuedAttachmentScopeKey(draftScope,
					`${retired.turnId}:${retired.ownerId ?? retired.expectedRevision ?? "legacy"}`));
			}
		} else if (result.attempted) {
			unprovenQueueWrite.current = { expectedRevision, written: result.attempted };
		}
		return result;
	}, [draftScope]);
	useEffect(() => {
		setChatDraftBoundary(draftScope.sessionId, "queued-edit", queueDraftError ? "persistence-failed" : undefined);
		return () => setChatDraftBoundary(draftScope.sessionId, "queued-edit", undefined);
	}, [queueDraftError, draftScope.sessionId]);
	// Text equality cannot prove an attachment-only edit was accepted. Keep an
	// uncertain edit and its original daemon revision until a save is acknowledged.
	const changeQueuedDraft = useCallback((text: string) => {
		const current = queueEditRef.current;
		if (!current || current.clientMessageId || current.turnId !== queueEdit?.turnId || current.ownerId !== queueEdit.ownerId || current.text === text) return;
		const result = updateQueueDraft({ ...current, text, saving: undefined, clientMessageId: undefined }, current.revision);
		if (!result.ok) {
			queueEditRef.current = { ...current, text };
			setQueueEdit(queueEditRef.current);
		}
	}, [queueEdit?.turnId, queueEdit?.ownerId, updateQueueDraft]);
	const changeQueuedAttachments = useCallback((field: "attachments" | "stagedAttachments", attachments: ChatDraftRetainedAttachment[] | ChatDraftAttachment[]) => {
		const current = queueEditRef.current;
		if (!current || current.clientMessageId || current.turnId !== queueEdit?.turnId || current.ownerId !== queueEdit.ownerId) return;
		if (JSON.stringify(current[field] ?? []) === JSON.stringify(attachments)) return;
		const next = { ...current, [field]: attachments, saving: undefined, clientMessageId: undefined };
		const result = updateQueueDraft(next, current.revision);
		if (!result.ok) {
			queueEditRef.current = next;
			setQueueEdit(next);
		}
	}, [queueEdit?.turnId, queueEdit?.ownerId, updateQueueDraft]);
	const changeQueuedStagedAttachments = useCallback((attachments: ChatDraftAttachment[]) => {
		changeQueuedAttachments("stagedAttachments", attachments);
	}, [changeQueuedAttachments]);
	const changeQueuedRetainedAttachments = useCallback((attachments: ChatDraftRetainedAttachment[]) => {
		changeQueuedAttachments("attachments", attachments);
	}, [changeQueuedAttachments]);
	const handleCancelQueuedTurn = useCallback(
		async (turnId: string) => {
			if (!onCancelQueuedTurn) return;
			if (queueEditRef.current?.turnId === turnId && queueEditRef.current.clientMessageId) return;
			await stableCancelQueuedTurn(turnId);
			const current = queueEditRef.current;
			if (current?.turnId === turnId && !current.clientMessageId) updateQueueDraft(undefined, current.revision);
		},
		[onCancelQueuedTurn, queueEdit, stableCancelQueuedTurn, updateQueueDraft],
	);
	// Messages and steers this composer sent that the onboarding funnel waits to see
	// arrive (FirstTaskFunnel): the chat holding one is what counts as delivered.
	const tourAwaitedIds = useRef(new Set<string>());
	// Keep the dispatch target with this composer instance while attachment staging
	// awaits. A newer queue editor must not redirect an older ordinary send.
	// Messages the composer still keeps hold their notes; undefined when the saved draft cannot be read.
	const liveMessageIds = useCallback((): Set<string> | undefined => {
		if (!draftPersistenceAvailable) return new Set();
		const read = loadChatSessionDraft(draftScope);
		if (!read.ok) return undefined;
		const kept = read.draft;
		return new Set([kept.composer.delivery?.clientMessageId, kept.unsent?.clientMessageId, ...(kept.steering ?? []).map((steer) => steer.clientMessageId)].filter((id): id is string => Boolean(id)));
	}, [draftPersistenceAvailable, draftScope]);
	// The messages the chat shows arrived, as of this render: pruning settles their notes.
	const arrivedMessageIdsRef = useRef<ReadonlySet<string>>(new Set());
	const forgottenCarriedRef = useRef(forgottenCarried);
	// Bumped when what holds notes changes in ways the notes do not show, so Send is worked out again.
	const [heldNotesVersion, refreshHeldNotes] = useReducer((count: number) => count + 1, 0);
	const pruneCarried = useCallback((sessionId: string) => {
		// Without saved drafts the composer keeps no message to tell live: prune nothing.
		if (!draftPersistenceAvailable) return;
		const live = liveMessageIds();
		if (!live) return;
		const host = artifactCommentsHost(notesHostRef.current) ?? "";
		const saved = readCarriedByMessage();
		const gone = Object.entries(saved)
			.filter(([id, entry]) => entry.sessionId === sessionId && (artifactCommentsHost(entry.hostId) ?? "") === host && !live.has(id))
			.map(([id]) => id);
		// A message let go because it arrived settles its notes, whether this or the arrival effect runs first.
		for (const id of gone) {
			if (arrivedMessageIdsRef.current.has(id)) settleCarriedArtifactComments(saved[id]!.carried, saved[id]!.sent);
			// Kept for an undo of a discard, which brings the message back as it was.
			else {
				// One Undo brought back without its notes goes again: what it first carried is still what it holds.
				const earlier = forgottenCarriedRef.current.get(id);
				const entry = saved[id]!;
				forgottenCarriedRef.current.set(id, earlier?.restored ? { entry: earlier.entry, notes: earlier.notes } : { entry, notes: entry.sent ? new Map(Object.entries(entry.sent)) : artifactNoteSignatures(entry.carried.ids) });
			}
		}
		forgetCarriedByMessage(gone);
		if (gone.length > 0) refreshHeldNotes();
	}, [draftPersistenceAvailable, liveMessageIds]);
	// Without saved drafts, no message can be told live: each saved one holds its notes.
	const heldNoteIds = useCallback((sessionId: string) => heldArtifactNoteIds(sessionId, notesHostRef.current, draftPersistenceAvailable ? liveMessageIds() : undefined), [draftPersistenceAvailable, liveMessageIds]);
	// A note changed elsewhere (its pin's box) asks the same of this chat.
	useEffect(() => {
		if (!notesHere || !draftPersistenceAvailable) return;
		return provideLiveArtifactMessages(snapshot.sessionId, activeRemoteHostId, liveMessageIds);
	}, [activeRemoteHostId, draftPersistenceAvailable, liveMessageIds, notesHere, snapshot.sessionId]);
	// Frees what a discarded message held and works out again what Send can take.
	const onUnsentChange = useCallback(() => {
		if (notesHere && draftPersistenceAvailable) {
			// Undo restores a message's notes only if each is still free and unchanged, or the agent could get it twice.
			const live = liveMessageIds();
			const saved = readCarriedByMessage();
			const held = heldArtifactNoteIds(snapshot.sessionId, notesHostRef.current, live);
			for (const [id, forgotten] of forgottenCarriedRef.current) {
				const { entry, notes } = forgotten;
				if (!live?.has(id) || forgotten.restored) continue;
				forgottenCarriedRef.current.delete(id);
				if (saved[id]) continue;
				const free = new Set(unchangedArtifactNoteIds(notes));
				const kept = entry.carried.ids.filter((noteId) => free.has(noteId) && !held.has(noteId));
				const intact = kept.length === entry.carried.ids.length;
				// Its retry may already have arrived, so it carries only notes still free and unchanged.
				setCarriedByMessage(id, intact ? entry : { ...entry, carried: { ids: kept, text: entry.carried.text } });
				// Without them it may still arrive as first sent: then the notes it carried are settled.
				if (!intact) forgottenCarriedRef.current.set(id, { ...forgotten, restored: true });
			}
		}
		if (!notesHere) return;
		pruneCarried(snapshot.sessionId);
		refreshHeldNotes();
	}, [draftPersistenceAvailable, liveMessageIds, notesHere, pruneCarried, snapshot.sessionId]);
	// Recomputed on notes or heldNotesVersion changes, not every render: it reads saved state.
	const editingQueued = Boolean(queueEdit);
	const sendableNotes = useMemo(() => {
		if (editingQueued || artifactNotes.length === 0) return false;
		const held = heldNoteIds(snapshot.sessionId);
		return artifactNotes.some((entry) => entry.notes.some((note) => !held.has(note.id)));
		// eslint-disable-next-line react-hooks/exhaustive-deps -- heldNotesVersion marks a change to what it reads.
	}, [artifactNotes, editingQueued, heldNoteIds, heldNotesVersion, snapshot.sessionId]);
	const carryComments = useCallback((sessionId: string | undefined, typed: string, messageId: string | undefined): CarriedArtifactComments | null => {
		if (!notesHere) return null;
		const earlier = messageId ? readCarriedByMessage()[messageId] : undefined;
		// A retry carries only what its first attempt did: that attempt may have arrived.
		if (earlier) {
			// Sends the notes' text again even once settled: a changed message under its id would be refused.
			if (earlier.typed !== typed || earlier.carried.text === typed) return null;
			remarkCarriedArtifactComments(earlier.carried);
			return earlier.carried;
		}
		if (!sessionId) return null;
		pruneCarried(sessionId);
		// Notes a message still awaiting its outcome carried wait for that message's retry, not this one.
		const carried = takeSessionArtifactComments(sessionId, notesHostRef.current, typed, undefined, heldNoteIds(sessionId));
		// Saved even with no notes, so a retry under this id carries none.
		const host = artifactCommentsHost(notesHostRef.current);
		const sent = carried ? Object.fromEntries(artifactNoteSignatures(carried.ids)) : undefined;
		if (messageId) setCarriedByMessage(messageId, { carried: carried ?? { ids: [], text: typed }, typed, sessionId, ...(host ? { hostId: host } : {}), ...(sent ? { sent } : {}) });
		return carried;
	}, [heldNoteIds, notesHere, pruneCarried]);
	/**
	 * What became of the message carrying `carried`: accepted settles them; refused (never
	 * delivered) puts them back for any message; unknown puts them back but keeps them tied to
	 * the message, for its retry or recovery to resolve.
	 */
	const settleCarried = useCallback((messageId: string | undefined, carried: CarriedArtifactComments, outcome: "accepted" | "refused" | "unknown") => {
		if (outcome === "accepted") settleCarriedArtifactComments(carried, messageId ? readCarriedByMessage()[messageId]?.sent : undefined);
		else releaseCarriedArtifactComments(carried);
		if (outcome === "unknown" || !messageId) return;
		const saved = outcome === "accepted" && draftPersistenceAvailable ? readCarriedByMessage()[messageId] : undefined;
		// The composer may still retry it: keep its text, without notes, until it lets go (pruneCarried).
		if (saved) setCarriedByMessage(messageId, { ...saved, carried: { ids: [], text: saved.carried.text } });
		else forgetCarriedByMessage([messageId]);
	}, [draftPersistenceAvailable]);
	// A message sent instead of an answer cancels the bot's open question (by request id) once accepted.
	const openQuestionRequestId = useStableCallback(() => questionInChat?.requestId);
	const cancelOpenQuestion = useStableCallback(async (requestId: string | undefined) => {
		if (!requestId || !onResolveInput) return;
		try {
			await onResolveInput(requestId, "cancel");
		} catch {
			// The message still goes; a question that could not be cancelled stays as it was.
		}
	});
	// The turn whose quick replies a message answers: they are locked while it is sent, and gone once it is.
	const [repliedTo, setRepliedTo] = useState<{ turnId: string; sent: boolean }>();
	const offeredTurnId = useStableCallback(() => offer?.turnId);
	const sendWithRoute = useStableCallback(
		async (
			capturedQueueEdit: typeof queueEdit,
			text: string,
			attachments?: Parameters<NonNullable<typeof onSend>>[1],
			clientMessageId?: string,
			retainedContent?: number[],
			excerpts?: ChatDraftExcerptReference[],
			fileReferences?: ChatFileReference[],
			displayText?: string,
			mentions?: ComposerMention[],
			resetContext?: boolean,
			plain?: boolean,
		) => {
			if (capturedQueueEdit) {
				if (!onEditQueuedTurn) {
					throw new Error("chat.draft.queueUnavailable");
				}
				if (!capturedQueueEdit.clientMessageId && !queuedMessages.some((entry) => entry.turnId === capturedQueueEdit.turnId)) {
					throw new Error("chat.draft.queueMissing");
				}
				const currentEdit = queueEditRef.current;
				if (!currentEdit || currentEdit.turnId !== capturedQueueEdit.turnId || currentEdit.ownerId !== capturedQueueEdit.ownerId) {
					throw new Error("chat.draft.queueReplaced");
				}
				const prepared = updateQueueDraft({
					...currentEdit,
					saving: true,
					clientMessageId: currentEdit.clientMessageId ?? crypto.randomUUID(),
					nativeImages: currentEdit.nativeImages ?? Boolean(nativeImages),
				}, currentEdit.revision);
				if (!prepared.ok || !prepared.draft.queuedEdit) throw new Error("chat.draft.queuePrepareFailed");
				try {
					await onEditQueuedTurn(capturedQueueEdit.turnId, text, {
						clientMessageId: prepared.draft.queuedEdit.clientMessageId,
						...(attachments?.length ? { attachments } : {}),
						...(mentions?.length ? { mentions } : {}),
						retainedContent: capturedQueueEdit.attachments === undefined ? undefined : retainedContent,
						expectedRevision: capturedQueueEdit.expectedRevision,
					});
				} catch (error) {
					// These outcomes follow the daemon's atomic receipt lookup, so even
					// a recovered retry proves this exact edit was never accepted. A
					// Cloud control plane's refusal of the edit proves it too.
					if ([
						"CHAT_TURN_NOT_QUEUED",
						"CHAT_QUEUED_EDIT_CONFLICT",
						"CHAT_QUEUED_CONTENT_INVALID",
						"CHAT_QUEUED_TEXT_REQUIRED",
						"CHAT_QUEUED_EDIT_REFUSED",
					].includes(apiErrorCode(error) ?? "")) {
						updateQueueDraft({
							...prepared.draft.queuedEdit,
							clientMessageId: undefined, saving: undefined, nativeImages: undefined,
						}, prepared.draft.queuedEdit.revision);
					}
					throw error;
				}
				if (queueEditRef.current?.ownerId === capturedQueueEdit.ownerId) {
					if (capturedQueueEdit.expectedRevision !== undefined) setSavedQueueEdit({ turnId: capturedQueueEdit.turnId, revision: capturedQueueEdit.expectedRevision });
					if (!updateQueueDraft(undefined, prepared.draft.queuedEdit.revision).ok) throw new Error("chat.draft.queueClearFailed");
				}
				return;
			}
			// Unsent comments go ahead of the text so the agent reads them and the typed text in one turn.
			// A plain send is exactly what was typed (a steer's fallback): no comments added since.
			const retry = Boolean(clientMessageId && readCarriedByMessage()[clientMessageId]);
			const carried = onSend && !plain ? carryComments(snapshot.sessionId, text, clientMessageId) : null;
			// Sent for its notes alone, which have since gone or are held: there is nothing to send.
			if (!carried && !text.trim() && !attachments?.length && !excerpts?.length && !fileReferences?.length && !mentions?.length) return SENT_OUTSIDE_TRANSCRIPT;
			if (clientMessageId) tourAwaitedIds.current.add(clientMessageId);
			const prefix = carried ? carried.text.slice(0, carried.text.length - text.length) : "";
			let sent: unknown;
			const openQuestion = openQuestionRequestId();
			const answeredTurnId = offeredTurnId();
			if (answeredTurnId) setRepliedTo({ turnId: answeredTurnId, sent: false });
			try {
				// A refused send throws past the count.
				sent = resetContext
					? await onSend?.(carried ? carried.text : text, attachments, clientMessageId, excerpts, fileReferences, carried && displayText !== undefined ? prefix + displayText : displayText, mentions, true)
					: await onSend?.(carried ? carried.text : text, attachments, clientMessageId, excerpts, fileReferences, carried && displayText !== undefined ? prefix + displayText : displayText, mentions);
			} catch (error) {
				// A first attempt the daemon refused was never delivered; any other failure may have been.
				const refused = !retry && (SEND_REJECTION_CODES as readonly string[]).includes(apiErrorCode(error) ?? "");
				if (carried) settleCarried(clientMessageId, carried, refused ? "refused" : "unknown");
				setRepliedTo(undefined);
				throw error;
			}
			if (carried) settleCarried(clientMessageId, carried, "accepted");
			if (answeredTurnId) setRepliedTo(sent === SENT_OUTSIDE_TRANSCRIPT ? undefined : { turnId: answeredTurnId, sent: true });
			// A /btw question goes to a side chat; the bot's question stays open for it.
			if (sent !== SENT_OUTSIDE_TRANSCRIPT) {
				if (!sentMessageIds && !sourceEchos) setComposerSends((count) => count + 1);
				await cancelOpenQuestion(openQuestion);
			}
			return sent;
		},
	);
	// Capture queueEdit when the send closure is bound so opening a queued edit during
	// async attachment preparation cannot redirect an ordinary send into that edit.
	const handleComposerSend = useCallback(
		(
			text: string,
			attachments?: Parameters<NonNullable<typeof onSend>>[1],
			clientMessageId?: string,
			retainedContent?: number[],
			excerpts?: ChatDraftExcerptReference[],
			fileReferences?: ChatFileReference[],
			displayText?: string,
			mentions?: ComposerMention[],
			resetContext?: boolean,
		) => sendWithRoute(queueEdit, text, attachments, clientMessageId, retainedContent, excerpts, fileReferences, displayText, mentions, resetContext),
		[queueEdit, sendWithRoute],
	);
	const stableInterrupt = useStableCallback(onInterrupt);
	const stableContinueTurn = useStableCallback(onContinueTurn);
	const stableSteer = useStableCallback(onSteer);
	const stablePrepareSend = useStableCallback(onPrepareSend);
	const onSteerRef = useRef(onSteer);
	onSteerRef.current = onSteer;
	const beginQueuedEdit = useCallback(
		(turnId: string, text: string) => {
			if (newWorkDisabled || queueEditRef.current?.clientMessageId) return;
			const message = queuedMessages.find((queued) => queued.turnId === turnId)?.message;
			if (!message) return;
			const parts = stagedAttachmentParts(text);
			// Paths and native blocks have no shared persisted identity.
			const attachments: StoredComposerAttachment[] = parts.attachments.map((path) => ({
				id: path, name: attachmentName(path), path,
			}));
			(message.content ?? []).forEach((item, index) => {
				attachments.push({ id: `content-${index}`, contentIndex: index, contentType: item.type,
					name: item.name || (item.type === "image" ? `Image ${index + 1}` : item.uri || "Attachment") });
			});
			// A cloud message's files are kept by their reference, as the composer
			// stages a new one, so saving lists them with any file added.
			(message.cloudAttachments ?? []).forEach((attachment) => {
				const path = cloudAttachmentReference(attachment);
				attachments.push({ id: path, name: attachment.fileName, path });
			});
			updateQueueDraft({ turnId, ownerId: crypto.randomUUID(), text: parts.body, expectedRevision: message.revision, attachments, stagedAttachments: [] });
		},
		[newWorkDisabled, queuedMessages, updateQueueDraft],
	);
	const cancelQueuedEdit = useCallback(() => {
		const current = queueEditRef.current;
		if (current && !current.clientMessageId) updateQueueDraft(undefined, current.revision);
	}, [updateQueueDraft]);
	const joinsRunningTurn = useStableCallback(() => turn?.state === "running");
	const promoteQueuedTurn = useCallback(
		async (turnId: string) => {
			// A message that starts its own turn stays in the queue until it does: an agent
			// switch can run first.
			const steers = joinsRunningTurn();
			setSteerErrors(({ [turnId]: _retried, ...rest }) => rest);
			if (steers) setSteerStartedAt((current) => new Map(current).set(turnId, new Date().toISOString()));
			try {
				await stablePromoteQueuedTurn(turnId);
				if (steers) uiUsage.queuedMessageSteered();
			} catch (error) {
				setSteerStartedAt((current) => {
					const next = new Map(current);
					next.delete(turnId);
					return next;
				});
				setSteerErrors((current) => ({
					...current,
					[turnId]: error instanceof Error ? error.message : "That action failed.",
				}));
			}
		},
		[joinsRunningTurn, stablePromoteQueuedTurn],
	);
	const steerEchoTarget = useStableCallback(() =>
		turn?.state === "running" ? { turnId: turn.id, sentAfterSequence: snapshot.latestSequence } : undefined);
	const latestSequence = useStableCallback(() => snapshot.latestSequence);
	const steerSessionId = useStableCallback(() => snapshot.sessionId);
	const steer = useCallback(
		async (
			text: string,
			attachments?: { mimeType: string; data: string }[],
			clientMessageId?: string,
			recoverOnly?: boolean,
			mentions?: ComposerMention[],
			excerpts?: ChatDraftExcerptReference[],
		) => {
			const id = clientMessageId ?? crypto.randomUUID();
			const sessionId = steerSessionId();
			setSteerRefusalSent(false);
			tourAwaitedIds.current.add(id);
			// The open artifact's unsent comments go in the steer itself, ahead of the text; a
			// recovery re-asks about the steer, and with it the comments it carried.
			const carried = recoverOnly ? readCarriedByMessage()[id]?.carried ?? null : carryComments(sessionId, text, id);
			// A recovery sends what its first attempt did: the daemon ignores it, and Cloud sends it again.
			const steerText = carried ? carried.text : text;
			const target = recoverOnly || steerInQueue ? undefined : steerEchoTarget();
			if (target) {
				setSteerEchoes((current) => [
					...current.filter((echo) => echo.clientMessageId !== id),
					{ clientMessageId: id, text: steerText, createdAt: new Date().toISOString(), ...(excerpts?.length ? { excerpts } : {}), ...target },
				]);
			}
			let steeredId = id;
			const dropEcho = () => setSteerEchoes((current) => current.filter((echo) => echo.clientMessageId !== steeredId));
			// A steer that recovers an earlier one asks again; it does not cancel anything.
			let openQuestion = recoverOnly ? undefined : openQuestionRequestId();
			try {
				// No steer handler means no turn is running (a Retry after it ended): never read that as accepted.
				const deliver = (steerId: string, recover?: boolean) => excerpts?.length
					? stableSteer(steerText, attachments, steerId, recover, mentions, excerpts)
					: stableSteer(steerText, attachments, steerId, recover, mentions);
				let outcome: ChatSteerOutcome | void = onSteerRef.current
					? await deliver(id, recoverOnly)
					: { status: "not-accepted", reason: "chat.draft.steerTurnEnded", code: "CHAT_NO_ACTIVE_TURN" };
				// An agent that takes a steer only between steps (Qwen) can't take one while it waits on a
				// question: end the question, then steer once more, under a new id (the refusal is kept by id).
				if (outcome?.status === "not-accepted" && outcome.code === "CHAT_TURN_NOT_STEERABLE" && openQuestion) {
					await cancelOpenQuestion(openQuestion);
					openQuestion = undefined;
					const retryId = `${id}:after-question`;
					setSteerEchoes((current) => current.map((echo) => (echo.clientMessageId === id ? { ...echo, clientMessageId: retryId } : echo)));
					steeredId = retryId;
					outcome = await deliver(retryId, false);
				}
				// One the host only recorded settles its notes with the agent's answer, below.
				const pending = outcome?.status === "accepted" && outcome.pending;
				if (carried && !pending) settleCarried(id, carried, outcome?.status === "accepted" ? "accepted" : outcome?.status === "not-accepted" ? "refused" : "unknown");
				// A refused steer stays in the composer, so its echo goes.
				if (outcome?.status === "not-accepted") {
					dropEcho();
					// The turn ended between the composer choosing to steer and the steer landing
					// (a quick reply does). The message was meant for the agent either way: send it
					// as one, instead of leaving it in the composer with a note.
					// A retry sends again with the same id, which the daemon takes once.
					// A steered /btw went to the agent as text: sent now it would open a side chat instead.
					if ((outcome.code === "CHAT_NO_ACTIVE_TURN" || outcome.code === "TURN_FINISHED") && !attachments?.length && !carried?.ids.length && !/^\/btw(?:\s|$)/i.test(text)) {
						setSteerRefusalSent(true);
						// Saved as a send first, so a Retry resends the message rather than steering a later turn.
						if (draftPersistenceAvailable) markChatComposerDeliveryAsSend(draftScope, id);
						try {
							await sendWithRoute(undefined, text, undefined, id, undefined, excerpts, undefined, undefined, mentions, undefined, true);
						} catch (error) {
							const code = apiErrorCode(error);
							// A recovery's first attempt may have landed: keep its id until that is known.
							if (recoverOnly || !code || !SEND_REJECTIONS.has(code)) throw error;
							setSteerRefusalSent(false);
							return { status: "not-accepted", reason: apiErrorMessage(error, outcome.reason), code } as const;
						}
						return { status: "accepted" } as const;
					}
				} else {
					const acceptedAfterSequence = latestSequence() ?? 0;
					setSteerEchoes((current) => current.map((echo) =>
						echo.clientMessageId === steeredId && echo.acceptedAfterSequence === undefined ? { ...echo, acceptedAfterSequence } : echo));
					// The turn took the steer: bring the reader to it.
					if (target) setComposerSends((count) => count + 1);
					if (outcome?.status === "accepted" && outcome.queuedTurnId) void promoteQueuedTurn(outcome.queuedTurnId);
					await cancelOpenQuestion(openQuestion);
				}
				return outcome;
			} catch (error) {
				if (carried) settleCarried(id, carried, "unknown");
				dropEcho();
				throw error;
			}
		},
		[cancelOpenQuestion, carryComments, draftPersistenceAvailable, draftScope, latestSequence, openQuestionRequestId, promoteQueuedTurn, sendWithRoute, settleCarried, stableSteer, steerEchoTarget, steerInQueue, steerSessionId],
	);
	const acceptedClientMessageIdsNow = useMemo(
		() =>
			new Set(
				snapshot.items.flatMap((item) => {
					// A sent message's own row proves it arrived, as a steer's activity does; one still on its way proves nothing.
					if (item.kind === "message") {
						return !item.turnId?.startsWith(LOCAL_TURN_PREFIX) && item.role === "user" && item.origin === "human" && item.clientMessageId ? [item.clientMessageId] : [];
					}
					if (
						item.kind !== "activity" ||
						item.detail?.event !== "steer" ||
						item.detail.pending ||
						!item.detail.clientMessageId
					) return [];
					return [item.detail.clientMessageId];
				}),
			),
		[snapshot.items],
	);
	const acceptedClientMessageIds = useStableSet(acceptedClientMessageIdsNow);
	arrivedMessageIdsRef.current = acceptedClientMessageIds;
	useEffect(() => {
		if (!notesHere || !steerOutcomes) return;
		const saved = readCarriedByMessage();
		for (const [id, entry] of Object.entries(saved)) {
			if (steerOutcomes.get(id)?.state === "failed") settleCarried(id, entry.carried, "refused");
		}
	}, [notesHere, settleCarried, steerOutcomes]);
	// A message the chat shows arrived, though its send had no answer: its notes are sent.
	useEffect(() => {
		if (!notesHere) return;
		const saved = readCarriedByMessage();
		const arrived = [...acceptedClientMessageIds].filter((id) => id in saved);
		for (const id of arrived) settleCarriedArtifactComments(saved[id]!.carried, saved[id]!.sent);
		// One the composer still holds may be recovered: keep its text, without notes (pruneCarried lets it go).
		const live = liveMessageIds();
		const kept = (id: string) => !live || live.has(id);
		for (const id of arrived) {
			if (kept(id)) setCarriedByMessage(id, { ...saved[id]!, carried: { ids: [], text: saved[id]!.carried.text } });
		}
		forgetCarriedByMessage(arrived.filter((id) => !kept(id)));
		// One discarded before it showed arrived sent its notes too: those still as it carried them go.
		for (const [id, { notes }] of forgottenCarriedRef.current) {
			if (!acceptedClientMessageIds.has(id)) continue;
			forgottenCarriedRef.current.delete(id);
			// Settled even while another send carries one: that send's refusal must not bring it back.
			settleCarriedArtifactComments({ ids: unchangedArtifactNoteIds(notes, true), text: "" });
		}
	}, [acceptedClientMessageIds, liveMessageIds, notesHere]);
	// Frees notes of messages a closed chat left; runs after the arrival effect, which settles arrived ones.
	useEffect(() => {
		if (notesHere) pruneCarried(snapshot.sessionId);
	}, [notesHere, pruneCarried, snapshot.sessionId]);
	// Tell the tour once the chat holds something this composer sent, whether
	// its answer came back, was lost and recovered, or it went in as a steer.
	// A send the chat never shows (a refused steer, a bare /btw) doesn't count.
	useEffect(() => {
		const awaited = tourAwaitedIds.current;
		let arrived = false;
		for (const id of awaited) {
			if (!acceptedClientMessageIds.has(id)) continue;
			awaited.delete(id);
			arrived = true;
		}
		if (arrived) notifyComposerSent();
	}, [acceptedClientMessageIds, session?.id, session?.requestedOutput]);
	// The turn a confirmation is open for. Undo is not reversible and it changes what
	// the agent knows, so it is never one click.
	const [confirming, setConfirming] = useState<string | undefined>(undefined);
	// The agent can stop offering rollback while the confirmation is open, such as
	// after a switch to another provider; Confirm would then do nothing.
	const canRollback = Boolean(onRollback);
	// Counts rollback attempts; a failed one reopens its confirmation only while
	// it is still the latest, so one the agent stopped offering stays closed.
	const rollbackAttemptRef = useRef(0);
	useEffect(() => {
		if (canRollback) return;
		rollbackAttemptRef.current += 1;
		setConfirming(undefined);
	}, [canRollback]);
	const previewRollback = useStableCallback(onPreviewRollback);
	const surfaceRef = useRef<HTMLElement | null>(null);
	const ownComposerRef = useRef<ChatComposerHandle>(null);
	const composerFocusRef = composerRef ?? ownComposerRef;
	// Coming back to the Chat tab (Ctrl+Tab or a tab click) puts the caret back in the
	// composer, as the conversation panel stays mounted and nothing else refocuses it.
	// Only take focus that nothing else holds: the body, or the tab strip that switched.
	const chatTabInFront = !workspaceActiveTabKey && !reviewerActive && !shellActive;
	const chatTabWasInFront = useRef(chatTabInFront);
	useEffect(() => {
		const returned = chatTabInFront && !chatTabWasInFront.current;
		chatTabWasInFront.current = chatTabInFront;
		if (!returned) return;
		const active = document.activeElement;
		const unclaimed = !active || active === document.body ||
			(active.closest("[role='tab'], [role='tablist']") !== null && !active.closest("[role='dialog']"));
		if (!unclaimed) return;
		const composer = surfaceRef.current?.querySelector<HTMLElement>('[aria-label="Message the agent"]');
		if (composer?.getAttribute("aria-disabled") !== "true") composerFocusRef.current?.focus();
	}, [chatTabInFront, composerFocusRef]);
	const artifactSession = session?.requestedOutput === "artifact";
	// The sample prompts show only while the composer is empty: picking one hides
	// them, and clearing the draft brings them back. A saved draft hides them from
	// the first frame, so a remount (such as a project switch) never flashes them.
	const [composerEmpty, setComposerEmpty] = useState(() => {
		const { composer } = readChatSessionDraft(draftScope);
		return !composer.text.trim() && composer.attachments.length === 0 && !composer.excerpts?.length;
	});
	const annotationNavigationRef = useRef<((annotation: { text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number; activitySequence?: number }) => void) | null>(null);
	const navigateToAnnotation = useCallback((annotation: { text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number; activitySequence?: number }) => {
		annotationNavigationRef.current?.(annotation);
	}, []);
	const composerReserveRef = useRef<(() => void) | null>(null);
	const followComposerReserve = useCallback(() => composerReserveRef.current?.(), []);
	// This content remounts per session (it is keyed by the draft scope), so a
	// request still held after it applied would apply again to the next chat.
	useEffect(() => {
		if (!annotationNavigationRequest) return;
		navigateToAnnotation(annotationNavigationRequest);
		onAnnotationNavigationHandled?.(annotationNavigationRequest.id);
	}, [annotationNavigationRequest, navigateToAnnotation, onAnnotationNavigationHandled]);
	// Storage failures can be transient, so try again when the user comes back. Only while
	// the composer is empty: recovering remounts it, which would drop unsaved text.
	useEffect(() => {
		if (!onRetryDraftPersistence) return;
		const retry = () => {
			if (composerFocusRef.current?.isEmpty() !== false) onRetryDraftPersistence();
		};
		window.addEventListener("focus", retry);
		return () => window.removeEventListener("focus", retry);
	}, [onRetryDraftPersistence]);
	const [terminalFontSize, setTerminalFontSize] = useState(initialTerminalFontSize);
	const [fullscreenSurface, setFullscreenSurface] = useState<HTMLElement | null>(null);
	const isFullscreen = fullscreenSurface !== null;
	useEffect(() => {
		const handleFullscreenChange = () => {
			setFullscreenSurface(document.fullscreenElement === surfaceRef.current ? surfaceRef.current : null);
		};
		document.addEventListener("fullscreenchange", handleFullscreenChange);
		return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
	}, []);

	const updateTerminalFontSize = useCallback((delta: number) => {
		setTerminalFontSize((current) => {
			const next = clampTerminalFontSize(current + delta);
			window.localStorage?.setItem(terminalFontSizeStorageKey, String(next));
			return next;
		});
	}, []);

	const toggleFullscreen = useCallback(async () => {
		const surface = surfaceRef.current;
		if (!surface) return;
		try {
			if (document.fullscreenElement === surface) {
				await document.exitFullscreen();
				return;
			}
			await surface.requestFullscreen();
		} catch (error) {
			console.warn("Unable to toggle chat reviewer fullscreen", error);
		}
	}, []);

	// Cycle chat → reviewer → shells in strip order, wrapping. With no auxiliary
	// tabs there is nothing to cycle to and the shortcut is a no-op.
	const selectAdjacentTab = useCallback(
		(direction: -1 | 1) => {
			const tabs = [{ key: "chat", kind: "chat" as const }, ...orderedAuxiliaryTabs];
			if (tabs.length <= 1) return;
			const activeKey = workspaceActiveTabKey ?? (shellActive
				? shellTarget?.handleId
				: reviewerActive
					? reviewerTerminal
						? `reviewer:${reviewerTerminal.handleId}`
						: reviewerChat
							? `reviewer-chat:${reviewerChat.reviewId}`
							: "chat"
					: "chat");
			const activeIndex = tabs.findIndex((tab) => tab.key === activeKey);
			const currentIndex = activeIndex >= 0 ? activeIndex : 0;
			const next = tabs[(currentIndex + direction + tabs.length) % tabs.length];
			if (!next) return;
			if (next.kind === "chat") {
				onSelectChat?.();
				return;
			}
			if (next.kind === "reviewer") {
				onOpenReviewerTerminal?.(next.terminal);
				return;
			}
			if (next.kind === "reviewer-chat") {
				onOpenReviewerChat?.(next.terminal);
				return;
			}
			if (next.kind === "shell") {
				onSelectShellTerminal?.(next.terminal.handleId);
				return;
			}
			next.tab.onSelect();
		},
		[
			onOpenReviewerTerminal,
			onOpenReviewerChat,
			onSelectChat,
			onSelectShellTerminal,
			reviewerActive,
			reviewerChat,
			reviewerTerminal,
			orderedAuxiliaryTabs,
			shellActive,
			shellTarget,
			workspaceActiveTabKey,
		],
	);
	const handleChatTabsKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLDivElement>) => {
			if (
				event.target instanceof HTMLElement &&
				event.target.getAttribute("role") === "tab" &&
				event.key === "Tab" &&
				event.ctrlKey &&
				!event.altKey &&
				!event.metaKey
			) {
				event.preventDefault();
				selectAdjacentTab(event.shiftKey ? -1 : 1);
				return;
			}
			handleTerminalTabListKeyDown(event);
		},
		[selectAdjacentTab],
	);

	useEffect(
		() =>
			!hideHeader ? onDedicatedShortcut("close-shell-terminal", (handler) => aoBridge.app.onCloseShellTerminalShortcut(handler), () => {
				// Working in the right sidebar, the shortcut closes its tab instead.
				if (isSettingsPageOpen() || tabShortcutsTargetInspector()) return;
				if (closeFocusedSplitPane) closeFocusedSplitPane();
				else if (activeWorkspaceTab?.onClose) activeWorkspaceTab.onClose();
				else if (shellTarget) onCloseShellTerminal?.(shellTarget.handleId);
			}) : undefined,
		[activeWorkspaceTab, closeFocusedSplitPane, hideHeader, onCloseShellTerminal, shellTarget],
	);

	useEffect(() => {
		if (hideHeader) return;
		const disposePrevious = onDedicatedShortcut("previous-tab", (handler) => aoBridge.app.onPreviousTabShortcut(handler), () => {
			if (!isSettingsPageOpen() && !tabShortcutsTargetInspector()) selectAdjacentTab(-1);
		});
		const disposeNext = onDedicatedShortcut("next-tab", (handler) => aoBridge.app.onNextTabShortcut(handler), () => {
			if (!isSettingsPageOpen() && !tabShortcutsTargetInspector()) selectAdjacentTab(1);
		});
		return () => {
			disposePrevious();
			disposeNext();
		};
	}, [hideHeader, selectAdjacentTab]);

	const inspectorScoped = useTabShortcutsTargetInspector();
	useEffect(() => {
		// The right sidebar decides while the person works in it.
		if (hideHeader || inspectorScoped) return;
		aoBridge.app.setCloseShellTerminalShortcutEnabled(
			Boolean(closeFocusedSplitPane) || Boolean(activeWorkspaceTab?.onClose) || Boolean(shellTarget && onCloseShellTerminal),
		);
		return () => aoBridge.app.setCloseShellTerminalShortcutEnabled(false);
	}, [activeWorkspaceTab, closeFocusedSplitPane, hideHeader, inspectorScoped, onCloseShellTerminal, shellTarget]);

	// Keep the rollback affordance mounted while a new turn runs; disable it until
	// the daemon can safely accept it so the action row never shifts.
	const rollbackTarget =
		onRollback && !newWorkDisabled && snapshot.controller.state !== "hibernated"
			? (id: string) => setConfirming(id)
			: undefined;
	const discarded = snapshot.turns.filter((t) => t.rolledBack).length;

	const editHumanMessage = onEditMessage;
	const live = providerLive(snapshot);
	// Ranked only among what this person may answer: someone else's request never hides theirs.
	const answerableItems = useMemo(
		() => canAnswerRequest ? snapshot.items.filter((item) => item.kind !== "activity" || item.status !== "pending" || canAnswerRequest(item)) : snapshot.items,
		[canAnswerRequest, snapshot.items],
	);
	const pendingApproval = useMemo(
		() => latestPendingInteraction(answerableItems, "approval", turn, live),
		[answerableItems, turn, live],
	);
	const pendingUserInput = useMemo(
		() => latestPendingInteraction(answerableItems, "user_input", turn, live),
		[answerableItems, turn, live],
	);
	const reportSetUp = useContext(ReportChatSetUp);
	const chatAnswered = signInRequired || startupState === "failed" || hasPendingInteraction ||
		snapshot.turns.some((entry) => entry.state !== "queued" && entry.state !== "running") ||
		snapshot.items.some((item) => (item.kind === "message" && item.role === "assistant") || (item.kind === "activity" && item.activityKind === "error"));
	// A chat that is up with nothing coming: waited out rather than covered for good.
	const chatQuiet = snapshot.controller.state === "ready" && snapshot.turns.length === 0;
	const chatStalled = !startupState && !historyPending && !(session?.cloud && !session.runtimeConnected) && (controllerStopped || chatQuiet);
	// Whether it opened without a hello. A chat that stopped, failed or waits for a sign-in doesn't say, and Cloud knows by itself which of its chats greet.
	const opening = snapshot.items.find((item) => item.kind === "message");
	const personOpened = opening?.role === "user" && opening.origin === "human";
	const helloSeen = !personOpened && snapshot.items.some((item) => item.kind === "message" && item.role === "assistant");
	const noHello = session?.cloud ? undefined : helloSeen ? false : (chatAnswered ? personOpened : chatQuiet) || undefined;
	const setUpWait = chatAnswered ? 0 : noHello ? QUIET_SETUP_MS : STALLED_SETUP_MS;
	useEffect(() => {
		if (!reportSetUp || (!chatAnswered && !chatStalled)) return;
		const timer = window.setTimeout(() => reportSetUp(noHello), setUpWait);
		return () => window.clearTimeout(timer);
	}, [reportSetUp, chatAnswered, chatStalled, noHello, setUpWait]);
	const stableSettings = useStableValue(snapshot.settings);
	// Claude Code compacts at the window picked for it, well before its model's full context.
	const compactsAt = snapshot.harness === "claude-code" ? snapshot.settings?.autoCompactWindow : undefined;
	// The last compact's refusal. "A turn is running" holds only while one is: once it ends,
	// compacting can be tried again from the meter or with /compact.
	const compactRefusal = compactUnavailable === "Stop the current turn before compacting" && !durableTurn ? undefined : compactUnavailable;
	// The meter's compact button: the same action and refusals as typing /compact.
	const meterCompact = newWorkDisabled || snapshot.controller.state === "hibernated" || compactRefusal === "This agent cannot compact its history"
		? undefined
		: onCompact;
	const meterCompactBlocked = durableTurn
		? "Stop the current turn before compacting."
		: compacting
			? "Conversation history is already being compacted."
			: compactRefusal;
	const stableUsage = useStableValue(snapshot.usage);
	const { t } = useTranslation();
	// Reads saved state: a new function on each heldNotesVersion change redraws the composer's strip.
	const unsentContextLabel = useCallback((clientMessageId: string) => {
		const count = readCarriedByMessage()[clientMessageId]?.carried.ids.length ?? 0;
		return count > 0 ? t("browser.annotationCount", { count }) : undefined;
		// eslint-disable-next-line react-hooks/exhaustive-deps -- heldNotesVersion marks a change to what it reads.
	}, [t, heldNotesVersion]);
	// A reroute describes the model it was recorded against; once the user picks a
	// different model it no longer says anything about the next turn.
	const currentModelReroute =
		snapshot.modelReroute &&
		(!snapshot.modelReroute.fromModel ||
			!snapshot.settings.model ||
			snapshot.modelReroute.fromModel === snapshot.settings.model)
			? snapshot.modelReroute
			: undefined;
	const stableModelReroute = useStableValue(currentModelReroute);
	const stablePendingApproval = useStableValue(pendingApproval);
	const stablePendingUserInput = useStableValue(pendingUserInput);
	const currentPendingRequestIdRef = useRef<string | undefined>(undefined);
	currentPendingRequestIdRef.current = stablePendingUserInput?.requestId;
	const hasSavedElicitationDraftsRef = useRef<boolean | null>(null);
	useEffect(() => {
		hasSavedElicitationDraftsRef.current = null;
	}, [draftPersistenceAvailable, draftScopeKey]);
	useEffect(() => {
		if (!draftPersistenceAvailable || savedCopy) return;
		if (stablePendingUserInput) {
			hasSavedElicitationDraftsRef.current = true;
		} else if (hasSavedElicitationDraftsRef.current === false) {
			return;
		}
		const savedIds = Object.keys(readChatSessionDraft(draftScope).elicitations ?? {});
		if (savedIds.length === 0) {
			hasSavedElicitationDraftsRef.current = Boolean(stablePendingUserInput);
			return;
		}
		const turnRunning = turn?.state === "running";
		const authoritativeHistory = !loadingQuietly && !hasOlder && settingsReady && snapshot.turns.length > 0;
		let remaining = savedIds.length;
		for (const savedRequestId of savedIds) {
			const resolved = snapshot.items.some(
				(item) =>
					item.kind === "activity" &&
					item.requestId === savedRequestId &&
					item.status !== "running" &&
					item.status !== "pending",
			);
			const stillPending = snapshot.items.some(
				(item) =>
					item.kind === "activity" &&
					item.activityKind === "user_input" &&
					item.status === "pending" &&
					item.requestId === savedRequestId,
			);
			if (resolved || (authoritativeHistory && !stillPending && !turnRunning)) {
				if (clearChatElicitationDraft(draftScope, savedRequestId).cleared) {
					remaining -= 1;
				}
			}
		}
		hasSavedElicitationDraftsRef.current = remaining > 0;
	}, [draftPersistenceAvailable, draftScope, hasOlder, loadingQuietly, savedCopy, settingsReady, snapshot.items, snapshot.turns.length, stablePendingUserInput, turn?.state]);
	// A review offer, and a bot's choice question, is a card in the timeline, not in the dock.
	const questionInChat = stablePendingUserInput && asksInTimeline(stablePendingUserInput, snapshot.harness, bubbleChat) ? stablePendingUserInput : undefined;
	const botQuestion = useMemo(
		() =>
			questionInChat
				? {
						id: questionInChat.id,
						harness: snapshot.harness,
						draftScope: draftPersistenceAvailable ? draftScope : undefined,
						onResolve: onResolveInput,
					}
				: undefined,
		[draftPersistenceAvailable, draftScope, questionInChat, snapshot.harness, onResolveInput],
	);
	const hasVisibleItems = snapshot.items.some((item) => !isSilentProviderSwitch(item) && !isStandaloneSessionRename(item));
	const hasTurn = Boolean(turn);
	const composerSettings = useMemo(
		() =>
			settingsReady && (onChooseSettings || onChooseConfigOption) ? (
				<TurnSettingsBar
					agentSwitch={agentSwitch}
					beforePicker={!agentSwitch ? undefined : settingsHeld && !stableUsage && snapshot.controller.state !== "stopped"
						? <span className="size-7 shrink-0" />
						: <ContextMeter usage={stableUsage} compactsAt={compactsAt} onCompact={meterCompact} compactBlockedReason={meterCompactBlocked} compactNote={compactNote} />}
					// While the agent wakes or starts; a chat reads "hibernated" until ready.
					modelsLoading={settingsLoading && allowDeviceCatalog}
					lastModel={lastModel}
					models={models ?? []}
					catalogSource={catalogSource}
					customEndpointCatalog={customEndpointCatalog}
					settings={stableSettings}
					onRememberPermissions={onRememberPermissions}
					rememberPermissionsPending={rememberPermissionsPending}
					rememberPermissionsError={rememberPermissionsError}
					rememberedPermissionMode={rememberedPermissionMode}
					appPermissionMode={appPermissionMode}
					onRememberForAllProjects={onRememberForAllProjects}
					harness={snapshot.harness}
					showApprovalMode={(showApprovalMode ?? !session?.cloud) && !(settingsHeld && !stableSettings?.approvalMode)}
					permissionsFixed={permissionsFixed}
					approvalModes={approvalModes}
					approvalModeLimits={approvalModeLimits}
					reroute={stableModelReroute}
					onChange={newWorkDisabled ? undefined : onChooseSettings}
					configOptions={configOptions ?? []}
					onChangeConfigOption={newWorkDisabled ? undefined : onChooseConfigOption}
					lockedReason={settingsLockedReason}
					configPending={configOptionPending}
					autoSelectEffortOnOpen={!hasVisibleItems && !hasTurn}
					error={configOptionError}
					// Turn settings require a live controller even while messages can queue.
				// A background resume keeps the controls visible with their last values.
					disabled={
							(!agentResuming && (
								snapshot.controller.state === "connecting" ||
								snapshot.controller.state === "stopped"
							)) ||
							settingsLoading ||
							session?.provisionState === "provisioning" ||
							// A save in flight is not here: the bar holds back what cannot overlap one.
							controllerTransitioning || newWorkDisabled || settingsLocked
						}
				/>
			) : null,
		[
			settingsReady,
			settingsLocked,
			settingsLockedReason,
			settingsLoading,
			settingsHeld,
			allowDeviceCatalog,
			lastModel,
			configOptionError,
			configOptionPending,
			configOptions,
			controllerTransitioning,
			models,
			agentSwitch,
			stableUsage,
			meterCompact,
			meterCompactBlocked,
			newWorkDisabled,
			session?.provisionState,
			onChooseConfigOption,
			onChooseSettings,
			onRememberPermissions,
			rememberPermissionsPending,
			rememberPermissionsError,
			rememberedPermissionMode,
			appPermissionMode,
			onRememberForAllProjects,
			showApprovalMode,
			permissionsFixed,
			approvalModes,
			approvalModeLimits,
			session?.cloud,
			snapshot.controller.state,
			hasVisibleItems,
			hasTurn,
			stableModelReroute,
			stableSettings,
			compactsAt,
		],
	);
	const canPlanMode = can(snapshot, "plan_mode");
	// A switch the chat's history shows (made here before, elsewhere, or by `ao session switch`) is this install's switch signal.
	const historyShowsSwitch = snapshot.items.some((item) => item.kind === "activity" && item.detail?.event === "provider_switch" && !item.detail.switching);
	useEffect(() => {
		if (historyShowsSwitch) markAgentSwitched(snapshot.sessionId);
	}, [historyShowsSwitch, snapshot.sessionId]);
	// The one-time agent switch coachmark: only on a live chat's own composer, never mid-turn.
	// Only where switching is possible now: not refused (a Cloud chat someone else started, read-only,
	// or a switch in progress) and, where the chat names its agents, with another one to pick.
	const switchPossible = Boolean(agentSwitch) && !agentSwitch?.disabled &&
		(agentSwitch?.agents === undefined || agentSwitch.agents.filter((agent) => !agent.unavailable).length > 1);
	const showSwitchCoachmark = switchPossible && !draftSettings && !terminated && !settingsHeld && !inspectorScoped;
	const switchCoachmarkBusy = Boolean(turn) || snapshot.controller.state === "busy";
	const composerSettingsSlot = useMemo(
		() =>
			draftSettings ?? (
				<>
					{agentSwitch ? null : <ContextMeter usage={stableUsage} compactsAt={compactsAt} onCompact={meterCompact} compactBlockedReason={meterCompactBlocked} compactNote={compactNote} />}
					{/* Shown so the chat reads as itself, but nothing runs its picks until it is restored. */}
					{composerSettings ? <div inert={terminated || settingsHeld || undefined} className="contents">{composerSettings}</div> : null}
					{showSwitchCoachmark ? <AgentSwitchCoachmark sessionId={snapshot.sessionId} busy={switchCoachmarkBusy} /> : null}
				</>
			),
		[draftSettings, agentSwitch, stableUsage, compactsAt, meterCompact, meterCompactBlocked, composerSettings, terminated, settingsHeld, showSwitchCoachmark, snapshot.sessionId, switchCoachmarkBusy],
	);
	const composerAddMenuItems = useMemo(
		() =>
			agentSwitch && !terminated && !settingsHeld ? (
				<ComposerModeItems
					configOptions={configOptions ?? []}
					settings={stableSettings}
					nativePlan={canPlanMode}
					onChange={newWorkDisabled ? undefined : onChooseSettings}
					onChangeConfigOption={newWorkDisabled ? undefined : onChooseConfigOption}
					disabled={configOptionPending || controllerTransitioning || settingsLocked}
					lockedReason={settingsLockedReason}
				/>
			) : undefined,
		[agentSwitch, terminated, settingsHeld, configOptions, stableSettings, canPlanMode, newWorkDisabled, onChooseSettings, onChooseConfigOption, configOptionPending, controllerTransitioning, settingsLocked, settingsLockedReason],
	);
	const composerContextChip = useMemo(
		() => (artifactNotes.length > 0 ? <ArtifactNotesCards entries={artifactNotes} onOpen={openArtifactNote} /> : undefined),
		[artifactNotes],
	);
	const composerApproval = useMemo(
		() =>
			stablePendingApproval ? (
				<ComposerLinkProvider>
					<ApprovalCard
						activity={stablePendingApproval}
						onDecide={onDecide}
						busy={busy || !onDecide}
						lockedReason={onDecide ? undefined : composerLockedPlaceholder ?? (savedCopy ? "Loading conversation" : undefined)}
						embedded
					/>
				</ComposerLinkProvider>
			) : undefined,
		[busy, composerLockedPlaceholder, onDecide, savedCopy, stablePendingApproval],
	);
	const composerElicitation = useMemo(
		() =>
			stablePendingUserInput && !questionInChat ? (
				<ComposerLinkProvider>
					<ElicitationDock
						key={`${draftScopeKey}:${draftPersistenceAvailable ? "saved" : "memory"}:${stablePendingUserInput.id}`}
						activity={stablePendingUserInput}
						harness={snapshot.harness}
						draftScope={draftPersistenceAvailable ? draftScope : undefined}
						currentPendingRequestIdRef={currentPendingRequestIdRef}
						onResolve={onResolveInput}
					/>
				</ComposerLinkProvider>
			) : undefined,
		[draftPersistenceAvailable, draftScope, draftScopeKey, onResolveInput, questionInChat, snapshot.harness, stablePendingUserInput],
	);
	const workingPastQuestion =
		turn?.state === "running" && stablePendingUserInput?.turnId === turn.id && outlivesTurn(stablePendingUserInput);
	const requestAnnouncement = useMemo(
		() =>
			stablePendingApproval
				? approvalAnnouncement(stablePendingApproval)
				: stablePendingUserInput && !workingPastQuestion
					? questionAnnouncement(stablePendingUserInput, snapshot.harness, draftPersistenceAvailable ? draftScope : undefined)
					: undefined,
		[draftPersistenceAvailable, draftScope, snapshot.harness, stablePendingApproval, stablePendingUserInput, workingPastQuestion],
	);
	const canSteerQueuedMessage =
		Boolean(onPromoteQueuedTurn) && can(snapshot, "steer") && !steerUnsupported && turn?.state === "running" && !stoppingTurn;
	// Starting the queue sends its earliest turn, which may be one the dock does not
	// show. Offer Send now only on that turn, and not while a promotion or reorder is on its way.
	const queueHeadTurnId = fullQueuedTurnOrder(snapshot, [])[0];
	const canSendQueuedMessageNow =
		Boolean(onPromoteQueuedTurn) &&
		queueWaiting &&
		!promoteQueuedTurnPendingTurnId &&
		pendingQueueReorders === 0 &&
		visibleQueuedMessages.find((message) => !message.pending)?.turnId === queueHeadTurnId;
	// A failure the host recorded shows until the person retries; one this view saw first
	// (a refused request) shows over it.
	const queuedSteerFailures = useMemo(
		() => (queuedSteerErrors && Object.keys(queuedSteerErrors).length > 0 ? { ...queuedSteerErrors, ...steerErrors } : steerErrors),
		[queuedSteerErrors, steerErrors],
	);
	// The composer sits outside the timeline's image source, so its dock is told
	// where staged files are read from, the same way the timeline resolves them.
	const queuedLocalBaseUrl = useSyncExternalStore(subscribeApiBaseUrl, getApiBaseUrl, getApiBaseUrl);
	const queuedAttachmentSource = useMemo(
		() => ({
			sessionId: snapshot.sessionId,
			apiBaseUrl: activeRemoteHostId ? assetBaseUrl ?? null : assetBaseUrl ?? queuedLocalBaseUrl,
		}),
		[activeRemoteHostId, assetBaseUrl, queuedLocalBaseUrl, snapshot.sessionId],
	);
	const queuedPromptActions = useMemo(() => {
		const waiting = waitsInChat ? [...queuedMessages, ...pendingQueuedMessages] : queuedMessages;
		if (!queuedInline || (newWorkDisabled && !waitsInChat) || waiting.length === 0) return undefined;
		return new Map(waiting.map(({ turnId, message }): [string, QueuedPromptAction] => [turnId, {
			onEdit: !newWorkDisabled && !turnId.startsWith("local:") && draftPersistenceAvailable && onEditQueuedTurn && (canEditQueuedMessage?.(message) ?? true)
				? () => beginQueuedEdit(turnId, message.text) : undefined,
			onDelete: !newWorkDisabled && !turnId.startsWith("local:") && onCancelQueuedTurn && (canCancelQueuedMessage?.(message) ?? true)
				? () => handleCancelQueuedTurn(turnId) : undefined,
			busy: Boolean(queueEdit?.clientMessageId) || cancelQueuedTurnPendingTurnId === turnId || promoteQueuedTurnPendingTurnId === turnId,
			...(waitsInChat ? {
				waits: true,
				error: queuedSteerFailures[turnId],
				...(canSteerQueuedMessage && !turnId.startsWith("local:") && !steeringQueuedTurnIds?.has(turnId) && (maySteerQueuedMessage?.(message) ?? true)
					? { onSteer: () => void promoteQueuedTurn(turnId), steerHint } : {}),
			} : {}),
		}]));
	}, [canSteerQueuedMessage, maySteerQueuedMessage, promoteQueuedTurn, promoteQueuedTurnPendingTurnId, waitsInChat, queuedSteerFailures, steerHint, steeringQueuedTurnIds, beginQueuedEdit, canCancelQueuedMessage, canEditQueuedMessage, cancelQueuedTurnPendingTurnId, draftPersistenceAvailable, handleCancelQueuedTurn, newWorkDisabled, onCancelQueuedTurn, onEditQueuedTurn, queueEdit?.clientMessageId, pendingQueuedMessages, queuedInline, queuedMessages]);
	const focusComposer = useCallback(() => composerFocusRef.current?.focus(), [composerFocusRef]);
	const queuedRevision = (turnId: string | undefined) => queuedMessages.find((entry) => entry.turnId === turnId)?.message.revision;
	const editedRevision = queuedRevision(queueEdit?.turnId);
	const editedElsewhere = Boolean(queueEdit && !queueEdit.clientMessageId && queueEdit.expectedRevision !== undefined &&
		editedRevision !== undefined && editedRevision !== queueEdit.expectedRevision);
	const editedInComposerTurnId = composerApproval || composerReader || editedElsewhere ? undefined : queueEdit?.turnId;
	const hiddenQueuedTurnId = editedInComposerTurnId ??
		(savedQueueEdit && queuedRevision(savedQueueEdit.turnId) === savedQueueEdit.revision ? savedQueueEdit.turnId : undefined);
	const dockQueuedMessages = useMemo(
		() => (hiddenQueuedTurnId ? visibleQueuedMessages.filter((message) => message.turnId !== hiddenQueuedTurnId) : visibleQueuedMessages),
		[hiddenQueuedTurnId, visibleQueuedMessages],
	);
	const composerQueuedDock = useMemo(
		() =>
			dockQueuedMessages.length > 0 || queuedRelays.length > 0 ? (
				<QueuedMessageDock
					messages={dockQueuedMessages}
					relays={queuedRelays}
					relayDetailsContainer={fullscreenSurface}
					openMemory={queuedDockOpen}
					attachmentSource={queuedAttachmentSource}
					editingTurnId={editedInComposerTurnId ? undefined : queueEdit?.turnId}
					disabled={Boolean(queueEdit?.clientMessageId)}
					canSteer={canSteerQueuedMessage && dockQueuedMessages.length > 0}
					canSteerMessage={maySteerQueuedMessage}
					canSendNow={canSendQueuedMessageNow && hiddenQueuedTurnId !== queueHeadTurnId}
					onPromoteQueuedTurn={newWorkDisabled || !onPromoteQueuedTurn ? undefined : promoteQueuedTurn}
					onBeginQueuedEdit={
						newWorkDisabled || !draftPersistenceAvailable || !onEditQueuedTurn ? undefined : beginQueuedEdit
					}
					canEditMessage={canEditQueuedMessage}
					// Delete only where the chat can stop the message's turn: without
					// that it would do nothing.
					onCancelQueuedTurn={newWorkDisabled || !onCancelQueuedTurn ? undefined : handleCancelQueuedTurn}
					canCancelMessage={canCancelQueuedMessage}
					onReorderQueuedTurns={newWorkDisabled || !onReorderQueuedTurns ? undefined : reorderQueuedTurns}
					promotePendingTurnId={promoteQueuedTurnPendingTurnId}
					cancelPendingTurnId={cancelQueuedTurnPendingTurnId}
					steerErrors={queuedSteerFailures}
					steeringTurnIds={steeringQueuedTurnIds}
				/>
			) : null,
		[
			beginQueuedEdit,
			canCancelQueuedMessage,
			canEditQueuedMessage,
			canSteerQueuedMessage,
			maySteerQueuedMessage,
			canSendQueuedMessageNow,
			cancelQueuedTurnPendingTurnId,
			draftPersistenceAvailable,
			fullscreenSurface,
			handleCancelQueuedTurn,
			newWorkDisabled,
			onCancelQueuedTurn,
			onEditQueuedTurn,
			onPromoteQueuedTurn,
			onReorderQueuedTurns,
			reorderQueuedTurns,
			promoteQueuedTurn,
			promoteQueuedTurnPendingTurnId,
			queueEdit?.clientMessageId,
			queueEdit?.turnId,
			editedInComposerTurnId,
			hiddenQueuedTurnId,
			queueHeadTurnId,
			queuedAttachmentSource,
			queuedRelays,
			queuedSteerFailures,
			steeringQueuedTurnIds,
			dockQueuedMessages,
		],
	);
	const composerDraftSeed = useMemo(
		() => (queueEdit ? { id: `${queueEdit.turnId}:${queueEdit.ownerId ?? queueEdit.expectedRevision ?? "legacy"}`, text: queueEdit.text, attachments: queueEdit.attachments, stagedAttachments: queueEdit.stagedAttachments } : undefined),
		[queueEdit],
	);
	const sentMessageList = useMemo(
		() => sentMessageHistory(snapshot, localEchos ?? [], openingTurnId, backgroundWakeQueuedTurnIds),
		[backgroundWakeQueuedTurnIds, localEchos, openingTurnId, snapshot],
	);
	// Stable across streaming deltas, so the memoized composer only renders for a new prompt.
	const sentMessages = useStableValue(sentMessageList);
	// Empty chats center the prompt; once a turn or item exists the composer docks
	// at the bottom and stays there for the rest of the session.
	const orchestratorStarting = sessionRole === "orchestrator" && startupState !== "failed" && (
		startupState === "provisioning" || agentResuming ||
		(!loadingQuietly && (snapshot.controller.state === "connecting" || snapshot.controller.state === "recovering"))
	);
	// A boat or Freestyle Chat session starting or waking stays on its conversation:
	// the composer shimmers and its messages wait in the control plane's turn
	// queue until the worker connects (cloudChatStartingInPlace).
	const cloudStarting = cloudChatStartingInPlace(session);
	// A local or other-provider orchestrator opens its composer once it is up.
	const startupQueues = cloudStarting || (session?.provisionState === "provisioning" && sessionRole !== "orchestrator");
	const orchestratorBlocksComposer = orchestratorStarting && !startupQueues;
	// A message the user sent whose turn the snapshot does not hold yet: still on
	// its way, or accepted before the next read lands. A next message waits behind
	// it, so the composer keeps saying so until the turn itself is in the snapshot,
	// and from then on the turn's own state decides (a turn that already finished
	// reads as idle). A failed send drops its echo; one kept to show a failure is
	// not waiting on anything, and an opening brief has the startup's own words.
	const sentTurnPending = useMemo(() => sendAwaitingTurn || (localEchos ?? []).some((echo) =>
		!echo.opening && !echo.delivery &&
		!(echo.turnId && snapshot.turns.some((entry) => entry.id === echo.turnId)) &&
		!snapshot.items.some((item) => echoMatchesItem(echo, item, NO_TURN_IDS))),
	[localEchos, sendAwaitingTurn, snapshot.items, snapshot.turns]);
	// One steady line for the whole start. A local start runs its steps in a
	// second or two, and naming each one flickered through the placeholder.
	const setupPlaceholder = "Starting your orchestrator";
	// Arriving from the terminal reuses the startup composer: the shimmer plus a
	// placeholder that follows the controller. Leaving for the terminal
	// (newWorkDisabled) stays quiet, since that screen is about to go away.
	const arrivingInChat = (Boolean(controllerTransitioning) || historyPending) && !accountMoving && !newWorkDisabled && startupState !== "provisioning";
	// A new orchestrator has no conversation to restore; keep the start's words.
	const arrivingPlaceholder = sessionRole === "orchestrator" && !historyPending && !session?.lastUserMessageAt
		? setupPlaceholder
		: historyPending || snapshot.controller.state === "connecting" || snapshot.controller.state === "recovering"
		? "Restoring your conversation"
		: "Starting the chat agent";
	const compactStartup = sessionRole === "orchestrator" && startupState === "failed" ? startup : undefined;
	// Arriving in a chat that already has messages docks the composer at the
	// bottom while they load; a chat with none opens centered like any new chat.
	const arrivingWithHistory = arrivingInChat && (historyPending || Boolean(session?.lastUserMessageAt));
	// A chat started from the new chat page holds the start-up shimmer from the
	// send until the agent picks the brief up, on that page and on the session's.
	const openingStarting = Boolean(openingStartedAt) && startupState !== "failed" && !openingTurnSettled(snapshot, controllerStopped) &&
		!(turn?.state === "running" && snapshot.controller.state !== "connecting");
	// A bot's chat stays open while its agent is stopped: a send resumes it (sendCommand).
	const stoppedLocksComposer = snapshot.controller.state === "stopped" && !suppressStopped && !accountMoveQueues &&
		!terminated && !startupReconnecting && (session?.provisionState === "failed" || (!resumingAgent && !bot));
	const agentLocksComposer = orchestratorBlocksComposer || stoppedLocksComposer;
	const resumingLabel = sessionRole === "orchestrator" ? "Starting the orchestrator" : "Resuming agent";
	const sendHeldReason = sendBlockedReason ?? (agentResuming && agentLocksComposer ? resumingLabel : undefined);
	const composerDisabled = !queueEdit?.clientMessageId && (
		(agentLocksComposer && !agentResuming) ||
		(openingStarting && !session && !followUpWhileOpening) ||
		Boolean(movedToLabel) ||
		(controllerTransitioning && !accountMoveQueues) ||
		(newWorkDisabled && sendBlockedReason === undefined) ||
		composerLockedPlaceholder !== undefined
	);
	// An existing session opens docked before its history is read, never centered
	// and then dropped once it loads. One that turns out empty stays docked: only a
	// chat known to be new (the new chat page, a session still being created) centers.
	// Settled the first time the chat itself shows: behind a shell tab the surface
	// holds a fallback, and the stand-in only arrives once Chat is picked. Until
	// then it counts as docked, so nothing glides in when Chat appears.
	const [settledDocked, setSettledDocked] = useState<boolean | undefined>(shellActive ? undefined : historyUnread);
	if (settledDocked === undefined && !shellActive) setSettledDocked(historyUnread);
	// Older history remains above whatever is loaded (a page of only PR updates,
	// say): the chat is not new, so it stays docked with its earlier messages to load.
	const openedDocked = settledDocked !== false || Boolean(hasOlder);
	const conversationEmpty = !openedDocked && !arrivingWithHistory && !hasVisibleItems && !turn && !limitedTurn && (localEchos?.length ?? 0) === 0 && (!hasStartup || sessionRole === "orchestrator");
	// With comments, the composer keeps the messages' column (the Timeline's), whose margin holds their icons.
	const commentColumn = Boolean(useContext(CommentMarkersContext));
	const welcomeKind: WelcomeKind = artifactSession ? "artifact" : sessionRole === "orchestrator" ? "orchestrator" : "chat";
	// An orchestrator's empty chat asks in orchestration terms; its surface says
	// "first task" instead while the project has no workers (welcomeHeading).
	// The random seed is chosen once on ChatWorkspace mount so re-renders never
	// shuffle the heading underneath the user.
	const emptyChatHeading = welcomeHeading ?? t(
		welcomeKind === "artifact" ? "chat.welcome.artifactHeading"
		: welcomeKind === "orchestrator" ? pickWelcomeHeading(ORCHESTRATOR_WELCOME_HEADINGS, welcomeHeadingSeed)
		: pickWelcomeHeading(CHAT_WELCOME_HEADINGS, welcomeHeadingSeed),
	);
	const newChatOffer = useContext(NewChatOffer);
	const offersInNewChat = Boolean(newChatOffer) && primarySessionSurface && !historyPending && !historyUnknown && !hasOlder && !localEchos?.length && !snapshot.items.some((item) => isUserQueuePrompt(item) || isHumanSteer(item));
	const composerBoxRef = useRef<HTMLDivElement>(null);
	const limitedNotice = limitedTurn?.usageLimit ? (
		<UsageLimitRow>
			{agentSwitch?.account?.progress ? (
				<p role="status" className="text-right text-xs text-muted-foreground">{agentSwitch.account.progress}</p>
			) : null}
			{retryControl ? (
				<UsageLimitNotice
					key={limitedTurn.id}
					className="justify-end"
					usageLimit={limitedTurn.usageLimit}
					// Cloud reports the limit with its reset, so no lookup follows there.
					limitedAt={session?.cloud ? undefined : limitedTurn.completedAt}
					onResume={() => { void Promise.resolve(retryControl.resumeOnPick ? retryControl.resumeOnPick(limitedTurn.id) : retryControl.retry(limitedTurn.id)).catch(() => undefined); }}
					resumeOn={retryControl.resumeOn}
					onAutoResumeChange={retryControl.setAutoResume
						? (enabled) => { void Promise.resolve(retryControl.setAutoResume?.(limitedTurn.id, enabled)).catch(() => undefined); }
						: undefined}
					pending={retryControl.pending || retryControl.autoResumePending}
					// Resume on a picked agent is a send, which the daemon takes behind queued messages
					// (a failed turn holds them). Only a plain retry needs every turn closed.
					disabled={Boolean((retryControl.resumeOnPick ? snapshot.turns.some((entry) => entry.state === "running") : durableTurn) || busy || newWorkDisabled || agentInputDisabled || controllerTransitioning || agentResuming || agentSwitch?.account?.progress)}
					error={(retryControl.turnId === limitedTurn.id ? retryControl.error : undefined) ??
						(retryControl.autoResumeTurnId === limitedTurn.id ? retryControl.autoResumeError : undefined)}
					// Until an agent is picked, say that picking one is a way on.
					hint={agentSwitch && !agentSwitch.account?.progress && !agentSwitch.disabled && !agentSwitch.pending
						? <UsageLimitSwitchHint currentHarness={snapshot.harness} hostId={agentSwitch.hostId} agents={agentSwitch.agents} />
						: undefined}
				/>
			) : null}
		</UsageLimitRow>
	) : undefined;

	// Mirror whether an in-flow notice sits above the composer stack onto the
	// placement ancestor so CSS avoids `[data-composer-placement="dock"]:has(...)`
	// invalidations across the chat container on every streaming chunk.
	useLayoutEffect(() => {
		const box = composerBoxRef.current;
		const column = box?.parentElement;
		const placement = box?.closest<HTMLElement>("[data-composer-placement]");
		if (!box || !column || !placement) return;
		const sync = () => {
			let inFlow = false;
			for (let node = box.previousElementSibling; node; node = node.previousElementSibling) {
				if (!node.hasAttribute("data-chat-composer-box")) {
					inFlow = true;
					break;
				}
			}
			if (!inFlow) {
				const stack = box.querySelector<HTMLElement>(":scope > [data-chat-composer-stack]");
				if (stack) {
					for (let node = stack.previousElementSibling; node; node = node.previousElementSibling) {
						if (!node.hasAttribute("data-chat-composer-stack")) {
							inFlow = true;
							break;
						}
					}
				}
			}
			placement.toggleAttribute("data-composer-in-flow-notice", inFlow);
		};
		sync();
		if (typeof MutationObserver === "undefined") return () => placement.removeAttribute("data-composer-in-flow-notice");
		const obs = new MutationObserver(sync);
		obs.observe(column, { childList: true });
		obs.observe(box, { childList: true });
		return () => {
			obs.disconnect();
			placement.removeAttribute("data-composer-in-flow-notice");
		};
	}, [conversationEmpty, uiSessionId]);

	const filesHostId = sessionHostId(session, activeRemoteHostId);
	const markdownFileSource = useMemo(
		() => ({ sessionId: snapshot.sessionId, hostId: filesHostId }),
		[snapshot.sessionId, filesHostId],
	);
	// What the chips in the composer and in sent messages show on hover.
	const chipSessionSourceKind = sessionLinkSourceKind ?? (session?.cloud ? "cloud" : undefined);
	const chipSources = useMemo<ComposerChipSources>(
		() => ({ skills: skills ?? NO_SKILLS, sessionHostId: activeRemoteHostId, sessionSourceKind: chipSessionSourceKind, openSession: onSessionLinkOpen, markdownFileSource }),
		[skills, activeRemoteHostId, chipSessionSourceKind, onSessionLinkOpen, markdownFileSource],
	);

	const mentionProjectId = session?.workspaceId ?? startsInProjectId;
	const mentionSessionId = session?.id;
	const mentionsFromCloud = startsInCloud || chipSessionSourceKind === "cloud";
	const mentionHostId = activeRemoteHostId === LOCAL_HOST ? undefined : activeRemoteHostId;
	const sessionMentions = useMemo<ComposerChatPlace>(
		() => ({ sessionId: mentionSessionId, projectId: mentionProjectId, hostId: mentionHostId, cloud: mentionsFromCloud }),
		[mentionHostId, mentionProjectId, mentionSessionId, mentionsFromCloud],
	);

	const controllerInput: ControllerNoticeInput = {
		controller: snapshot.controller,
		quietConnect: loadingQuietly || (Boolean(openingStartedAt) && !firstTurnSettled(snapshot)),
		provisionState: orchestratorStarting ? "provisioning" : session?.provisionState,
		needsResume: session?.needsResume,
		transitioning: controllerTransitioning || accountSwitching || agentResuming,
		automaticWakePending: suppressStopped,
		reconnecting: startupReconnecting,
		// A hidden notice must not keep re-checking: that would resume an archived chat unasked.
		onResume: newWorkDisabled || resumeHidden ? undefined : onResumeAgent,
		resuming: resumingAgent,
		resumeError: resumeError,
		resumeOpenElsewhere: resumeOpenElsewhere,
		harness: snapshot.harness,
		onOpenShell: onOpenShell,
		openingShell: openingShell,
		shellError: shellError,
		signInRequired: signInRequired,
		moving: moving?.phase === "moving" || moving?.phase === "done" ? moving.targetLabel : undefined,
		movedTo: movedToLabel && moveState.movedTo
			? { ...moveState.movedTo, open: moveState.movedTo.canOpen ? () => moveActions.current.open?.() : undefined }
			: undefined,
		pendingMove: moveState.pending && !terminated
			? {
				label: moveState.pending.label,
				keeping: moveState.pending.keeping,
				finish: moveState.pending.canFinish ? () => moveActions.current.finish?.() : undefined,
				keepHere: () => void moveActions.current.keepHere?.(),
			}
			: undefined,
	};
	useOpenElsewhereRecheck(controllerInput);
	// An archived chat reads as an ordinary one: sending to it restores it, and the
	// composer, not a notice, says so until the agent is back.
	// A moved chat keeps a notice pointing to where it continues.
	const controllerState = resumeHidden && !movedToLabel ? null : controllerNotice(controllerInput, t);
	// Rebuilt only when what it shows or calls changes, so the memoized composer is
	// not redrawn on every render. The notice's handlers close over only these two.
	const controllerKey = controllerState && JSON.stringify(controllerState);
	const controllerBand = useMemo(
		() => (controllerState ? <ControllerBand notice={controllerState} /> : undefined),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[controllerKey, onResumeAgent, onOpenShell],
	);
	const composerTrayBand = useMemo(
		() => (chatLogin.band ? <ChatLoginBand {...chatLogin.band} /> : controllerBand),
		[chatLogin.band, controllerBand],
	);
	// Where there is no chat box to hang it on, the same band stands as its own card.
	const standaloneBand = composerTrayBand
		? <div className="rounded-[var(--radius-chat-composer)] border border-border bg-surface">{composerTrayBand}</div>
		: null;

	const fileAnnotationContext = useMemo<FileAnnotationContextValue | undefined>(
		() => fileReferenceDelivery === "text" && !fileAnnotationResolver
			? undefined
			: { sessionId: snapshot.sessionId, hostId: activeRemoteHostId, onOpen: onOpenFileAnnotation, generation: fileNavigationGeneration, resolver: fileAnnotationResolver },
		[activeRemoteHostId, fileAnnotationResolver, fileReferenceDelivery, onOpenFileAnnotation, snapshot.sessionId],
	);

	const [botActionError, setBotActionError] = useState<string>();
	const [pendingReaction, setPendingReaction] = useState<BotReaction & { key: string }>();
	const removedReactionKey = "ao.chat.removedReactions." + draftScopeKey;
	const [removedReactions, setRemovedReactions] = useState(() => bot ? readRemovedReactions(removedReactionKey) : new Set<string>());
	const stableJoinedReactions = useStableList(joinedReactions, item => item.id, sameContent);
	const stableReactions = useStableList(reactionEntries, entry => entry[0], sameContent);
	const visibleReactions = useMemo(() => {
		if (!pendingReaction && !stableReactions.length) return undefined;
		const entries = new Map(stableReactions);
		if (pendingReaction) entries.set(pendingReaction.key, pendingReaction);
		for (const [key, reaction] of entries) {
			if (removedReactions.has(reaction.id)) entries.delete(key);
		}
		return {
			entries,
			remove(id: string) {
				const next = new Set(removedReactions).add(id);
				setRemovedReactions(next);
				try {
					localStorage.setItem(removedReactionKey, JSON.stringify([...next]));
				} catch {
					setBotActionError("chat.draft.saveFailed");
				}
			},
		};
	}, [pendingReaction, stableReactions, removedReactions, removedReactionKey]);
	useEffect(() => { if (!sendBlockedReason) setBotActionError((error) => error === "remote.notConnected" ? undefined : error); }, [sendBlockedReason]);
	const translateBotError = useChatDraftTranslation();
	const v1BotEra = Boolean(useContext(BotEraLook));
	const botActionsEnabled = Boolean(bot && !v1BotEra && onSend && excerptsEnabled && draftPersistenceAvailable &&
		!hideComposer && !composerDisabled && !newWorkDisabled && !queueEdit && !chatLogin.locked && (!sendHeldReason || hostAway));
	const replying = (sourceEchos ?? []).some((echo) => echo.delivery !== "failed" && !sourceSnapshot.items.some((item) => echoMatchesItem(echo, item, backgroundWakeQueuedTurnIds)));
	const offer = useStableValue(useMemo(
		() => (quietWork && !v1BotEra && onSend ? offeredReplies(sourceSnapshot, wakeTurnIds ?? daemonTurnIds(sourceSnapshot)) : undefined),
		[onSend, quietWork, sourceSnapshot, v1BotEra, wakeTurnIds],
	));
	const offerShown = offer && !hideComposer && !pendingUserInput && !replying && !pendingReaction && pendingSteerEchoes.length === 0 &&
		!(repliedTo?.turnId === offer.turnId && repliedTo.sent) ? offer : undefined;
	const offerDisabled = repliedTo?.turnId === offer?.turnId || Boolean(composerDisabled || newWorkDisabled || chatLogin.locked || sendHeldReason);
	// Every try of a pick goes under its own id, which the host takes once: a refusal says nothing of an earlier try.
	const quickReplySends = useRef<{ messageId: string; ids: Map<number, string>; pending: boolean }>(undefined);
	const pickQuickReply = useStableCallback(async (index: number) => {
		const reply = offerShown?.replies[index];
		if (!offerShown || !reply || offerDisabled || quickReplySends.current?.pending) return;
		const { messageId } = offerShown;
		const sends = quickReplySends.current?.messageId === messageId ? quickReplySends.current : { messageId, ids: new Map<number, string>(), pending: false };
		const id = sends.ids.get(index) ?? crypto.randomUUID();
		sends.ids.set(index, id);
		sends.pending = true;
		quickReplySends.current = sends;
		setBotActionError(undefined);
		try {
			await sendWithRoute(undefined, reply.text, undefined, id, undefined, undefined, undefined, undefined, undefined, undefined, true);
		} catch {
			setBotActionError(t("chat.login.sendFailed"));
		} finally {
			sends.pending = false;
		}
	});
	const quickReplies = useMemo(
		() => (offerShown ? { messageId: offerShown.messageId, replies: offerShown.replies, disabled: offerDisabled, onPick: pickQuickReply } : undefined),
		[offerDisabled, offerShown, pickQuickReply],
	);
	const actOnBotMessage = useStableCallback(async ({ message, text, start }: BotMessageTarget, emoji?: string) => {
		if (!botActionsEnabled || !onSend || message.streaming || !text.trim()) return;
		const source = snapshot.items.find(item => item.id === message.id);
		if (!source || source.revision !== message.revision || drawnText(withWholeText(source, snapshot.items)) !== drawnText(message)) return;
		setBotActionError(undefined);
		const excerpt: ChatDraftExcerptReference = {
			id: (emoji ? REACTION_PREFIX : REPLY_PREFIX + message.role + ":") + crypto.randomUUID(),
			order: Date.now(),
			conversationId: snapshot.conversationId,
			messageId: message.id,
			revision: message.revision,
			role: message.role,
			text,
			snapshot: {
				version: 1,
				referenceFormat: "numbered-v1",
				captureMode: "exact",
				rawText: text,
				sourceTurnId: message.turnId,
				...(start >= 0 ? { sourceRange: { start, end: start + text.length, offsetUnit: "utf-16" } } : {}),
			},
		};
		const composer = readChatSessionDraft(draftScope).composer;
		const excerpts = emoji ? [excerpt] : [
			...(composer.excerpts ?? []).filter(ref => !ref.id.startsWith(REPLY_PREFIX) || ref.comment),
			excerpt,
		];
		const sizeError = excerptSizeError(excerpts);
		if (sizeError) return setBotActionError(sizeError);
		if (emoji) {
			if (sendBlockedReason) return setBotActionError("remote.notConnected");
			const key = reactionKey(message.id, message.revision, start);
			if (pendingReaction || message.role !== "assistant" || visibleReactions?.entries.get(key)?.emoji === emoji) return;
			setPendingReaction({ key, emoji, id: excerpt.id });
			try {
				await onSend(emoji, undefined, crypto.randomUUID(), excerpts);
			} catch {
				setBotActionError(t("chat.login.sendFailed"));
			} finally {
				setPendingReaction(undefined);
			}
			return;
		}
		if (getChatComposerMutation(draftScope).pending || composer.delivery) {
			return setBotActionError("chat.draft.excerptPendingDelivery");
		}
		const result = writeChatExcerptReferences(draftScope, excerpts);
		if (!result.ok) return setBotActionError("chat.draft.excerptSaveFailed");
		composerFocusRef.current?.focus();
	});

	// Where a message's links, files and images open in this session, for the conversation and for the queue dock's rows.
	const inSessionContext = (children: ReactNode) => (
		<ChatLinkProvider
			sessionId={snapshot.sessionId}
			onLinkOpen={onLinkOpen}
			onFileOpen={onOpenFile}
			onFileOpenDefault={onOpenFileDefault}
			onSessionLinkOpen={onSessionLinkOpen}
			onPullRequestOpen={onPullRequestOpen}
			remoteHost={Boolean(activeRemoteHostId)}
			hostLocalLinks={hostLocalLinks}
			sessionLinkHostId={activeRemoteHostId}
			sessionLinkSourceKind={sessionLinkSourceKind ?? (session?.cloud ? "cloud" : undefined)}
			markdownFileSource={markdownFileSource}
			workspacePaths={filePaths}
			filePathsCaseInsensitive={filePathsCaseInsensitive}
		>
			<ChatImageSourceProvider sessionId={assetSessionId ?? snapshot.sessionId} assetBaseUrl={assetBaseUrl} remoteHost={Boolean(activeRemoteHostId)} hostId={activeRemoteHostId} artifacts={session?.artifactFiles} artifactsLoaded={Boolean(session)} cloud={session?.cloud}>
			<ChatHostId.Provider value={activeRemoteHostId}>
			<ChatTokenSkills.Provider value={skills ?? NO_SKILLS}>
			<ChatReviewerProvider onOpenReviewer={openReviewerTab}>
				{children}
			</ChatReviewerProvider>
			</ChatTokenSkills.Provider>
			</ChatHostId.Provider>
			</ChatImageSourceProvider>
		</ChatLinkProvider>
	);

	return (
 <BotReactions.Provider value={visibleReactions}>
 <JoinedReactions.Provider value={stableJoinedReactions}>
 <BotMessageAction.Provider value={botActionsEnabled ? actOnBotMessage : undefined}>
 <FileAnnotationContext.Provider value={fileAnnotationContext}>
		<section
			ref={surfaceRef}
			data-chat-find-scope=""
			onKeyDown={handleChatKeyDown}
			onClick={handleChatSurfaceClick}
			aria-label="Chat"
			className="cursor-chat-surface flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden [font-size:var(--chat-font-size)]"
			data-session-mode={snapshot.mode}
			data-session-role={sessionRole}
			style={
				{
					"--chat-font-size": `${CHAT_FONT_SIZE_DEFAULT}px`,
				} as CSSProperties
			}
		>
			{!conversationEmpty && !hideHeader && primarySessionSurface ? <h1 className="sr-only">{sessionRole === "orchestrator" ? t("shell.orchestrator") : (sessionTitle || session?.title || snapshot.title || snapshot.sessionId)}</h1> : null}
			{hideHeader ? null : <ChatHeader
				snapshot={snapshot}
				sessionTitle={sessionTitle}
				sessionRole={sessionRole}
				onOpenReviewerTerminal={onOpenReviewerTerminal}
				onOpenReviewerChat={onOpenReviewerChat}
				reviewerActive={reviewerActive}
				onSelectChat={onSelectChat}
				shellActiveHandleId={shellActive ? shellTarget?.handleId : undefined}
				onSelectShellTerminal={onSelectShellTerminal}
				onCloseShellTerminal={onCloseShellTerminal}
				onRenameShellTerminal={onRenameShellTerminal}
				onTabsKeyDown={handleChatTabsKeyDown}
				headerActions={
					<>
						<VersionSwitchChip
							staleBinary={resumeHidden ? undefined : session?.staleBinary}
							hostId={activeRemoteHostId}
							harness={snapshot.harness}
							// Only a resume starts a stopped agent, on the new release.
							agentStopped={controllerStopped}
							onResume={newWorkDisabled ? undefined : onResumeAgent}
							resuming={resumingAgent}
						/>
						{connectorsMenu?.(fullscreenSurface)}
						{headerActions}
					</>
				}
				session={session}
				onSessionRenamed={onSessionRenamed}
				sessionTabAction={sessionTabAction}
				tabStripAction={tabStripAction}
				workspaceTabActions={workspaceTabActions}
				workspaceActiveTabKey={workspaceActiveTabKey}
				orderedAuxiliaryTabs={orderedAuxiliaryTabs}
				onReorderAuxiliaryTabs={reorderAuxiliaryTabs}
				inline={isFullscreen || inlineHeader}
				fullscreen={isFullscreen}
			/>}
			<div className="relative flex min-h-0 flex-1 flex-col">
				{reviewerTarget && session ? (
					<div
						aria-label="Reviewer terminal"
						className="relative min-h-0 flex-1"
						data-testid="chat-reviewer-panel"
						role="tabpanel"
					>
						<div className="h-full min-h-0" data-testid="chat-reviewer-terminal">
							{activeRemoteHostId && !assetBaseUrl ? <OfflineRemoteTerminal /> : <TerminalPane
								key={activeRemoteHostId ? `${activeRemoteHostId}:${assetBaseUrl}` : undefined}
								createMux={activeRemoteHostId ? remoteCreateMux : undefined}
								daemonReady={activeRemoteHostId ? Boolean(assetBaseUrl) : Boolean(daemonReady)}
								fontSize={terminalFontSize}
								isFullscreen={isFullscreen}
								onChangeFontSize={updateTerminalFontSize}
								onToggleFullscreen={toggleFullscreen}
								session={session}
								terminalTarget={reviewerTarget}
								theme={theme ?? "dark"}
							/>}
						</div>
					</div>
				) : null}
				{shellTarget && session ? (
					<div
						aria-label="Shell terminal"
						className="relative min-h-0 flex-1"
						data-testid="chat-shell-panel"
						role="tabpanel"
					>
						<div className="h-full min-h-0" data-testid="chat-shell-terminal">
							{activeRemoteHostId && !assetBaseUrl ? <OfflineRemoteTerminal /> : <TerminalPane
								key={activeRemoteHostId ? `${activeRemoteHostId}:${assetBaseUrl}` : undefined}
								createMux={activeRemoteHostId ? remoteCreateMux : undefined}
								daemonReady={activeRemoteHostId ? Boolean(assetBaseUrl) : Boolean(daemonReady)}
								fontSize={terminalFontSize}
								focusRequested
								isFullscreen={isFullscreen}
								onChangeFontSize={updateTerminalFontSize}
								onToggleFullscreen={toggleFullscreen}
								session={session}
								terminalTarget={shellTarget}
								theme={theme ?? "dark"}
							/>}
						</div>
					</div>
				) : null}
				{/* The conversation, and beside it the pane a shared Cloud chat opens an aside in. */}
				<div className="flex min-h-0 min-w-0 flex-1" data-chat-conversation-row="" hidden={reviewerActive || shellActive}>
				<div
					aria-hidden={reviewerActive || shellActive}
					aria-label="Chat conversation"
					className="flex min-h-0 min-w-0 flex-1 flex-col"
					data-testid="chat-conversation-panel"
					hidden={reviewerActive || shellActive}
					inert={
						reviewerActive || shellActive || agentInputDisabled || (controllerTransitioning && !accountMoveQueues)
							? true
							: undefined
					}
					role="tabpanel"
				>
				<HoldWhileHidden hidden={reviewerActive || shellActive}>
					{/* The band on the chat box already offers the login; the banner would say it twice. */}
					{snapshot.account && !chatLogin.band ? (
						<ReauthBanner key={`${snapshot.sessionId}:${snapshot.conversationId}`} account={snapshot.account} harness={snapshot.harness} sessionId={snapshot.sessionId}
							hostId={activeRemoteHostId} cloud={Boolean(session?.cloud)} onLogIn={chatLogin.logIn} />
					) : null}
					{!draftPersistenceAvailable ? (
						<div role="status" className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-4 py-2 text-xs text-muted-foreground">
							<TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-warning" />
							{t("chat.draft.storageUnavailable")}
						</div>
					) : null}
					{/* An archived chat reads as an ordinary one: sending to it restores it, and the
					    composer, not a banner, says so until the agent is back. */}
					{/* The controller's own state hangs on the chat box (see composerTrayBand). */}
					{(savedCopy || hostAway) && activeRemoteHostId ? <HostAwayBanner hostId={activeRemoteHostId} /> : null}
					{session && (terminated || sessionAgentExited(session)) ? <MoveStateProbe session={session} onChange={setMoveState} actions={moveActions} /> : null}
					{snapshot.threadState ? <ThreadStateBanner threadState={snapshot.threadState} /> : null}
					<div
						className={cn("flex min-h-0 flex-1 flex-col", conversationEmpty && "justify-center", conversationEmpty && centerInWindow && "pb-inspector-tabs", (arrivingWithHistory || openedDocked) && !hasVisibleItems && "justify-end")}
						data-composer-placement={conversationEmpty ? "center" : "dock"}
					>
						<ComposerChipSourcesContext.Provider value={chipSources}>
						<QueuedRelaySurround.Provider value={inSessionContext}>
						{inSessionContext(<>
								{conversationEmpty ? <ForkTextCopyNotice /> : null}
								<QueuedPromptActions.Provider value={queuedPromptActions}>
								<BotQuestion.Provider value={botQuestion}>
								<QuickReplies.Provider value={quickReplies}>
								<QueuedAnswers.Provider value={queuedAnswers}>
								<ChatProject.Provider value={session?.workspaceId}>
								<OpeningBriefTitle.Provider value={briefTitle}>
								<Timeline
									shownAt={panelShownAt}
									timelineStart={timelineStart}
									timelineStartWithOlder={timelineStartWithOlder}
									timelineEnd={timelineEnd}
									newChatOffer={offersInNewChat ? newChatOffer : undefined}
							onAddToSideChat={onAddToSideChat}
									subagentPanel={subagentPanel}
									checkingSideChatAvailability={checkingSideChatAvailability}
									findRequest={findRequest}
									onFindRequestHandled={onFindRequestHandled}
									workerUpdates={sessionRole === "orchestrator"}
									hideWakeTurns={quietWork}
									queuedInline={queuedInline}
									dockedTurnIds={dockedTurnIds}
									queuedWaits={waitsInChat}
									editingQueuedTurnId={hiddenQueuedTurnId}
									wakeTurnIds={wakeTurnIds}
									annotationNavigationRef={annotationNavigationRef}
									composerReserveRef={composerReserveRef}
									key={draftScopeKey}
									snapshot={timelineSnapshot}
									controllerStopped={controllerStopped}
									assetBaseUrl={assetBaseUrl}
									remoteHost={Boolean(activeRemoteHostId)}
									findUnavailable={Boolean(session?.cloud)}
									loginLines={chatLogin.lines}
									retryableTurns={retryableTurns}
									draftScope={draftScope}
									draftPersistenceAvailable={draftPersistenceAvailable}
									hasOlder={hasOlder}
									loadingOlder={loadingOlder}
									onLoadOlder={onLoadOlder}
									focusMessage={focusMessage}
									onFocusMessageDone={onFocusMessageDone}
									historyPending={historyPending}
									// A bot's chat offers no Add comment on selected text.
									excerptsEnabled={excerptsEnabled && !bubbleChat}
									canAskAgent={canAskAgent}
									onDecide={onDecide}
									busy={busy}
									onRollback={rollbackTarget}
									onOpenFiles={onOpenFiles}
									onOpenFile={onOpenFile}
									onOpenArtifact={onOpenArtifact}
									retryControl={retryControl}
									composerRecoveryTurnId={retryControl ? limitedTurn?.id : undefined}
									onEditHumanMessage={draftPersistenceAvailable ? editHumanMessage : undefined}
									editPending={editMessagePending}
									editBusy={Boolean(durableTurn)}
									editError={editMessageError}
									onActivateBranch={onActivateBranch}
									activateBranchPending={activateBranchPending}
									activateBranchDisabled={activateBranchDisabled}
									activateBranchTarget={activateBranchTarget}
									activateBranchError={activateBranchError}
									newWorkDisabled={newWorkDisabled}
									rollbackDisabled={Boolean(durableTurn || rollbackPending || newWorkDisabled)}
									localEchos={localEchos}
									composerSends={composerSends}
									sentMessageIds={sentMessageIds}
									startup={
										sessionRole === "orchestrator" || !startup
											? undefined
											: {
												...startup,
												onOpenProjectSettings: session?.workspaceId
													? () => useUiStore.getState().openProjectSettings(session.workspaceId, activeRemoteHostId ? { hostId: activeRemoteHostId } : undefined)
													: undefined,
											}
									}
									openingStartedAt={openingStartedAt}
									// A boat or Freestyle Chat session started from this device: the row under its
									// brief says the session is still starting until its worker connects.
									openingStartupLabel={cloudStarting && openingStartedAt ? t("chat.startup.startingSession") : undefined}
									// A Cloud turn no agent has taken yet: the session is starting until its
									// worker connects, then setting up the project (checkout, Setup, the
									// agent's start) until the agent opens the turn.
									pendingTurnLabel={session?.cloud ? t(session.runtimeConnected ? "chat.startup.settingUpProject" : "chat.startup.startingSession") : undefined}
									arriving={arrivingInChat}
								/>
								</OpeningBriefTitle.Provider>
								</ChatProject.Provider>
								</QueuedAnswers.Provider>
								</QuickReplies.Provider>
								</BotQuestion.Provider>
								</QueuedPromptActions.Provider>
						</>)}

						{/* An empty chat centers the composer on its own; the heading and sample
						    prompts stand in a stack above it. The top padding is that stack's
						    room, measured with the prompts shown so it holds while they come and
						    go, and so the composer sits where the centered group used to put it. */}
						<div
							hidden={hideComposer}
							className="cursor-chat-composer-dock shrink-0 px-4 pb-3"
							style={conversationEmpty ? { paddingTop: "max(6.5rem, var(--welcome-room, 0px))" } : undefined}
						>
							<div
								data-empty={conversationEmpty || undefined}
								data-chat-column="composer"
								className={cn("mx-auto flex w-full max-w-3xl flex-col gap-2 data-[empty]:max-w-2xl", commentColumn && [COMMENT_COLUMN_CLASS, COMMENT_EMPTY_COLUMN_CLASS])}
							>
								{botActionError ? <p role="alert" className="text-xs text-destructive">{botActionError === "remote.notConnected" ? t(botActionError) : translateBotError(botActionError)}</p> : null}
								{discarded > 0 ? <RolledBackNotice count={discarded} /> : null}
								<div
									ref={composerBoxRef}
									className="relative z-10"
									data-composer-tray={conversationEmpty && composerTray ? "" : undefined}
									data-chat-composer-box=""
								>
									{conversationEmpty ? (
										<WelcomeStack
											heading={emptyChatHeading}
											lead={welcomeLead}
											showPrompts={welcomePrompts}
											pageHeading={!hideHeader && primarySessionSurface}
											// While an orchestrator starts the prompts stay put, disabled, so they don't
											// pop in at the handoff. Other fenced chats keep them hidden.
											promptsOpen={composerEmpty && (!newWorkDisabled || pendingInPlaceStart || orchestratorStarting)}
											kind={welcomeKind}
											unavailable={newWorkDisabled || pendingInPlaceStart}
											onPick={(text) => { if (!newWorkDisabled && !pendingInPlaceStart) composerFocusRef.current?.setDraft(text); }}
										/>
									) : null}
									{connectorDock}
									{goalDock}
									{importBlock && session ? (
										<ImportedAgentBlocked agent={session.provider} block={importBlock} />
									) : session?.mode === "tui" && session.needsResume ? (
										<>
											{/* No chat box to hang it on: the band stands on its own. */}
											{standaloneBand}
											<p className="py-3 text-sm text-muted-foreground" role="status">{t("sessionImport.terminalArchive")}</p>
										</>
									) : <ChatComposer
										notice={composerNotice}
										trayBand={composerTrayBand}
										contextChip={composerContextChip}
										contextSendable={sendableNotes}
										unsentContextLabel={notesHere ? unsentContextLabel : undefined}
										onUnsentChange={onUnsentChange}
										onSelectAnnotation={navigateToAnnotation}
										focusRef={composerFocusRef}
										key={`${draftScopeKey}:${draftPersistenceAvailable ? "saved" : "memory"}:${queueEdit ? `${queueEdit.turnId}:${queueEdit.ownerId ?? queueEdit.expectedRevision ?? "legacy"}` : "composer"}`}
										limitedNotice={limitedNotice}
										queuedDock={composerQueuedDock}
										onFloatingStackResize={followComposerReserve}
										approval={composerApproval}
										elicitation={composerElicitation}
										requestAnnouncement={requestAnnouncement}
										requestAnnouncementId={(stablePendingApproval ?? stablePendingUserInput)?.id}
										onSend={handleComposerSend}
										freshSessionEnabled={freshSessionEnabled}
										mentions={composerMentions}
										references={composerReferences}
										sessionMentions={sessionMentions}
										bots={composerBots}
						fileReferencesEnabled={fileReferencesEnabled && Boolean(snapshot.supportsFileReferences)}
						fileReferenceDelivery={fileReferenceDelivery}
						messageByteLimit={messageByteLimit}
										sentMessages={sentMessages}
										sentMessagesScope={`${snapshot.conversationId}:${snapshot.activeBranchId ?? ""}`}
										draftSeed={composerDraftSeed}
										promptSuggestion={!queueEdit && !composerApproval && !composerElicitation && !turn &&
											!busy && !sendPending && !steerPending && !agentInputDisabled && !newWorkDisabled &&
											!controllerTransitioning && !loadingQuietly && !agentResuming &&
											!workspaceActiveTabKey && !reviewerActive && !shellActive && snapshot.controller.state === "ready"
											? promptSuggestion : undefined}
										editingQueuedTurnId={queueEdit?.turnId}
										queuedEditRecovery={Boolean(queueEdit?.clientMessageId)}
										savingQueuedEditPending={Boolean(
											queueEdit?.turnId &&
												editQueuedTurnPendingTurnId === queueEdit.turnId,
										)}
										onCancelQueuedEdit={cancelQueuedEdit}
										onQueuedDraftChange={queueEdit ? changeQueuedDraft : undefined}
										onDraftEmptyChange={setComposerEmpty}
										onDraftInput={onComposerInput}
										onDraftPaste={onComposerPaste}
										onDraftCleared={onComposerCleared}
										reader={composerReader?.(focusComposer)}
										queuedDraftScope={queueEdit ? draftScope : undefined}
										onQueuedAttachmentsChange={changeQueuedStagedAttachments}
										onQueuedRetainedAttachmentsChange={changeQueuedRetainedAttachments}
										// A bot's chat has no Stop: a message sent while it works steers it instead.
										// One that works out of sight keeps it, as the only way to stop that work.
										onInterrupt={turn && canInterrupt && (!bubbleChat || quietWork) && !queueWaiting && !newWorkDisabled && !openingStarting && !accountMoveQueues ? stableInterrupt : undefined}
										stopping={stoppingTurn}
										quietWork={quietWork}
										onContinue={canContinue && !queueEdit && !openingStarting ? stableContinueTurn : undefined}
										commandError={queueDraftError ?? (queueEdit && !queueEdit.clientMessageId && !queuedMessages.some((entry) => entry.turnId === queueEdit.turnId) ? "chat.draft.queueMissing" : commandError)}
										commandErrorDetail={queueDraftError != null || (queueEdit && !queueEdit.clientMessageId && !queuedMessages.some((entry) => entry.turnId === queueEdit.turnId)) ? undefined : commandErrorDetail}
										settings={composerSettingsSlot}
										addMenuItems={composerAddMenuItems}
										artifactPicker
										artifactProjectId={session?.workspaceId && session.workspaceId !== STANDALONE_WORKSPACE_ID ? session.workspaceId : undefined}
										busy={busy}
										willQueue={(Boolean(turn) && !sendResumesQueue) || sentTurnPending || startupQueues || accountMoveQueues}
										queuePlaceholder={
											session?.provisionState === "provisioning" || cloudStarting || accountMoveQueues
												? t("chat.startup.queuePlaceholder", { agent: agentLabel(snapshot.harness) })
												: undefined
										}
										starting={(quietWork ? startupState === "provisioning" : orchestratorStarting) || arrivingInChat || cloudStarting || composerStarting || restoring}
										restoring={restoring}
										disabled={composerDisabled}
										sendBlockedReason={sendHeldReason}
										// Signed out: nothing typed could be sent until the login takes. The box
										// keeps its look; the agent and model can still be changed.
										typingLocked={chatLogin.locked}
										disabledPlaceholder={
											composerLockedPlaceholder !== undefined
												? composerLockedPlaceholder
												: sendBlockedReason !== undefined
												? sendBlockedReason
												: arrivingInChat
												? arrivingPlaceholder
												: (openingStarting && !session) || pendingInPlaceStart
												// Same words the session shows once it can queue, so nothing changes on handoff.
												? t("chat.startup.queuePlaceholder", { agent: agentLabel(snapshot.harness) })
												: orchestratorBlocksComposer
												? setupPlaceholder
												: accountMoving || accountSwitching
												? t("chat.accountSwitching")
												: controllerTransitioning || newWorkDisabled
												? ""
												: moving?.phase === "moving"
												? t("moveSession.moving", { host: moving.targetLabel })
												: movedToLabel
												? t("moveSession.movedHeading", { host: movedToLabel })
												: restoring
												? t("shell.restoringSession")
												: terminated
												? t("chat.archived.placeholder")
												: agentResuming
													? resumingLabel
													: signInRequired && snapshot.controller.state === "stopped"
														? t("chat.reauth.composerPlaceholder")
														: undefined
										}
										// Artifact and orchestrator welcomes use role-specific prompts until the
										// conversation starts; every other idle chat keeps the default shortcut hint.
										emptyPlaceholder={sendResumesQueue ? t("chat.queue.resumePlaceholder") : conversationEmpty ? (artifactSession ? t("chat.welcome.artifactPlaceholder") : sessionRole === "orchestrator" ? t("chat.welcome.orchestratorPlaceholder") : emptyComposerPlaceholder) : undefined}
										skills={skills}
										skillsLoading={skillsLoading}
										skillsFailed={skillsFailed}
										skillsError={skillsError}
										onRetrySkills={onRetrySkills}
										filePaths={filePaths}
										filePathsTruncated={filePathsTruncated}
										filePathsLoading={filePathsLoading}
										onFileQuery={onFileQuery}
										onStageAttachments={newWorkDisabled && sendBlockedReason === undefined ? undefined : onStageAttachments}
										onUpdateAttachmentLeases={onUpdateAttachmentLeases}
										cloudAttachments={cloudAttachments}
										holdAttachments={newWorkDisabled ? undefined : holdAttachments}
										onHeldAttachmentsChange={onHeldAttachmentsChange}
										attachmentsRefusal={attachmentsRefusal}
										nativeImages={queueEdit?.clientMessageId ? queueEdit.nativeImages ?? nativeImages : nativeImages}
										autoFocus={!reviewerActive}
										autoFocusKey={draftScope.sessionId}
										// Steering is only meaningful into a turn that is running. A queued turn
										// has not reached the provider, so there is nothing to steer.
										onSteer={newWorkDisabled ? undefined : steer}
										steerTakesExcerpts={Boolean(snapshot.supportsSteerExcerpts)}
										canSteer={Boolean(onSteer) && !(quietWork && !session?.cloud) && turn?.state === "running" && !stoppingTurn}
										sendPending={sendPending || agentResuming}
										steerPending={steerPending}
										steerRefusal={steerRefusalSent ? undefined : steerRefusal}
										onCompact={newWorkDisabled || snapshot.controller.state === "hibernated" ? undefined : onCompact}
										compacting={compacting}
										compactUnavailable={compactRefusal}
										compactDescription={compactNote}
										compactBlocked={Boolean(durableTurn)}
										draftSessionId={draftPersistenceAvailable && !queueEdit ? draftScope.sessionId : undefined}
										draftSessionIncarnation={draftPersistenceAvailable ? draftScope.incarnation : undefined}
										// Kept when drafts cannot be saved, so a follow-up from the new chat page still arrives.
										handoffSessionId={queueEdit ? undefined : draftScope.sessionId}
										assetBaseUrl={assetBaseUrl}
										assetSessionId={assetSessionId ?? snapshot.sessionId}
										remoteHost={Boolean(activeRemoteHostId)}
										remoteHostId={activeRemoteHostId}
										cloud={Boolean(session?.cloud)}
										acceptedClientMessageIds={acceptedClientMessageIds}
										parkUnsentSends={parkUnsentSends}
										steerOutcomes={steerOutcomes}
										steerHistoryRead={steerHistoryRead}
										onPrepareSend={newWorkDisabled || !onPrepareSend ? undefined : stablePrepareSend}
									/>}
								</div>
								{conversationEmpty && composerTray ? <div className="chat-composer-tray flex items-center">{composerTray}</div> : null}
								{compactStartup ? (
									<OrchestratorStartupStatus
										{...compactStartup}
										onOpenProjectSettings={
											session?.workspaceId
												? () => useUiStore.getState().openProjectSettings(session.workspaceId, activeRemoteHostId ? { hostId: activeRemoteHostId } : undefined)
												: undefined
										}
									/>
								) : null}
								{draftNotice}
							</div>
						</div>
						</QueuedRelaySurround.Provider>
						</ComposerChipSourcesContext.Provider>
					</div>
				</HoldWhileHidden>
				</div>
				{reviewerActive || shellActive ? null : sidePane}
				</div>
			</div>

			<RollbackConfirmation
				open={Boolean(confirming) && canRollback && !reviewerActive && !shellActive}
				turnId={confirming}
				busy={rollbackPending}
				error={rollbackError}
				onPreview={onPreviewRollback ? previewRollback : undefined}
				onConfirm={(turnId, filePlanId) => {
					setConfirming(undefined);
					const attempt = ++rollbackAttemptRef.current;
					void Promise.resolve(onRollback?.(turnId, filePlanId)).catch(() => {
						// Open it again so the error shows; this also reads the file list fresh.
						if (rollbackAttemptRef.current === attempt) setConfirming(turnId);
					});
				}}
				onClose={() => setConfirming(undefined)}
			/>
		</section>
 </FileAnnotationContext.Provider>
 </BotMessageAction.Provider>
 </JoinedReactions.Provider>
 </BotReactions.Provider>
	);
}

type RollbackPreview = components["schemas"]["RollbackPreviewResponse"];

const rollbackChangeLabels: Record<RollbackPreview["files"][number]["change"], string> = {
	restored: "Restored",
	reverted: "Reverted",
	removed: "Deleted",
};

/**
 * The confirmation for "Roll back to here". The copy has to be honest about the
 * cost: this is not "hide these messages", it is "the agent forgets them". When
 * the daemon can put the worktree back too, the files that will change are
 * listed before the button is offered; when it cannot, the dialog says the files
 * stay as they are, because a user who assumed otherwise would be badly surprised.
 */
function RollbackConfirmation({
	open,
	turnId,
	busy,
	error,
	onPreview,
	onConfirm,
	onClose,
}: {
	open: boolean;
	turnId?: string;
	busy?: boolean;
	error?: string;
	onPreview?: (turnId: string) => Promise<RollbackPreview> | undefined;
	onConfirm: (turnId: string, filePlanId?: string) => void;
	onClose: () => void;
}) {
	const [preview, setPreview] = useState<{ turnId: string; result?: RollbackPreview; error?: string }>();
	useEffect(() => {
		const request = turnId ? onPreview?.(turnId) : undefined;
		if (!turnId || !request) return;
		let current = true;
		setPreview({ turnId });
		request.then(
			(result) => {
				if (current) setPreview({ turnId, result });
			},
			(cause: unknown) => {
				if (current) setPreview({ turnId, error: apiErrorMessage(cause) });
			},
		);
		return () => {
			current = false;
		};
	}, [turnId, onPreview]);

	const loaded = preview?.turnId === turnId ? preview : undefined;
	const checking = Boolean(onPreview) && !loaded?.result && !loaded?.error;
	const restore = loaded?.result?.filesRestorable ? loaded.result : undefined;
	const unavailable = loaded?.result?.reason ?? loaded?.error;

	let detail: string;
	if (checking) {
		detail = "Checking which files this would restore…";
	} else if (restore) {
		const files = restore.totalFiles === 0
			? "No files have changed since then."
			: `${restore.totalFiles} ${restore.totalFiles === 1 ? "file" : "files"} will change.`;
		const commits = restore.commitsSince === 1
			? " 1 commit made since then stays on the branch, and restoring the files can leave uncommitted changes that undo it."
			: restore.commitsSince > 1
				? ` ${restore.commitsSince} commits made since then stay on the branch, and restoring the files can leave uncommitted changes that undo them.`
				: "";
		detail = `${files}${commits} Ignored files this rollback does not change are left alone. This cannot be undone.`;
	} else {
		detail = `${unavailable ? `Files can't be restored: ${unavailable}. ` : ""}Its memory of the conversation is discarded up to this point, so it will not know about anything you or it said later. Files it already changed in the worktree are left exactly as they are; only the conversation is rolled back. This cannot be undone.`;
	}

	return (
		<ConfirmDialog
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
			title="Roll back to this point?"
			description={
				<>
					<p className="text-xs font-medium text-foreground">
						{restore
							? "The agent will forget this exchange and everything after it, and the worktree goes back to how it was before it."
							: "The agent will forget this exchange and everything after it."}
					</p>
					<p className="mt-1 text-xs text-muted-foreground">{detail}</p>
				</>
			}
			confirmLabel="Roll back"
			destructive
			busy={busy}
			confirmDisabled={checking}
			error={error ?? null}
			onConfirm={() => {
				if (turnId) onConfirm(turnId, restore?.planId);
			}}
		>
			{restore && restore.files.length > 0 ? (
				<ul aria-label="Files that will change" className="max-h-40 overflow-y-auto rounded-md bg-surface py-1">
					{restore.files.map((file) => (
						<li key={file.path} className="flex items-center gap-2 px-2.5 py-1 text-xs">
							<span className="min-w-0 flex-1 truncate font-mono text-foreground" title={file.path}>
								{file.path}
							</span>
							<span className="shrink-0 text-muted-foreground">{rollbackChangeLabels[file.change]}</span>
						</li>
					))}
				</ul>
			) : null}
		</ConfirmDialog>
	);
}

function OrchestratorStartupStatus({ error, errorDetail, onRetry, onOpenProjectSettings, retrying, retryError }: ComponentProps<typeof SessionStartup>) {
	const { t } = useTranslation();
	const defaultBranchUnresolved = isDefaultBranchUnresolvedError(error);
	return (
		<div data-testid="orchestrator-startup-status" className="px-2 text-xs text-muted-foreground">
			<div role="alert" className="flex items-center gap-2">
				<TriangleAlert aria-hidden="true" className="size-icon-sm text-destructive" />
				<span>{t("chat.startup.failed")}</span>
				<div className="ml-auto flex items-center gap-2">
					{defaultBranchUnresolved && onOpenProjectSettings ? (
						<Button type="button" variant="link" className="text-xs text-foreground" onClick={onOpenProjectSettings}>
							{t("shell.projectSettings")}
						</Button>
					) : null}
					{onRetry ? <Button type="button" variant="link" className="text-xs text-foreground" onClick={onRetry} disabled={retrying}>{retrying ? t("chat.startup.retrying") : t("chat.startup.retry")}</Button> : null}
				</div>
			</div>
			{defaultBranchUnresolved ? (
				<p className="mt-1.5 text-xs leading-snug text-foreground">
					{t("newTask.branchUnresolved", {
						defaultValue: "Choose a base branch in project settings, then start again.",
					})}
				</p>
			) : null}
			{error ? (
				<details className="mt-2">
					<summary>Error details</summary>
					<p className="mt-1 break-words">{error}</p>
					{errorDetail ? <StartupErrorDetail detail={errorDetail} className="mt-1" /> : null}
				</details>
			) : null}
			{retryError ? <p role="alert" className="mt-1 text-destructive">{retryError}</p> : null}
		</div>
	);
}

/**
 * What an undo took away.
 *
 * Stated above the composer rather than as a timeline entry, because the discarded
 * turns keep their original sequence positions and this notice has none of its own —
 * placing it in the timeline would be claiming an order it cannot know. It sits where
 * the user is looking after an undo, and it says the part that matters: the agent
 * does not remember.
 */
function RolledBackNotice({ count }: { count: number }) {
	return (
		<p className="flex items-center gap-1.5 text-xs text-muted-foreground">
			<Undo2 aria-hidden="true" className="size-icon-xs shrink-0" />
			{count === 1
				? "1 turn was rolled back. The agent no longer remembers it."
				: `${count} turns were rolled back. The agent no longer remembers them.`}
		</p>
	);
}

/**
 * Batch consecutive plain activities into a run.
 *
 * A run of tool calls is one thought, not several, so it renders as one tight
 * block on a shared rail. Messages and approvals break a run because each is
 * something the reader stops on: prose to read, or a decision to make.
 */
type TimelineRun =
	| { kind: "activities"; key: string; items: ConversationItem[] }
	| { kind: "subagents"; key: string; items: ConversationActivity[] }
	| { kind: "single"; key: string; items: [ConversationItem] };

/**
 * The items a turn draws in its own flow. A subagent's steps leave it and hang
 * under their launch, so the child's commands stop reading as the parent's own,
 * and a failed turn's provider failure shows once, as its outcome.
 */
function turnFlowItems(group: TimelineGroup): ConversationItem[] {
	const hasTerminalFailure = group.outcome?.state === "failed" && Boolean(group.outcome.error);
	return group.items.filter((item) => {
		if (group.subagents?.stepIds.has(item.id)) return false;
		if (item.id === group.liveProviderFailure?.id && !group.liveRowElsewhere) return false;
		if (hasTerminalFailure && item.kind === "activity" && item.activityKind === "error" && item.summary === group.outcome?.error) return false;
		return !(
			hasTerminalFailure &&
			item.kind === "activity" &&
			item.detail?.event === "provider.failure" &&
			item.status === "failed"
		);
	});
}

/**
 * The subagent whose child took this step, with where its launch is drawn: the
 * launch's group and the team run holding it. Undefined for the parent's own steps.
 */
function owningSubagent(groups: readonly TimelineGroup[], activityId: string): { launchId: string; groupIndex: number; teamKey: string } | undefined {
	for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
		const group = groups[groupIndex]!;
		if (!group.subagents) continue;
		for (const [launchId, steps] of group.subagents.steps) {
			if (!steps.some((step) => step.id === activityId)) continue;
			const run = runsOf(turnFlowItems(group)).find((each) => each.kind === "subagents" && each.items.some((item) => item.id === launchId));
			if (!run) return undefined;
			return { launchId, groupIndex, teamKey: `${group.key}:${run.key}` };
		}
	}
	return undefined;
}

/**
 * A turn that ran `ao session kill` shows the call, not also the daemon's record of the
 * kill. A steer splits a turn into several groups, so the call and the record may sit
 * in different ones: each group is checked against every visible group of its turn.
 * A claim's record may belong to no turn, so it is checked against every call the chat draws:
 * a bubbles chat draws no calls, and a subagent's calls sit in its own panel.
 */
function withoutRepeatedRecords(groups: TimelineGroup[], drawsCalls: boolean): TimelineGroup[] {
	const turns = new Map<string, ConversationItem[]>();
	for (const group of groups) {
		if (group.turnId) turns.set(group.turnId, [...(turns.get(group.turnId) ?? []), ...group.items]);
	}
	const claims = drawsCalls
		? repeatedClaims(groups.flatMap((group) => group.items), groups.flatMap((group) => group.items.filter((item) => !group.subagents?.stepIds.has(item.id))))
		: new Set<ConversationItem>();
	return groups.flatMap((group) => {
		const unkilled = dropRepeatedTerminations(group.items, group.turnId ? turns.get(group.turnId) : group.items);
		const items = claims.size > 0 && unkilled.some((item) => claims.has(item)) ? unkilled.filter((item) => !claims.has(item)) : unkilled;
		if (items === group.items) return [group];
		return items.length > 0 || group.turnId ? [{ ...group, items }] : [];
	});
}

/** A group's own compactions: a subagent child's are its steps, drawn on its subagent. */
function ownCompactions(group: TimelineGroup): ConversationActivity[] {
	return group.items.filter(
		(item): item is ConversationActivity => item.kind === "activity" && isCompaction(item) && !group.subagents?.stepIds.has(item.id),
	);
}

type TurnCompactions = {
	items: ConversationActivity[];
	/** The running compaction the turn's live row shows, in whichever group is live. */
	onLiveRow?: string;
	/** The group whose live row that is. Setup can still take it over when the row draws. */
	liveRowGroup?: string;
};

/**
 * An AO turn draws its compactions as one row. A steer splits a turn into several
 * groups, so each group of the turn is given every compaction the turn made, and
 * which one, if any, the turn's live row is showing.
 */
function withTurnCompactions(groups: TimelineGroup[]): TimelineGroup[] {
	const turns = new Map<string, TurnCompactions>();
	for (const group of groups) {
		if (!group.turnId) continue;
		const own = ownCompactions(group);
		const turn = turns.get(group.turnId) ?? { items: [] };
		turn.items.push(...own);
		// The live row shows a running compaction unless setup or a provider retry holds it.
		const running = group.live && !group.liveStartupLabel && !group.liveProviderFailure
			? own.findLast((item) => item.status === "running")
			: undefined;
		if (running) {
			turn.onLiveRow = running.id;
			turn.liveRowGroup = group.key;
		}
		turns.set(group.turnId, turn);
	}
	return groups.map((group) => {
		const turnCompactions = group.turnId ? turns.get(group.turnId) : undefined;
		return turnCompactions?.items.length ? { ...group, turnCompactions } : group;
	});
}

function runsOf(items: ConversationItem[]): TimelineRun[] {
	const runs: TimelineRun[] = [];
	for (const item of items) {
		const last = runs.at(-1);
		// Subagents launched back to back are one team: the parent fanned the work
		// out in one breath, so it reads as one block rather than one per child.
		if (isSubagentLaunch(item)) {
			if (last?.kind === "subagents") last.items.push(item);
			else runs.push({ kind: "subagents", key: `subagents-${item.sequence}`, items: [item] });
			continue;
		}
		// Approvals, user input, errors, reasoning, and stamped system events stay
		// boundaries. Confirmed AO actions have no event stamp, so they batch.
		const runnable = isOrdinaryActivity(item);
		// A claim with no turn is a run of its own, so a chat with no fold can draw it without the steps beside it.
		if (runnable && last?.kind === "activities" && !isTurnlessClaim(item) && !isTurnlessClaim(last.items[0])) {
			last.items.push(item);
			continue;
		}
		runs.push(
			runnable
				? {
						kind: "activities",
						key: `run-${item.sequence}`,
						items: [item],
					}
				: { kind: "single", key: itemKey(item), items: [item] },
		);
	}
	return runs;
}

/**
 * What belongs in a conversation, as opposed to what the provider happens to emit.
 *
 * Two kinds are dropped:
 *
 *   - usage. The daemon now projects it as current state on the snapshot rather
 *     than as a timeline entry, so this filter is a guard for conversations
 *     recorded by an older build whose usage rows are still on disk. Rendering one
 *     row per report is what buried the actual conversation; it lives in the
 *     header meter instead.
 *   - reasoning. Providers can emit one per tool call and they usually carry no
 *     readable body, so they are internal signal rather than conversation chrome.
 *     A subagent launch is the exception: ACP files Claude's `Agent` tool as
 *     reasoning, and it is the row the child's steps hang from.
 *
 *   - a plan row whose turn already carries the plan. The daemon writes both, from
 *     one event, so they cannot disagree; the turn's copy renders as a checklist at
 *     the end of the turn and a second rendering of the same plan in the middle of
 *     it would just be the same list twice.
 *   - a plan row the daemon marked superseded: an older copy of a list the agent
 *     keeps across turns, which a later run carries. A run's copy a later turn
 *     superseded stays, as that run's part of the list.
 *   - a completed html_render call. AO records the page it showed as a render row
 *     right after it, and the call's own answer is a note to the agent.
 *
 * Everything else is kept, including an activity this build does not fully
 * understand — dropping an unrecognized item would hide work the agent really did.
 */
function readableItems(snapshot: ConversationSnapshot): ConversationItem[] {
	const plannedTurns = new Set(
		snapshot.turns.filter((turn) => turn.plan?.steps.length && !turn.plan.earlier).map((turn) => turn.id),
	);
	// A run's copy of a cross-turn list that a later turn superseded is still that
	// run's work, and each turn shows its own part of the list (groupByTurn), so it
	// stays. Only a copy a later run superseded, after the last turn that carries
	// the list, is an older revision of the row that shows it.
	const spanningTurns = new Set(
		snapshot.turns.filter((turn) => turn.plan?.spansTurns && turn.plan.steps.length).map((turn) => turn.id),
	);
	let lastSpanningTurnSequence = -1;
	for (const item of snapshot.items) {
		if (item.turnId && spanningTurns.has(item.turnId)) lastSpanningTurnSequence = Math.max(lastSpanningTurnSequence, item.sequence);
	}
	// Keyed by turn, with "" for a question asked between turns: its tool call
	// carries no turn either. That question docks only while the agent's process
	// is alive, so once it is gone its tool row stays to keep the question readable.
	const live = providerLive(snapshot);
	const pendingQuestionTurns = new Set(
		snapshot.items
			.filter((item) => item.kind === "activity" && item.activityKind === "user_input" && item.status === "pending" && (item.turnId || live))
			.map((item) => item.turnId || ""),
	);
	const replaced = replacedBotNotices(snapshot.items);
	// A delivered answer reads under its question, once; one queued, failed, cancelled or edited in the queue keeps its own row.
	const questions = new Set(snapshot.items.flatMap((item) => (item.kind === "activity" && item.activityKind === "user_input" && item.requestId ? [item.requestId] : [])));
	const undelivered = new Set(snapshot.turns.filter((turn) => turn.state === "queued" || turn.state === "failed" || turn.state === "cancelled").map((turn) => turn.id));
	const edited = new Set(snapshot.items.flatMap((item) => ((item.kind === "message" ? item.revision > 0 : item.detail?.answerEdited) ? answeredQuestionRequestId(item) ?? [] : [])));
	return snapshot.items.filter((item) => {
		const answers = answeredQuestionRequestId(item);
		if (answers && questions.has(answers) && !edited.has(answers) && !(item.turnId && undelivered.has(item.turnId))) return false;
		if (item.kind !== "activity") return true;
		if (replaced.has(item.id)) return false;
		if (item.activityKind === "usage" || item.detail?.event === "steer_returned") return false;
		if (item.activityKind === "plan" && item.turnId && plannedTurns.has(item.turnId)) return false;
		if (item.activityKind === "plan" && item.detail?.superseded && !(item.detail.spansTurns && !item.turnId && item.sequence < lastSpanningTurnSequence)) return false;
		if (item.activityKind === "reasoning" && !isSubagentLaunch(item)) return false;
		// The page an html_render call shows is its own row right after it.
		if (isShownAORender(item)) return false;
		// Reading Orchestrator's own guides or `ao --help` is how the agent learns the
		// tool, not work on the user's task.
		if (isOrchestratorPlumbing(item)) return false;
		// Claude emits both a tool call and an elicitation for the same question.
		// The pending form already presents it above the composer.
		if (
			item.activityKind === "mcp_tool" &&
			item.detail?.providerToolName === "AskUserQuestion" &&
			(item.status === "pending" || item.status === "running") &&
			pendingQuestionTurns.has(item.turnId || "")
		) return false;
		return true;
	});
}

/* -------------------------------------------------------------------------- */

// The conversation panel stays mounted (display:none, inert) while a terminal
// or reviewer tab covers it. Re-rendering its timeline on every workspace
// update while nobody can see it made opening a terminal re-render the whole
// transcript. Hold it while hidden; it catches up when it is shown again.
// Components inside still re-render on their own state and subscriptions.
const HoldWhileHidden = memo(
	function HoldWhileHidden({ children }: { hidden: boolean; children: ReactNode }) {
		return <>{children}</>;
	},
	(_previous, next) => next.hidden,
);

function ChatHeader({
	snapshot,
	sessionTitle,
	sessionRole,
	onOpenReviewerTerminal,
	onOpenReviewerChat,
	reviewerActive,
	onSelectChat,
	shellActiveHandleId,
	onSelectShellTerminal,
	onCloseShellTerminal,
	onRenameShellTerminal,
	onTabsKeyDown,
	headerActions,
	sessionTabAction,
	tabStripAction,
	workspaceTabActions,
	workspaceActiveTabKey,
	orderedAuxiliaryTabs,
	onReorderAuxiliaryTabs,
	inline,
	fullscreen,
	session,
	onSessionRenamed,
}: {
	snapshot: ConversationSnapshot;
	sessionTitle?: string;
	sessionRole: SessionKind;
	onOpenReviewerTerminal?: (target: { handleId: string; harness: string }) => void;
	onOpenReviewerChat?: (target: { reviewId: string; harness: string }) => void;
	/** The reviewer tab is selected; the chat tab is the clickable alternative. */
	reviewerActive?: boolean;
	/** Return the tab strip to the chat tab. */
	onSelectChat?: () => void;
	/** The selected shell tab, if any. */
	shellActiveHandleId?: string;
	onSelectShellTerminal?: (handleId: string) => void;
	onCloseShellTerminal?: (handleId: string) => void;
	onRenameShellTerminal?: (handleId: string, title: string) => void;
	onTabsKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
	headerActions?: ReactNode;
	sessionTabAction?: ReactNode;
	tabStripAction?: ReactNode;
	workspaceTabActions?: ReactNode;
	workspaceActiveTabKey?: string;
	orderedAuxiliaryTabs: ChatAuxiliaryTab[];
	onReorderAuxiliaryTabs: (keys: string[]) => void;
	session?: WorkspaceSession;
	onSessionRenamed?: () => void | Promise<void>;
	/** Fullscreen content cannot see the normal topbar portal outside its subtree. */
	inline?: boolean;
	fullscreen?: boolean;
}) {
	const { t } = useTranslation();
	const sessionIsOrchestrator = session
		? isOrchestratorSession(session)
		: sessionRole === "orchestrator";
	const label = sessionIsOrchestrator
		? t("shell.orchestrator")
		: (sessionTitle || session?.title || snapshot.title || snapshot.sessionId);
	const tabScrollWatch = `${session?.id ?? ""}|${orderedAuxiliaryTabs.map((tab) => tab.key).join("|")}`;
	const {
		scrollRef: tabsOverflowRef,
		scrollToEnd: scrollTabsToEnd,
	} = useTabScrollEdges([tabScrollWatch], {
		// A narrower strip (the inspector opening, the window narrowing) must not
		// leave the selected tab clipped past its edge.
		onResize: () => revealSelectedTab(tabsOverflowRef.current),
	});
	const previousTabCountRef = useRef(orderedAuxiliaryTabs.length);
	useEffect(() => {
		if (orderedAuxiliaryTabs.length > previousTabCountRef.current) scrollTabsToEnd();
		previousTabCountRef.current = orderedAuxiliaryTabs.length;
	}, [orderedAuxiliaryTabs.length, scrollTabsToEnd]);
	const selectShellTerminal = useStableCallback(onSelectShellTerminal);
	const closeShellTerminal = useStableCallback(onCloseShellTerminal);
	const renameShellTerminal = useStableCallback(onRenameShellTerminal);
	const stripShells = useMemo(
		() => orderedAuxiliaryTabs.flatMap((tab) => (tab.kind === "shell" ? [tab.terminal] : [])),
		[orderedAuxiliaryTabs],
	);
	// The chat tab is "selected" only when neither terminal pane is the body.
	const timelineActive = !workspaceActiveTabKey && !reviewerActive && !shellActiveHandleId;
	// Match CenterPane: when the sidebar is off-canvas, the fixed TitlebarNav
	// cluster sits over the session tab strip. Terminal already reserves that
	// space; chat must too or the back/forward buttons land on the tab label.
	const clearanceRef = useSidebarChromeClearanceRef<HTMLDivElement>(isMac);
	const tabListRef = useTabListTabStop<HTMLDivElement>();
	const header = (
		<SessionTabsTopbar
			leading={<SessionOwnerCrumb ownerName={session?.ownerName} session={session} />}
			fullscreen={fullscreen}
			actions={headerActions}
			clearanceClassName={cn(isMac && "session-topbar-titlebar-clearance-mac")}
			clearanceRef={clearanceRef}
			tabsTrailing={tabStripAction}
			tabs={
					<div
						data-tab-strip=""
						data-tab-dock-strip="center"
						className="flex h-full min-w-0 items-stretch"
						onKeyDown={onTabsKeyDown ?? handleTerminalTabListKeyDown}
						ref={tabListRef}
					>
						{/* Own only the selection tabs, not their adjacent menu/close controls. */}
						<div aria-label="Chat tabs" className="sr-only" data-tablist-owner="" role="tablist" />
						<div className="relative min-w-0 flex-1 self-stretch overflow-hidden">
							<motion.div ref={tabsOverflowRef} className="edge-fade edge-fade-x scrollbar-none flex h-full min-w-flex-min min-w-0 items-stretch overflow-x-auto" data-tab-scroll-region layoutScroll>
								{/* The macOS header is a window drag region outside its controls; the
								    whole tab row opts out so separators and tab edges still take
								    wheel scrolling and clicks. */}
								<div className="flex w-max items-stretch [-webkit-app-region:no-drag]">
								<SessionTabSlot>
									{session ? (
										<SessionPaneTab
											isActive={timelineActive}
											label={label}
											onSelect={timelineActive ? undefined : onSelectChat}
											onRenamed={onSessionRenamed}
											session={session}
											tabAction={sessionTabAction}
										/>
									) : (
										<SessionPaneTab
											isActive={timelineActive}
											label={label}
											onSelect={timelineActive ? undefined : onSelectChat}
											provider={snapshot.harness}
											title={label}
										/>
									)}
								</SessionTabSlot>
								<WorkspaceTabGroup onReorder={onReorderAuxiliaryTabs}>
									{orderedAuxiliaryTabs.map((tab) => tab.kind === "shell" ? (
										<ShellTerminalTabEntry
											isActive={tab.terminal.handleId === shellActiveHandleId && !workspaceActiveTabKey}
											key={tab.key}
											onClose={closeShellTerminal}
											onRename={onRenameShellTerminal ? renameShellTerminal : undefined}
											onSelect={selectShellTerminal}
											shell={tab.terminal}
											stripShells={stripShells}
											tabKey={tab.key}
										/>
									) : (
										<DraggableWorkspaceTab key={tab.key} value={tab.key}>
											{tab.kind === "reviewer" || tab.kind === "reviewer-chat" ? (
												<SessionPaneTab
													icon={<AgentAvatar className="size-icon-sm!" decorative provider={tab.terminal.harness} />}
													isActive={Boolean(reviewerActive && !workspaceActiveTabKey)}
													label={t("terminal.reviewer")}
													onSelect={() => tab.kind === "reviewer" ? onOpenReviewerTerminal?.(tab.terminal) : onOpenReviewerChat?.(tab.terminal)}
													tabKey={tab.key}
													tabMenu
													title={tab.terminal.harness}
												/>
											) : (
												tab.tab.menu ? (
													<TabContextMenu spec={{ ...tab.tab.menu, closeShortcut: tab.key === workspaceActiveTabKey }}>
														{tab.tab.content}
													</TabContextMenu>
												) : tab.tab.content
											)}
										</DraggableWorkspaceTab>
									))}
								</WorkspaceTabGroup>
								{workspaceTabActions}
								</div>
							</motion.div>
						</div>
					</div>
			}
		/>
	);
	return inline ? header : <SessionTopbarPortal>{header}</SessionTopbarPortal>;
}

const OPEN_ELSEWHERE_RECHECK_MS = 30_000;

type ControllerNoticeInput = {
	controller: { state: ControllerState; error?: string };
	/** The chat already shows the opening brief as working; connecting needs no notice. */
	quietConnect?: boolean;
	provisionState?: WorkspaceSession["provisionState"];
	needsResume?: boolean;
	transitioning?: boolean;
	automaticWakePending?: boolean;
	/** The daemon is still reconnecting this session after a restart. */
	reconnecting?: boolean;
	onResume?: () => void | Promise<unknown>;
	resuming?: boolean;
	resumeError?: string;
	resumeOpenElsewhere?: boolean;
	harness?: string;
	onOpenShell?: () => void;
	openingShell?: boolean;
	shellError?: string;
	signInRequired?: boolean;
	/** The computer this session is moving to, while the move runs. */
	moving?: string;
	/** Where an archived session continues. */
	movedTo?: { label: string; sessionId: string; open?: () => void };
	/** A move that did not finish, which keeps the agent from resuming. */
	pendingMove?: { label: string; keeping: boolean; finish?: () => void; keepHere: () => void };
};

type ControllerNotice = {
	kind: "loading" | "recovering" | "stopped" | "error";
	/** Stopped and waiting on the user: announced as an alert, with its actions. */
	actionable: boolean;
	title: string;
	detail?: string;
	/** What the controller reported, under the sentence. */
	reason?: string;
	/** Why the last Resume or Open shell failed. */
	failure?: string;
	resume?: { label: string; pending: boolean; onClick: () => void };
	shell?: { label: string; pending: boolean; onClick: () => void };
};

/**
 * Controller health and hibernation, or nothing when there is nothing to say. A
 * silent chat is indistinguishable from an agent that is simply thinking.
 */
export function controllerNotice(input: ControllerNoticeInput, t: TFunction): ControllerNotice | null {
	const { controller, provisionState, needsResume, transitioning, automaticWakePending, reconnecting, onResume, resuming,
		resumeError, harness, onOpenShell, openingShell, shellError, quietConnect = false, signInRequired = false, moving, movedTo, pendingMove } = input;
	// The move banner above the session shows a running move; the stopped agent is expected.
	if (moving && controller.state === "stopped") return null;
	if (movedTo) {
		return {
			kind: "stopped",
			actionable: true,
			title: t("moveSession.movedHeading", { host: movedTo.label }),
			detail: t("moveSession.movedMessage", { sessionId: movedTo.sessionId }),
			resume: movedTo.open ? { label: t("moveSession.open"), pending: false, onClick: movedTo.open } : undefined,
		};
	}
	if (pendingMove && controller.state === "stopped") {
		return {
			kind: "stopped",
			actionable: true,
			title: t("moveSession.pendingHeading", { host: pendingMove.label }),
			detail: t("moveSession.pendingBody"),
			resume: { label: t("moveSession.finish"), pending: !pendingMove.finish, onClick: () => pendingMove.finish?.() },
			shell: { label: t("moveSession.keepHere"), pending: pendingMove.keeping, onClick: pendingMove.keepHere },
		};
	}
	// An earlier failure can outlive a later successful resume; only a stopped agent is still held elsewhere.
	const openElsewhere = Boolean(input.resumeOpenElsewhere) && controller.state === "stopped";
	// Startup failures use the checklist's Retry action.
	if (provisionState === "provisioning" || provisionState === "failed") return null;
	const waking = Boolean(resuming && controller.state === "stopped");
	// Nothing to act on yet: offering Resume here invites a click the daemon is
	// about to make unnecessary.
	if (reconnecting && controller.state === "stopped" && !waking) return null;
	// The transition coordinator intentionally stops one controller before it
	// starts the other. The top-bar handoff state already explains that interval;
	// presenting its intermediate snapshot as a crash produces a red false alarm.
	if (controller.state === "ready" || controller.state === "busy" || controller.state === "hibernated") return null;
	if (controller.state === "stopped" && (transitioning || automaticWakePending)) return null;
	if (controller.state === "connecting" && quietConnect) return null;

	if (controller.state === "connecting" || waking) {
		return {
			kind: "loading",
			actionable: false,
			title: waking ? "Waking agent…" : "Connecting to the agent…",
			detail: waking ? "Restoring the agent. You can keep typing." : undefined,
			reason: waking ? undefined : controller.error,
		};
	}
	if (controller.state === "recovering") {
		return { kind: "recovering", actionable: false, title: "Reconnecting to the agent", reason: controller.error };
	}
	if (controller.state !== "stopped" || signInRequired) return null;

	const failure = openElsewhere ? undefined : resumeError ?? shellError;
	return {
		kind: failure || (controller.error && !needsResume && !openElsewhere) ? "error" : "stopped",
		actionable: true,
		title: openElsewhere
			? t("chat.controller.openElsewhere")
			: needsResume
				? t("chat.controller.couldNotConnect")
				: "The agent controller stopped",
		detail: openElsewhere
			? [
				t("chat.controller.openElsewhereBody"),
				harness === "codex" ? t("chat.controller.openElsewhereCodex") : "",
				t("chat.controller.openElsewhereRecheck", { seconds: OPEN_ELSEWHERE_RECHECK_MS / 1000 }),
			].filter(Boolean).join(" ")
			: needsResume ? t("chat.controller.retryBody") : "History is kept.",
		reason: controller.error,
		failure,
		resume: onResume
			? {
				label: resuming ? "Resuming…" : needsResume || openElsewhere ? t("chat.controller.retry") : "Resume agent",
				pending: Boolean(resuming),
				onClick: () => {
					void Promise.resolve().then(() => onResume()).catch(() => {});
				},
			}
			: undefined,
		// Once the worktree is gone a shell would open in the project root.
		shell: onOpenShell && !needsResume
			? { label: openingShell ? "Opening shell…" : "Open shell", pending: Boolean(openingShell), onClick: onOpenShell }
			: undefined,
	};
}

type MoveProbeState = {
	movedTo?: { label: string; sessionId: string; canOpen: boolean };
	pending?: { label: string; canFinish: boolean; keeping: boolean };
};
type MoveProbeActions = { open?: () => void; finish?: () => void; keepHere?: () => unknown };

/**
 * Reads where a stopped session moved, or is still being moved: only a stopped
 * session needs it. It reports plain values, and keeps the handlers in a ref.
 */
function MoveStateProbe({ session, onChange, actions }: { session: WorkspaceSession; onChange: (state: MoveProbeState) => void; actions: { current: MoveProbeActions } }) {
	const movedTo = useSessionMovedTo(session);
	const pending = usePendingMove(session);
	useEffect(() => {
		actions.current = { open: movedTo?.open, finish: pending?.finish, keepHere: pending?.keepHere };
	});
	const movedLabel = movedTo?.label;
	const movedSession = movedTo?.sessionId ?? "";
	const canOpen = Boolean(movedTo?.open);
	const pendingLabel = pending?.label;
	const canFinish = Boolean(pending?.finish);
	const keeping = Boolean(pending?.keeping);
	useEffect(() => {
		onChange({
			movedTo: movedLabel ? { label: movedLabel, sessionId: movedSession, canOpen } : undefined,
			pending: pendingLabel ? { label: pendingLabel, canFinish, keeping } : undefined,
		});
		return () => onChange({});
	}, [movedLabel, movedSession, canOpen, pendingLabel, canFinish, keeping, onChange]);
	return null;
}

/**
 * The other app releases a chat held open elsewhere without telling AO (Codex can
 * hold a closed one for many minutes), so keep checking instead of waiting for
 * Retry; but not while a handoff, restart or startup owns the agent.
 */
function useOpenElsewhereRecheck({ controller, resumeOpenElsewhere, onResume, resuming, transitioning, reconnecting, provisionState }: ControllerNoticeInput) {
	const resumeRef = useRef(onResume);
	resumeRef.current = onResume;
	const recheck = Boolean(resumeOpenElsewhere) && controller.state === "stopped" && Boolean(onResume) && !resuming &&
		!transitioning && !reconnecting && provisionState !== "provisioning" && provisionState !== "failed";
	useEffect(() => {
		if (!recheck) return;
		const timer = window.setTimeout(() => {
			void Promise.resolve().then(() => resumeRef.current?.()).catch(() => {});
		}, OPEN_ELSEWHERE_RECHECK_MS);
		return () => window.clearTimeout(timer);
	}, [recheck]);
}

/**
 * The controller notice as a band over the chat box, like a refused login's: it
 * sits where the user was about to write, which is what it blocks, instead of
 * as a strip across the top of the conversation.
 */
function ControllerBand({ notice }: { notice: ControllerNotice }) {
	const mark = notice.kind === "loading"
		? <Loader2 aria-hidden="true" className="size-icon-md shrink-0 animate-spin text-muted-foreground" />
		: notice.kind === "stopped"
			? <Pause aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />
			: <TriangleAlert aria-hidden="true" className={cn("size-icon-md shrink-0", notice.kind === "recovering" ? "text-warning" : "text-destructive")} />;
	return (
		<div
			role={notice.actionable ? "alert" : "status"}
			aria-atomic="true"
			data-testid="controller-band"
			className="flex min-h-10 min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 py-1.5 pr-2.5 pl-3 text-sm leading-5"
		>
			{mark}
			{/* The sentence keeps room to be read: on a narrow chat, actions that would
			    squeeze it move under it instead. */}
			<div className="min-w-48 flex-1 text-pretty">
				<p>
					<span className="text-foreground">{notice.title}</span>
					{notice.detail ? (
						<>
							<span className="text-muted-foreground"> · </span>
							<span className="text-muted-foreground">{notice.detail}</span>
						</>
					) : null}
				</p>
				{notice.reason ? <p className="line-clamp-2 text-xs text-muted-foreground" title={notice.reason}>{notice.reason}</p> : null}
				{notice.failure ? <p className="text-xs text-destructive">{notice.failure}</p> : null}
			</div>
			{notice.resume || notice.shell ? (
				<div className="ml-auto flex shrink-0 items-center gap-1">
					{notice.shell ? (
						<Button type="button" variant="ghost" size="sm" className="px-3" onClick={notice.shell.onClick} disabled={notice.shell.pending}>
							{notice.shell.label}
						</Button>
					) : null}
					{notice.resume ? (
						<Button type="button" variant="primary" size="sm" className="px-3" onClick={notice.resume.onClick} disabled={notice.resume.pending}>
							{notice.resume.label}
						</Button>
					) : null}
				</div>
			) : null}
		</div>
	);
}

/* -------------------------------------------------------------------------- */

/**
 * The scrolling timeline.
 *
 * Auto-scroll only follows new items while the user is already near the bottom.
 * Once they scroll up to read, new output must not yank them away — it surfaces a
 * jump control instead.
 *
 * A trailing spacer sizes itself so the latest human prompt can sit near the top
 * of the viewport when following — the Cursor/ChatGPT "drop a prompt and the
 * history moves up" behaviour. As the reply grows the spacer shrinks, which keeps
 * the prompt in place without fighting the reader.
 *
 * Finished turns are memoized so a targeted live-event invalidation only redraws
 * the turn that changed. Older pages are prepended explicitly instead of keeping
 * an unbounded history in every snapshot response.
 */
const CHAT_VIRTUALIZE_THRESHOLD = 10;
/** Resizes closer together than this are one run (a panel animating), sharing one anchor. */
const RESIZE_RUN_MS = 250;
/** Opening a chat snaps to the end for this long while rows measure and history arrives. */
const INITIAL_SNAP_MS = 1000;
/** Where a reader left a chat they scrolled away from the end of, by session; absent while following the end. */
type ReadingPosition = { key: string | number | bigint; offset: number };
const MAX_READING_POSITIONS = 64;
const readingPositions = new Map<string, ReadingPosition>();
function rememberReadingPosition(sessionId: string, position: ReadingPosition | undefined) {
	readingPositions.delete(sessionId);
	if (!position) return;
	readingPositions.set(sessionId, position);
	if (readingPositions.size > MAX_READING_POSITIONS) readingPositions.delete(readingPositions.keys().next().value!);
}
/** Test hook: tests share session ids, so a position saved by one must not reopen the next. */
export function forgetReadingPositions() {
	readingPositions.clear();
}
/** Wheel, key and touch intent pause the follow this long so the resulting scroll decides. */
const READER_INTENT_HOLD_MS = 250;
/** A settled turn holds the reader's view still this long while its rows re-measure. */
const SETTLE_HOLD_MS = 400;
/** A settled turn's rows slide from where the reader last saw them for this long. */
const SETTLE_SLIDE_MS = MOTION_MS.slow;
/** The same ease-out the turn's other settle motion ("Worked for" fading in) uses. */
const SETTLE_EASE = cssEase(EASE_OUT);
/**
 * A reader who nudges the view up a little and then stops has paused, not left.
 * After this long with no further input, while the turn is still live and they are
 * still within `relatchBand` of the end, the follow resumes from where they are.
 */
const RELATCH_AFTER_MS = 1800;
/** A scroll this soon after the reader's own input counts as theirs. */
const RELATCH_INTENT_MS = 400;
/** How long a mention that is not loaded waits for the older page it asked for to start loading. */
const FOCUS_OLDER_WAIT_MS = 1000;
/** How far above the end still counts as a pause rather than reading back. */
const relatchBand = (node: HTMLElement) => Math.min(320, Math.round(node.clientHeight * 0.4));
const CHAT_ESTIMATED_TURN_HEIGHT = 600;
/**
 * A bot's turn is a few small bubbles, about a third of a session turn. Guessed at 600px,
 * history that has not been measured mounts too few turns to fill the view, and each one
 * measured on the way up shrinks the chat by hundreds of pixels under the reader.
 */
// Off the 1/64px layout grid, so no measured row equals it and goes uncached.
const CHAT_ESTIMATED_BUBBLE_TURN_HEIGHT = 200.3;
const CHAT_TURN_GAP = 18;
/** The gap between rows inside one turn (`gap-2.5`). */
const CHAT_ROW_GAP = 10;
/** A row that continues the turn above is drawn this far up into the gap (`-mt-2`), so its virtual size gives that back. */
function tuckedBy(row: Element): number {
	return row.hasAttribute("data-continues-turn") ? CHAT_TURN_GAP - CHAT_ROW_GAP : 0;
}
const CHAT_INITIAL_VIEWPORT_HEIGHT = 800;
/**
 * Space the minimap needs between the text column and its track. The hovered
 * dash grows 7px past the track's right edge; the rest keeps it off the text.
 */
const MINIMAP_TEXT_CLEARANCE_PX = 16;

/** Keys that scroll the transcript, in either direction. */
const TRANSCRIPT_SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** Pointer travel on the minimap before a press becomes a drag rather than a tick click. */
const MINIMAP_DRAG_SLOP_PX = 3;
// A tick click's re-aim gives up after about half a second of rows still moving.
const MARKER_REAIM_MAX_FRAMES = 30;
/** Renders a windowed tick click may take before paint to measure the rows it lands on. */
const MARKER_SETTLE_PASSES = 5;

/**
 * Whether the minimap, in the timeline's gutter, would sit over the
 * centered text column: the chat is too narrow for both.
 */
function minimapCrowdsText(track: HTMLElement, content: HTMLElement): boolean {
	const trackRect = track.getBoundingClientRect();
	const contentRect = content.getBoundingClientRect();
	// Not laid out yet: nothing on screen to overlap.
	if (!trackRect.width || !contentRect.width) return false;
	return contentRect.left - trackRect.right < MINIMAP_TEXT_CLEARANCE_PX;
}

/**
 * The conversation transcript: turn grouping, live status, "Worked for", and
 * scroll follow. Exported so a side chat renders its transcript with exactly
 * this behavior while keeping its own composer.
 */
export function Timeline({
	timelineStart,
	timelineStartWithOlder,
	timelineEnd,
	newChatOffer,
	onAddToSideChat,
	subagentPanel,
	checkingSideChatAvailability,
	onAddToChat,
	annotations,
	onAnnotationsChange,
	onForeignAnnotation,
	annotationNavigationRef,
	composerReserveRef,
	snapshot: sourceSnapshot,
	assetBaseUrl,
	remoteHost,
	findUnavailable = false,
	sideChat = false,
	draftScope,
	draftPersistenceAvailable = true,
	hasOlder,
	loadingOlder,
	onLoadOlder,
	focusMessage,
	onFocusMessageDone,
	historyPending: timelineHistoryPending = false,
	excerptsEnabled,
	canAskAgent = true,
	onDecide,
	busy,
	onRollback,
	onOpenFiles,
	onOpenFile,
	onOpenArtifact,
	retryControl,
	composerRecoveryTurnId,
	onEditHumanMessage,
	editPending,
	editBusy,
	editError,
	onActivateBranch,
	activateBranchPending,
	activateBranchDisabled,
	activateBranchTarget,
	activateBranchError,
	newWorkDisabled,
	rollbackDisabled = false,
	localEchos = [],
	composerSends = 0,
	sentMessageIds,
	startup,
	arriving = false,
	workerUpdates = false,
	hideWakeTurns = false,
	queuedInline = false,
	dockedTurnIds,
	queuedWaits = false,
	editingQueuedTurnId,
	wakeTurnIds,
	openingStartedAt,
	openingStartupLabel,
	pendingTurnLabel,
	loginLines,
	retryableTurns: chatRetryableTurns,
	controllerStopped = false,
	shownAt,
	findRequest,
	onFindRequestHandled,
}: {
	/** Shown before the first message once the oldest messages are loaded, such as a bot's setup answers. */
	timelineStart?: ReactNode;
	/** Shows `timelineStart` before the oldest messages are loaded too, such as a bot's open setup question. */
	timelineStartWithOlder?: boolean;
	timelineEnd?: ReactNode;
	/** What a chat nobody has written in ends on (see NewChatOffer). */
	newChatOffer?: ReactNode;
	/** The agent controller is really gone; a turn still marked running settles with an unknown outcome. */
	controllerStopped?: boolean;
	/** When the panel holding this transcript was last shown again after being covered (epoch ms). */
	shownAt?: number;
	onAddToSideChat?: ChatWorkspaceProps["onAddToSideChat"];
	subagentPanel?: SubagentPanelHost;
	checkingSideChatAvailability?: boolean;
	/** Replaces the default "Add to chat" (write to this draft scope's composer). */
	onAddToChat?: (excerpt: ChatDraftExcerptReference) => void | Promise<void>;
	annotations?: readonly ChatDraftExcerptReference[];
	onAnnotationsChange?: (annotations: ChatDraftExcerptReference[]) => void | Promise<void>;
	/** Handles annotations whose source is another conversation. */
	onForeignAnnotation?: (annotation: { text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number; conversationId?: string }) => void;
	annotationNavigationRef: MutableRefObject<((annotation: { text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number; activitySequence?: number }) => void) | null>;
	/** Filled with what keeps the end in view when the boxes over the composer change height. */
	composerReserveRef?: MutableRefObject<(() => void) | null>;
	snapshot: ConversationSnapshot;
	assetBaseUrl?: string;
	remoteHost?: boolean;
	findUnavailable?: boolean;
	sideChat?: boolean;
	draftScope: ChatDraftScope;
	/** False when drafts can't be saved; persisted inline edits are then ignored. */
	draftPersistenceAvailable?: boolean;
	hasOlder?: boolean;
	loadingOlder?: boolean;
	onLoadOlder?: () => void;
	/** Scroll to this message and give it a brief glow (see ChatWorkspaceProps). */
	focusMessage?: { messageId: string; key: string | number };
	onFocusMessageDone?: (key: string | number) => void;
	/** The history is still loading: a message not in it yet may still arrive. */
	historyPending?: boolean;
	excerptsEnabled?: boolean;
	canAskAgent?: boolean;
	onDecide?: (requestId: string, decisionId: string) => void;
	busy?: boolean;
	onRollback?: (turnId: string) => void;
	onOpenFiles?: () => void;
	onOpenFile?: (path: string, line?: number) => void;
	/** Opens one of the session's artifacts in the inspector's Artifacts tab, by its artifact path. */
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void;
	retryControl?: ChatRetryControl;
	composerRecoveryTurnId?: string;
	onEditHumanMessage?: ChatWorkspaceProps["onEditMessage"];
	editPending?: boolean;
	editBusy?: boolean;
	editError?: string;
	onActivateBranch?: (branchId: string) => Promise<unknown> | void;
	activateBranchPending?: boolean;
	activateBranchDisabled?: boolean;
	activateBranchTarget?: string;
	activateBranchError?: string;
	newWorkDisabled?: boolean;
	rollbackDisabled?: boolean;
	localEchos?: ConversationLocalEcho[];
	/** Goes up with each send from the chat's composer that the main transcript took; see ChatWorkspace's composerSends. */
	composerSends?: number;
	sentMessageIds?: ReadonlySet<string>;
	/** A session that is starting, or failed to start, and its setup checklist. */
	startup?: ComponentProps<typeof SessionStartup> & { openingTurnId?: string; label?: string };
	/** An interface switch is bringing this conversation in; only then does the transcript fade in. */
	arriving?: boolean;
	/** Orchestrator chat: draw worker messages and reports as rows, and the orchestrator's handling under them. */
	workerUpdates?: boolean;
	/** Orchestrator V2: leave out turns AO opened (reports, wakes) and worker rows; the chat shows only the user's turns. */
	hideWakeTurns?: boolean;
	/** The user's waiting messages show here instead of in the queue dock. */
	queuedInline?: boolean;
	/** Queued turns the queue dock lists (what others sent), so the timeline leaves them out. */
	dockedTurnIds?: ReadonlySet<string>;
	queuedWaits?: boolean;
	editingQueuedTurnId?: string;
	/** The turns AO opened; read from the snapshot when not given. */
	wakeTurnIds?: ReadonlySet<string>;
	/** When the brief that started this chat was sent; see ChatWorkspaceProps. */
	openingStartedAt?: string;
	/** Names the opening start in place of its timer while the sandbox comes up. */
	openingStartupLabel?: string;
	/** Names a running turn no agent has taken yet (ConversationTurn.agentPending) in place of Thinking. */
	pendingTurnLabel?: string;
	/** The line under each message the agent refused for its login. */
	loginLines?: ReadonlyMap<string, TurnOutcomeLogin>;
	/** The failed turns a retry can pick up, as the chat already worked them out for this snapshot's turns. */
	retryableTurns?: ReadonlyMap<string, ConversationTurn>;
	/** Opens find in chat with a query; see ChatWorkspaceProps.findRequest. */
	findRequest?: ChatFindRequest;
	onFindRequestHandled?: ChatWorkspaceProps["onFindRequestHandled"];
}) {
	useTelemetrySurface("chat");
	const findSurface = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const pauseFindFollow = useRef<() => void>(() => {});
	const findScrollWritten = useRef<(top: number) => void>(() => {});
	const findPausedFollow = useRef(false);
	const [findTarget, setFindTarget] = useState<FindOccurrence>();
	const find = useChatFind({ source: sourceSnapshot, root: findSurface, viewport: scroller, hostId: useContext(ChatHostId), unavailable: findUnavailable, sideChat, pauseFollow: () => pauseFindFollow.current(), onScrollWritten: (top) => findScrollWritten.current(top), reveal: (hit) => setFindTarget({ ...hit }) });
	// One open per request. openWith changes identity as find opens and closes,
	// so it is read through a ref: only a new request may open find again. The
	// owner is told, so it drops the request: this timeline remounts when its
	// conversation reloads, and a request still held would open find again
	// after the reader closed it.
	const openFind = useRef(find.openWith);
	openFind.current = find.openWith;
	useEffect(() => {
		if (!findRequest) return;
		openFind.current(findRequest.query, findRequest.messageId);
		onFindRequestHandled?.(findRequest.id);
	}, [findRequest, onFindRequestHandled]);
	const snapshot = find.snapshot;
	const hasTranscript = snapshot.items.some((item) => !isSilentProviderSwitch(item) && !isStandaloneSessionRename(item));
	const arrivedEmpty = useRef(false);
	if (!hasTranscript) arrivedEmpty.current = Boolean(arriving && !localEchos.length);
	const revealTranscript = arrivedEmpty.current && hasTranscript;
	// Rows above the newest sequence this chat opened with arrived while it was on
	// screen; only they play an entrance (chat-entrance.ts). Taken from the first
	// render with a transcript, so a placeholder or loading frame does not count.
	// Rows the reader did not watch arrive (written while they were away, or landing
	// while the window is hidden) raise the floor before they mount, and the view
	// lands on them without a glide (the gate's catchUpAt).
	const [entranceGate] = useState(createChatEntranceGate);
	// Shown again after a terminal or reviewer tab covered it: the reader watches from then.
	if (shownAt !== undefined && shownAt > entranceGate.watchingSince) entranceGate.watchingSince = shownAt;
	// Kept hidden by KeepRecentAlive while another session was on screen. Hiding
	// cleans up layout effects and showing runs them again, so this is set through
	// any render while hidden and through the render that shows the chat again:
	// rows it holds by then were not watched arriving. From the frame it shows,
	// the reader watches again. The open read of what changed meanwhile lands just
	// after, so rows written before this frame are catch-up (the gate's returnedAt).
	const keptHidden = useRef(false);
	useLayoutEffect(() => {
		if (keptHidden.current) entranceGate.watchingSince = entranceGate.returnedAt = Date.now();
		keptHidden.current = false;
		return () => {
			keptHidden.current = true;
		};
	}, [entranceGate]);
	admitArrivals(entranceGate, sourceSnapshot, keptHidden.current);
	useEffect(() => {
		entranceGate.settled = true;
	}, [entranceGate]);
	const translateDraft = useChatDraftTranslation();
	const uiSessionId = draftScope.sessionId;
	// The transcript fades out under the top bar once it is scrolled, and above
	// the composer while there is more below. A callback ref, not an effect: the
	// scroller is not rendered while the chat is empty, and an effect that ran
	// then never attached once it was.
	const edgeFadeRef = useEdgeFadeRef<HTMLDivElement>();
	const swipesToReply = Boolean(useContext(BubbleReplies));
	const swipeToReply = useSwipeToReply(swipesToReply);
	const swipeToReplyRef = swipeToReply.ref;
	const scrollerRef = useCallback((node: HTMLDivElement | null) => {
		scroller.current = node;
		edgeFadeRef(node);
		swipeToReplyRef(node);
	}, [edgeFadeRef, swipeToReplyRef]);
	const scrollContent = useRef<HTMLDivElement>(null);
	// A shared Cloud session with comments: the composer's column, with room beside it for their icons.
	const commentColumn = Boolean(useContext(CommentMarkersContext));
	const virtualContent = useRef<HTMLDivElement>(null);
	const bubbleColumn = useCallback((node: HTMLDivElement | null) => {
		virtualContent.current = node;
		const stop = bubbleColumnRef(node);
		return () => {
			stop?.();
			virtualContent.current = null;
		};
	}, []);
	const [virtualScrollMargin, setVirtualScrollMargin] = useState(20);
	const measuredVirtualGroups = useRef(new WeakSet<TimelineGroup>());
	const pendingVirtualLayout = useRef(false);
	const renderedVirtualHeight = useRef(0);
	// Width reflow must settle in place, even when virtual measurements reach the
	// DOM in a later commit. Smooth follow is reserved for conversation growth.
	const viewportSize = useRef<{ width: number; height: number } | undefined>(undefined);
	// `offset`: how far the anchored row's bottom edge sat below the view's bottom.
	const viewportResize = useRef<{ anchor?: { key: string | number | bigint; offset: number } } | undefined>(undefined);
	// One anchor for a whole run of resizes (a side panel's open or close sends one
	// per frame). Each frame's rows are already re-measured at the new width before
	// the next capture, so re-capturing every frame would compound their reflow
	// into drift; the anchor the reader left holds until the run ends or they scroll.
	const resizeRunAnchor = useRef<{ anchor: { key: string | number | bigint; offset: number }; at: number } | undefined>(undefined);
	const promptSpacer = useRef<HTMLDivElement>(null);
	const scrollTrack = useRef<HTMLDivElement>(null);
	const drag = useRef<{
		pointerId: number;
		startY: number;
		/** The tick a press lands on when it is released without dragging. */
		marker: number;
		/** Past the click slop: the pointer now scrubs the conversation. */
		scrubbing: boolean;
		/** The latest pointer position, written to the scroll once per frame. */
		clientY: number;
		frame?: number;
	} | null>(null);
	// Coming back to a chat the reader left mid-history reopens there, not at the end.
	const pendingReading = useRef<ReadingPosition | undefined>(readingPositions.get(uiSessionId));
	const pinnedRef = useRef(!pendingReading.current);
	const [pinned, setPinned] = useState(!pendingReading.current);
	const getScroller = useCallback(() => scroller.current, []);
	// A bubbles chat keeps its newest bubble still while a reply streams above it (useScrollFollow).
	const followsBubbles = Boolean(useContext(BubbleReplies));
	const {
		scrollToEnd,
		followEnd,
		cancel: cancelScrollFollow,
		hold: holdScrollFollow,
		markWritten,
		isOwnScroll,
		isFlying,
		isGliding,
		reaim,
		shift: shiftScroll,
		endFlight,
	} = useScrollFollow(getScroller, followsBubbles);
	const endRequest = useRef<"instant" | "smooth" | null>(null);
	const initialLayoutDone = useRef(false);
	// Set while the scroller is not rendered (Settings hides the page with display:
	// none and leaves it mounted). Nothing is laid out or measured meanwhile; the
	// resize that shows it again lays it out once, before it is painted.
	const hiddenAway = useRef(false);
	const initialLayoutAt = useRef(0);
	const lastScrollTop = useRef(0);
	// Set by the reader's own wheel, touch, key and scrollbar-drag input. A jump to a
	// marker or a prompt moves the view without it, and must not be pulled back.
	const readerIntentAt = useRef(0);
	// Any scroll input of the reader's, either direction (readerIntentAt is upward
	// only, for the follow): a scroll right after it cancels a pending resize restore.
	const readerInputAt = useRef(0);
	const skipRelatchFollow = useRef(false);
	const reducedMotion = useReducedMotion();
	const reducedMotionRef = useRef(reducedMotion);
	reducedMotionRef.current = reducedMotion;
	// Set while the virtualizer applies a size change that the prompt spacer takes
	// instead of the scroll position (see scrollToFn).
	const spacerTakesResize = useRef(false);
	// Set once syncStreamedGrowth exists, for the virtualizer's onChange to call.
	const followVirtualHeight = useRef<() => void>(() => {});
	const syncVirtualLayoutToDom = useRef<(instance: Virtualizer<HTMLDivElement, Element>) => void>(() => {});
	const spacerTakes = useCallback((takes: boolean) => {
		spacerTakesResize.current = takes && (promptSpacer.current?.offsetHeight ?? 0) > 0;
		if (spacerTakesResize.current) queueMicrotask(() => { spacerTakesResize.current = false; });
	}, []);
	const setPinnedNow = useCallback((next: boolean) => {
		pinnedRef.current = next;
		setPinned(next);
	}, []);
	// The reader took over (scrolled up, opened a disclosure): stop following.
	const releaseFollow = useCallback(() => {
		cancelScrollFollow();
		if (pinnedRef.current) setPinnedNow(false);
	}, [cancelScrollFollow, setPinnedNow]);
	findScrollWritten.current = markWritten;
	pauseFindFollow.current = () => {
		findPausedFollow.current = true;
		window.clearTimeout(relatchTimer.current);
		relatchTimer.current = undefined;
		releaseFollow();
	};
	const dropFindWindow = find.dropWindow;
	const showFindWindowAt = find.showWindowAt;
	const requestEnd = useCallback((behavior: "instant" | "smooth") => {
		findPausedFollow.current = false;
		dropFindWindow();
		endRequest.current = behavior;
		setPinnedNow(true);
	}, [setPinnedNow, dropFindWindow]);
	// Find pauses following while it steers the view; closing hands it back and
	// leaves the reader where the last match put them.
	useEffect(() => {
		if (find.open || !findPausedFollow.current) return;
		findPausedFollow.current = false;
		const node = scroller.current;
		if (node && node.scrollHeight - node.scrollTop - node.clientHeight <= 2) setPinnedNow(true);
	}, [find.open, setPinnedNow]);
	const [activityDisclosureOverrides, setActivityDisclosureOverrides] = useState<Record<string, boolean>>({});
	const turnDisclosureCacheRef = useRef(new Map<string, Readonly<Record<string, boolean>>>());
	const disclosureOverrideEntries = useMemo(
		() => Object.entries(activityDisclosureOverrides),
		[activityDisclosureOverrides],
	);
	const disclosureOverridesForTurn = (turn: TimelineGroup): Readonly<Record<string, boolean>> => {
		if (disclosureOverrideEntries.length === 0) return EMPTY_DISCLOSURE_OVERRIDES;
		const prefix = `${turn.key}:`;
		let itemPrefixes: Set<string> | undefined;
		let matched: Record<string, boolean> | undefined;
		let count = 0;
		for (const [key, value] of disclosureOverrideEntries) {
			let belongs = key === turn.key || key.startsWith(prefix);
			if (!belongs) {
				if (!itemPrefixes) {
					itemPrefixes = new Set(turn.items.map(itemKey));
				}
				const base = key.endsWith(":reports")
					? key.slice(0, -":reports".length)
					: key.endsWith(":waiting")
						? key.slice(0, -":waiting".length)
						: key;
				belongs = itemPrefixes.has(base);
			}
			if (belongs) {
				matched ??= {};
				matched[key] = value;
				count++;
			}
		}
		if (!matched || count === 0) {
			turnDisclosureCacheRef.current.delete(turn.key);
			return EMPTY_DISCLOSURE_OVERRIDES;
		}
		const prev = turnDisclosureCacheRef.current.get(turn.key);
		if (prev) {
			const prevKeys = Object.keys(prev);
			if (prevKeys.length === count && prevKeys.every((k) => prev[k] === matched![k])) {
				return prev;
			}
		}
		turnDisclosureCacheRef.current.set(turn.key, matched);
		return matched;
	};
	const onActivityDisclosureChange = useCallback((key: string, open: boolean) => {
		setActivityDisclosureOverrides((current) => ({ ...current, [key]: open }));
	}, []);
	const [hoveredMarker, setHoveredMarker] = useState<number | null>(null);
	const [selectionAction, setSelectionAction] = useState<{
		excerpt: ChatDraftExcerptReference;
		range: Range;
		frame?: ChatSelectionFrame;
	} | null>(null);
	const clearSelectionAction = useCallback(() => setSelectionAction(null), []);
	const selectionComment = useRef("");
	const [editingAnnotation, setEditingAnnotation] = useState<{ excerpt: ChatDraftExcerptReference; range: Range } | null>(null);
	const closeEditingAnnotation = useCallback(() => setEditingAnnotation(null), []);
	const selectionActionRef = useRef(selectionAction);
	selectionActionRef.current = selectionAction;
	// The excerpt whose toolbar holds a note the person would lose (keyed by
	// excerpt id, so a toolbar that went away cannot speak for its successor).
	const [heldExcerptId, setHeldExcerptId] = useState<string>();
	const heldChange = useCallback((id: string, held: boolean) => {
		setHeldExcerptId((current) => (held ? id : current === id ? undefined : current));
	}, []);
	// Only while that toolbar is still open: closing it by any path releases its row.
	const heldSourceId = selectionAction && selectionAction.excerpt.id === heldExcerptId
		? selectionAction.excerpt.messageId
		: editingAnnotation && editingAnnotation.excerpt.id === heldExcerptId
			? editingAnnotation.excerpt.messageId
			: undefined;
	const editingHeld = useRef(false);
	editingHeld.current = Boolean(editingAnnotation && editingAnnotation.excerpt.id === heldExcerptId);
	const dismissedSelection = useRef<typeof selectionAction>(null);
	const dismissedEscapePress = useRef(false);
	useEffect(() => { dismissedSelection.current = null; clearSelectionAction(); closeEditingAnnotation(); }, [snapshot.conversationId, clearSelectionAction, closeEditingAnnotation]);
	const [annotationTarget, setAnnotationTarget] = useState<{ text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number; activitySequence?: number }>();
	const [annotationNavigationError, setAnnotationNavigationError] = useState<string>();
	const annotationHighlightCleanup = useRef<(() => void) | undefined>(undefined);
	const annotationHighlightTimer = useRef<number | undefined>(undefined);
	const annotationRetryCount = useRef(0);
	// Oldest loaded sequence when navigation last asked for older history. A finished
	// load that adds nothing (a failed page or a source outside this branch) must end
	// the search instead of requesting the same page again.
	const annotationOlderRequestCursor = useRef<number | undefined>(undefined);
	// A search match in a tool call or command: the activity whose folds open, and
	// the history window asked for around it (done once its request settled).
	const [revealedActivity, setRevealedActivity] = useState<string>();
	const annotationWindow = useRef<{ sequence: number; done: boolean } | undefined>(undefined);
	const selectAnnotation = useCallback((annotation: { text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number; activitySequence?: number; conversationId?: string }) => {
		if (onForeignAnnotation && annotation.conversationId && annotation.conversationId !== snapshot.conversationId) {
			// The source lives in another conversation (a side chat quoting the main
			// chat); its host navigates there instead of searching this transcript.
			onForeignAnnotation(annotation);
			return;
		}
		releaseFollow();
		setAnnotationNavigationError(undefined);
		annotationRetryCount.current = 0;
		annotationOlderRequestCursor.current = undefined;
		annotationWindow.current = undefined;
		if (!annotation.messageId) {
			const source = Array.from(scrollContent.current?.querySelectorAll<HTMLElement>("[data-chat-message-id]") ?? [])
				.find((element) => annotationTextMatches(annotationBody(element), annotation.text));
			if (source) {
				setAnnotationTarget({ ...annotation, messageId: source.dataset.chatMessageId });
				return;
			}
			setAnnotationNavigationError("This annotation's source is unavailable. Reselect the text to create a new reference.");
			return;
		}
		setAnnotationTarget({ ...annotation });
	}, [onForeignAnnotation, releaseFollow, snapshot.conversationId]);
	useEffect(() => {
		annotationNavigationRef.current = selectAnnotation;
		return () => { annotationNavigationRef.current = null; };
	}, [annotationNavigationRef, selectAnnotation]);
	useEffect(() => () => {
		window.clearTimeout(annotationHighlightTimer.current);
		annotationHighlightCleanup.current?.();
	}, []);
	const hoveredMarkerRef = useRef<number | null>(null);
	hoveredMarkerRef.current = hoveredMarker;
	const minimapKeyboardFocus = useRef(false);
	const [messageEdit, setMessageEdit] = useState<MessageEditDraft | undefined>(
		() => (draftPersistenceAvailable ? readChatSessionDraft(draftScope).inlineEdit : undefined),
	);
	const messageEditRef = useRef(messageEdit);
	const [durableInlineEditDelivery, setDurableInlineEditDelivery] =
		useState<ChatInlineEditDelivery | undefined>(
			() => (draftPersistenceAvailable ? readChatSessionDraft(draftScope).inlineEditDelivery : undefined),
		);
	const [inlineEditUncertain, setInlineEditUncertain] = useState(
		() => draftPersistenceAvailable && readChatSessionDraft(draftScope).inlineEditDelivery?.state === "dispatching",
	);
	const automaticInlineRecoveryAttempted = useRef<string | undefined>(undefined);
	const [draftPersistenceError, setDraftPersistenceError] = useState<string>();
	const [inlineEditRecoveryNotice, setInlineEditRecoveryNotice] = useState<string>();
	const [inlineEditOutcomeNotice, setInlineEditOutcomeNotice] = useState<string>();
	const subscribeInlineEditMutation = useCallback(
		(listener: () => void) => subscribeChatDraftRuntime(draftScope, listener),
		[draftScope],
	);
	const getInlineEditMutation = useCallback(
		() => getChatInlineEditMutation(draftScope),
		[draftScope],
	);
	const inlineEditMutation = useSyncExternalStore(
		subscribeInlineEditMutation,
		getInlineEditMutation,
		getInlineEditMutation,
	);
	const [appliedEditAcceptanceSequence, setAppliedEditAcceptanceSequence] = useState(0);
	const acceptedEditWaiting = Boolean(
		inlineEditMutation.accepted &&
			inlineEditMutation.accepted.sequence > appliedEditAcceptanceSequence,
	);
	const acceptedEditClearFailed = inlineEditMutation.accepted?.result.ok === false;
	const inlineEditPending = Boolean(editPending) || inlineEditMutation.pending || acceptedEditWaiting;
	const inlineEditLocked = inlineEditPending || Boolean(durableInlineEditDelivery);
	const inlineEditSendBlocked =
		inlineEditPending || (acceptedEditClearFailed && !durableInlineEditDelivery);

	const snapshotRef = useRef(snapshot);
	snapshotRef.current = snapshot;

	const captureTranscriptSelection = useCallback((event?: Event) => {
		if ((event?.target as Element | null)?.closest?.("[data-chat-selection-actions], [data-chat-annotation-marker]")) return;
		// In a chat drawn as bubbles a right-click (or Control-click) opens the message's
		// menu; the word macOS selects under it is not a quote to annotate. The release
		// can land on the menu that just opened, so the selection says which chat it is.
		if (event instanceof PointerEvent && (event.button !== 0 || event.ctrlKey) && window.getSelection()?.anchorNode?.parentElement?.closest("[data-bubble-turn]")) return;
		if (event instanceof KeyboardEvent && !/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown|Shift)$/i.test(event.key) &&
			!((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a")) return;
		const selection = window.getSelection();
		// A plain click or a scrollbar drag closes an untouched marker editor. One
		// holding an edit closes only when a new quote replaces it (below), or by
		// its own buttons: a click or a selection that opens nothing keeps it.
		if (event?.type === "pointerup" && !editingHeld.current) setEditingAnnotation(null);
		// Likewise a selection that is not a quote (the composer, a sidebar, two
		// messages at once) must not drop a new quote's unsaved note.
		const drop = () => { if (!selectionComment.current.trim()) setSelectionAction(null); };
		if (!excerptsEnabled || !selection || selection.isCollapsed || selection.rangeCount === 0) {
			drop();
			return;
		}
		const anchor = selection.anchorNode instanceof Element
			? selection.anchorNode
			: selection.anchorNode?.parentElement;
		const focus = selection.focusNode instanceof Element
			? selection.focusNode
			: selection.focusNode?.parentElement;
		const source = anchor?.closest<HTMLElement>("[data-chat-message-id]");
		if (
			!source ||
			// A sent annotation's quote and comment are not the message's own text.
			anchor?.closest("[data-sent-annotation]") ||
			focus?.closest("[data-sent-annotation]") ||
			source !== focus?.closest<HTMLElement>("[data-chat-message-id]") ||
			!scrollContent.current?.contains(source)
		) {
			drop();
			return;
		}
		let text = selection.toString();
		const messageId = source.dataset.chatMessageId;
		const revision = Number(source.dataset.chatMessageRevision);
		const role = source.dataset.chatMessageRole;
		if (
			!text ||
			!messageId ||
			!Number.isSafeInteger(revision) ||
			(role !== "user" && role !== "assistant")
		) {
			drop();
			return;
		}
		const selectedRange = selection.getRangeAt(0).cloneRange();
		const currentSnapshot = snapshotRef.current;
		const message = currentSnapshot.items.find(item => item.kind === "message" && item.id === messageId);
		if (!message || message.kind !== "message") { drop(); return; }
		let captured;
		try { captured = captureExcerptSnapshot(annotationBody(source), selectedRange, message.text); }
		catch { drop(); return; }
		text = captured.text;
		const dismissed = dismissedSelection.current;
		if (dismissed && dismissed.excerpt.messageId === messageId && dismissed.excerpt.revision === revision &&
			dismissed.excerpt.text === text && selectionRangesEqual(dismissed.range, selectedRange)) return;
		dismissedSelection.current = null;
		const next = {
			excerpt: {
				id: crypto.randomUUID(),
				conversationId: currentSnapshot.conversationId,
				messageId,
				revision,
				text,
				role: role as "user" | "assistant",
				snapshot: captured.snapshot,
			},
			range: selectedRange,
		};
		// A new quote replaces an open marker editor, held or not.
		setEditingAnnotation(null);
		setSelectionAction((previous) => previous && previous.excerpt.messageId === messageId &&
			previous.excerpt.revision === revision && previous.excerpt.text === text && selectionRangesEqual(previous.range, selectedRange)
			? previous : next);
	}, [excerptsEnabled]);
	const captureFrameSelection = useCallback((event: MessageEvent) => {
		const posted = readRenderSelection(event.data);
		const text = posted?.text;
		if (!posted || text === undefined) return;
		const frame = Array.from(scrollContent.current?.querySelectorAll("iframe") ?? []).find((each) => each.contentWindow === event.source);
		if (!frame) return;
		if (!text.trim() || !("first" in posted)) {
			if (selectionActionRef.current?.frame?.element === frame && !selectionComment.current.trim()) setSelectionAction(null);
			return;
		}
		const activityId = frame.closest<HTMLElement>("[data-chat-activity-id]")?.dataset.chatActivityId;
		const currentSnapshot = snapshotRef.current;
		const activity = currentSnapshot.items.find((item) => item.kind === "activity" && item.id === activityId);
		if (!activity || document.activeElement !== frame) return;
		const range = document.createRange();
		range.selectNode(frame);
		setEditingAnnotation(null);
		setSelectionAction((previous) => previous?.frame?.element === frame && previous.excerpt.text === text ? previous : {
			excerpt: {
				id: crypto.randomUUID(),
				conversationId: currentSnapshot.conversationId,
				messageId: activity.id,
				revision: activity.revision,
				text,
				role: "assistant",
				snapshot: { version: 1, rawText: "", captureMode: "legacy" },
			},
			range,
			frame: { element: frame, first: posted.first, extent: posted.extent },
		});
	}, []);
	useEffect(() => {
		if (!excerptsEnabled) return;
		const capture = (event: Event) => captureTranscriptSelection(event);
		const selectionChanged = () => {
			if (!dismissedSelection.current) return;
			const current = window.getSelection();
			if (!current || current.isCollapsed || !current.rangeCount || !selectionRangesEqual(current.getRangeAt(0), dismissedSelection.current?.range)) dismissedSelection.current = null;
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isDialogOrMenuOpen()) return;
			if (event.repeat && dismissedEscapePress.current) { event.preventDefault(); event.stopPropagation(); return; }
			const origin = event.composedPath()[0];
			const target = origin instanceof Element ? origin : document.activeElement;
			if (target?.closest('input, textarea, select, [contenteditable], [role="textbox"], .xterm, webview, [data-browser-view]')) return;
			const pane = scroller.current?.parentElement;
			const toolbar = pane?.querySelector<HTMLElement>("[data-chat-selection-actions]");
			const action = selectionActionRef.current;
			if (!action || !toolbar || getComputedStyle(toolbar).visibility === "hidden" ||
				(event.target instanceof Node && event.target !== document && event.target !== document.body && event.target !== document.documentElement && !pane?.contains(event.target))) return;
			const native = window.getSelection();
			if (!native?.rangeCount || native.isCollapsed || !selectionRangesEqual(native.getRangeAt(0), action.range)) return;
			dismissedSelection.current = action;
			dismissedEscapePress.current = true;
			clearSelectionAction();
			event.preventDefault(); event.stopPropagation();
		};
		const release = (event: KeyboardEvent) => { if (event.key === "Escape") dismissedEscapePress.current = false; };
		document.addEventListener("selectionchange", selectionChanged);
		document.addEventListener("keyup", release);
		const blur = () => { dismissedEscapePress.current = false; };
		window.addEventListener("blur", blur);
		document.addEventListener("pointerup", capture);
		document.addEventListener("keyup", capture);
		document.addEventListener("keydown", escape, true);
		window.addEventListener("message", captureFrameSelection);
		return () => {
			window.removeEventListener("message", captureFrameSelection);
			document.removeEventListener("pointerup", capture);
			document.removeEventListener("keyup", capture);
			document.removeEventListener("keydown", escape, true);
			document.removeEventListener("selectionchange", selectionChanged);
			document.removeEventListener("keyup", release);
			window.removeEventListener("blur", blur);
		};
	}, [captureFrameSelection, captureTranscriptSelection, clearSelectionAction, excerptsEnabled]);

	const addSelectionToChat = useCallback(async (comment: string) => {
		if (!selectionAction) return;
		const excerpt = { ...captureExcerptTurn(selectionAction.excerpt, snapshot), ...(comment ? { comment } : {}) };
		if (onAddToChat) {
			// A host with its own composer (a side chat) owns where references go.
			await onAddToChat(excerpt);
			setSelectionAction(null);
			window.getSelection()?.removeAllRanges();
			return;
		}
		const composer = readChatSessionDraft(draftScope).composer;
		if (getChatComposerMutation(draftScope).pending && !composer.delivery) throw new Error("chat.draft.excerptPendingDelivery");
		const current = composer.excerpts ?? [];
		const duplicate = current.find(
			(item) =>
				item.messageId === selectionAction.excerpt.messageId &&
				item.revision === selectionAction.excerpt.revision &&
				item.text === selectionAction.excerpt.text &&
				JSON.stringify(item.snapshot?.sourceRange) === JSON.stringify(selectionAction.excerpt.snapshot?.sourceRange) &&
				JSON.stringify(item.snapshot?.renderedRange) === JSON.stringify(selectionAction.excerpt.snapshot?.renderedRange) &&
				JSON.stringify(item.snapshot?.diagramRange) === JSON.stringify(selectionAction.excerpt.snapshot?.diagramRange),
		);
		const order = Math.max(Date.now(), ...current.map(item => (item.order ?? 0) + 1), ...(composer.fileReferences ?? []).map(item => item.order + 1));
		const next = duplicate
			? current.map((item) => (item === duplicate && comment ? { ...item, comment } : item))
			: [...current, { ...excerpt, order }];
		const sizeError = excerptSizeError(next);
		if (sizeError) throw new Error(sizeError);
		const result = writeChatExcerptReferences(draftScope, next);
		setDraftPersistenceError(result.ok ? undefined : "chat.draft.saveFailed");
		if (!result.ok) throw new Error("chat.draft.excerptSaveFailed");
		setSelectionAction(null);
		window.getSelection()?.removeAllRanges();
	}, [draftScope, onAddToChat, selectionAction, snapshot]);
	const rewriteAnnotation = useCallback(async (id: string, change: (item: ChatDraftExcerptReference) => ChatDraftExcerptReference | undefined) => {
		const apply = (items: readonly ChatDraftExcerptReference[]) => items.flatMap((item) => {
			if (item.id !== id) return [item];
			const next = change(item);
			return next ? [next] : [];
		});
		if (onAnnotationsChange) {
			await onAnnotationsChange(apply(annotations ?? []));
			setEditingAnnotation(null);
			return;
		}
		const composer = readChatSessionDraft(draftScope).composer;
		if (getChatComposerMutation(draftScope).pending && !composer.delivery) throw new Error("chat.draft.excerptPendingDelivery");
		const result = writeChatExcerptReferences(draftScope, apply(composer.excerpts ?? []));
		setDraftPersistenceError(result.ok ? undefined : "chat.draft.saveFailed");
		if (!result.ok) throw new Error("chat.draft.excerptSaveFailed");
		setEditingAnnotation(null);
	}, [annotations, draftScope, onAnnotationsChange]);
	const openAnnotation = useCallback((excerpt: ChatDraftExcerptReference, range: Range) => {
		selectionComment.current = "";
		setSelectionAction(null);
		window.getSelection()?.removeAllRanges();
		// The open marker's own badge toggles its editor shut, unless the editor
		// holds an unsaved change: then the badge leaves it open.
		setEditingAnnotation((current) => (current?.excerpt.id === excerpt.id ? (editingHeld.current ? current : null) : { excerpt, range }));
	}, []);
	const inlineEditRecoveryLabel = durableInlineEditDelivery
		? durableInlineEditDelivery.state === "accepted"
			? "chat.draft.clearEdit"
			: "chat.draft.retryEdit"
		: undefined;
	const canAbandonInlineEditRecovery = Boolean(
		inlineEditUncertain && durableInlineEditDelivery?.state === "dispatching",
	);
	useEffect(() => {
		setChatDraftBoundary(
			draftScope.sessionId,
			"inline-edit",
			[
				...(draftPersistenceError ? (["persistence-failed"] as const) : []),
			],
		);
	}, [draftPersistenceError, draftScope.sessionId]);
	useEffect(
		() => () => setChatDraftBoundary(draftScope.sessionId, "inline-edit", undefined),
		[draftScope.sessionId],
	);
	// True while the chat is too narrow for the minimap to sit beside the text.
	// Resizes flip it, but they must not rerender this entire timeline: a live
	// conversation can contain hundreds of DOM nodes. Keep that small
	// accessibility/interaction boundary imperative instead.
	const minimapCrowdedRef = useRef(false);
	const turn = activeTurn(snapshot, { controllerStopped });
	// The daemon refuses a retry while any turn is open, settled on screen or not.
	const durableTurn = activeTurn(snapshot);
	const restingAtEnd = useRef(true);
	const [scrollbar, setScrollbar] = useState({
		percent: 0,
		/** Nothing below the viewport: there is no "latest" left to jump to. */
		atEnd: true,
		markers: [] as Array<{
			top: number;
			scrollTop: number;
		}>,
		/** The one tick for the turn being read; -1 only when there are no ticks. */
		current: -1,
	});
	// Show turn ticks whenever there are human prompts — not only when the
	// transcript overflows. A wider chat often fits a short history (common on
	// non-Codex harnesses), and the minimap used to vanish exactly then.
	const minimapEnabled = scrollbar.markers.length > 0;
	// The minimap appears once the opened chat is measured. That first reveal is
	// part of opening the chat, so it is instant; only later changes (the chat
	// narrowing past it) fade.
	const [minimapRevealed, setMinimapRevealed] = useState(false);
	useEffect(() => {
		if (!minimapEnabled || minimapRevealed) return;
		const frame = window.requestAnimationFrame(() => setMinimapRevealed(true));
		return () => window.cancelAnimationFrame(frame);
	}, [minimapEnabled, minimapRevealed]);
	const { t } = useTranslation();
	const openingTurnId = startup?.openingTurnId;
	// The checklist holds the working slot until the agent is up and its first
	// turn is live; a clean start then leaves no trace.
	const showStartup = Boolean(
		startup &&
			(startup.failed ||
				!(turn?.state === "running" && turn.id === openingTurnId &&
					startup.steps.length > 0 && startup.steps.every((step) => step.status === "done"))),
	);
	const queued = useMemo(() => {
		const ids = queuedTurnIds(snapshot);
		if (openingTurnId) ids.delete(openingTurnId);
		const firstTurn = snapshot.turns[0];
		if (openingStartedAt && firstTurn && !firstTurnSettled(snapshot)) ids.delete(firstTurn.id);
		return ids;
	}, [openingStartedAt, openingTurnId, snapshot]);
	const decide = useStableCallback(onDecide);
	const rollback = useStableCallback(onRollback);
	const openFiles = useStableCallback(onOpenFiles);
	const openFile = useStableCallback(onOpenFile);
	const openArtifact = useStableCallback(onOpenArtifact);
	const retryTurn = useStableCallback(retryControl?.retry);
	const localBaseUrl = useSyncExternalStore(subscribeApiBaseUrl, getApiBaseUrl, getApiBaseUrl);
	const apiBaseUrl = remoteHost ? assetBaseUrl ?? null : assetBaseUrl ?? localBaseUrl;
	const editHumanMessage = useStableCallback(onEditHumanMessage);
	const activateBranch = useStableCallback(onActivateBranch);
	const canEditHumanMessage = Boolean(onEditHumanMessage) && !newWorkDisabled;
	const canActivateBranch = Boolean(onActivateBranch) && !newWorkDisabled;
	const canForkHistoricalContext = can(snapshot, "fork");
	const canReconstructHistoricalContext =
		can(snapshot, "prompt_replay") && can(snapshot, "embedded_context");
	const stableBranchPoints = useStableValue(snapshot.branchPoints);
	const branchPoints = useMemo(
		() => new Map((stableBranchPoints ?? []).map((point) => [point.turnId, point])),
		[stableBranchPoints],
	);
	const firstEditableHumanPromptTurnId = useMemo(
		() =>
			snapshot.items.find(
				(item) =>
					item.kind === "message" &&
					item.role === "user" &&
					item.origin === "human" &&
					item.editAvailable &&
					item.turnId,
			)?.turnId,
		[snapshot.items],
	);
	const editableTurnsNow = useMemo(() => {
		const editable = new Set<string>();
		if (snapshot.controller.state !== "ready") return editable;
		const accepted = new Set(
			snapshot.turns
				.filter(
					(turn) =>
						turn.state === "completed" || turn.state === "interrupted" || turn.state === "failed",
				)
				.map((turn) => turn.id),
		);
		for (const item of snapshot.items) {
			if (
				item.kind !== "message" ||
				item.role !== "user" ||
				item.origin !== "human" ||
				!item.turnId
			) {
				continue;
			}
			const firstPromptInBinding =
				!snapshot.hasMoreBefore && item.turnId === firstEditableHumanPromptTurnId;
			const canNativeFork =
				canForkHistoricalContext &&
				(snapshot.nativeForkAvailableAfterSequence ?? 0) > 0 &&
				item.sequence > (snapshot.nativeForkAvailableAfterSequence ?? 0);
			if (
				item.editAvailable &&
				accepted.has(item.turnId) &&
				(firstPromptInBinding || canNativeFork || canReconstructHistoricalContext)
			) {
				editable.add(item.turnId);
			}
		}
		return editable;
	}, [
		canForkHistoricalContext,
		canReconstructHistoricalContext,
		firstEditableHumanPromptTurnId,
		snapshot.controller.state,
		snapshot.hasMoreBefore,
		snapshot.items,
		snapshot.nativeForkAvailableAfterSequence,
		snapshot.turns,
	]);

	// An ordinary branch change hides an edit that belongs to the previous branch.
	// An unresolved delivery is different: its exact persisted editor owns the only
	// Retry/Abandon controls, so keep it actionable when an ambiguous send activates
	// and refetches the replacement branch.
	useEffect(() => {
		if (draftPersistenceAvailable && readChatSessionDraft(draftScope).inlineEditDelivery) return;
		setMessageEdit(undefined);
	}, [draftPersistenceAvailable, draftScope, snapshot.activeBranchId, snapshot.sessionId]);
	// Measured before paint, so a chat that opens too narrow never flashes the
	// minimap; then on every resize (a narrow window, split view, either sidebar).
	useLayoutEffect(() => {
		const setCrowded = (crowded: boolean) => {
			minimapCrowdedRef.current = crowded;
			const track = scrollTrack.current;
			if (track) {
				track.dataset.crowded = String(crowded);
				track.setAttribute("aria-hidden", String(crowded));
				track.tabIndex = minimapEnabled && !crowded ? 0 : -1;
				track.classList.toggle("pointer-events-none", !minimapEnabled || crowded);
				track.classList.toggle("opacity-100", minimapEnabled && !crowded);
				track.classList.toggle("opacity-0", !minimapEnabled || crowded);
				if (crowded && document.activeElement === track) track.blur();
			}
			if (crowded) {
				if (drag.current?.frame !== undefined) window.cancelAnimationFrame(drag.current.frame);
				drag.current = null;
				if (hoveredMarkerRef.current !== null) setHoveredMarker(null);
			}
		};
		const crowdsText = () => {
			const track = scrollTrack.current;
			const content = scrollContent.current;
			return Boolean(minimapEnabled && track && content && minimapCrowdsText(track, content));
		};
		setCrowded(crowdsText());
		const node = scroller.current;
		if (!minimapEnabled || !node || typeof ResizeObserver === "undefined") return;
		let lastWidth: number | undefined;
		const syncCrowded: ResizeObserverCallback = (entries) => {
			const width = entries[0]?.borderBoxSize?.[0]?.inlineSize ?? entries[0]?.contentRect?.width;
			if (width !== undefined) {
				if (width === lastWidth) return;
				lastWidth = width;
			}
			const crowded = crowdsText();
			if (crowded !== minimapCrowdedRef.current) setCrowded(crowded);
		};
		const observer = new ResizeObserver(syncCrowded);
		observer.observe(node);
		return () => {
			observer.disconnect();
		};
	}, [minimapEnabled]);
	// The chat works these out once, for its login band too. A page find jumped to
	// brings turns of its own, and a side chat passes none: then they are worked out here.
	const retryableTurns = useMemo(
		() => chatRetryableTurns && snapshot.turns === sourceSnapshot.turns
			? chatRetryableTurns
			: retryableFailedTurns(snapshot, retrySourceTurnIds(snapshot)),
		[chatRetryableTurns, snapshot, sourceSnapshot.turns],
	);

	useEffect(() => {
		pinnedRef.current = pinned;
	}, [pinned]);

	useEffect(() => {
		const restored = draftPersistenceAvailable ? readChatSessionDraft(draftScope) : undefined;
		messageEditRef.current = restored?.inlineEdit;
		setMessageEdit(restored?.inlineEdit);
		setDurableInlineEditDelivery(restored?.inlineEditDelivery);
		setInlineEditUncertain(restored?.inlineEditDelivery?.state === "dispatching");
		setDraftPersistenceError(undefined);
		setInlineEditRecoveryNotice(
			restored?.inlineEditDelivery
				? restored.inlineEditDelivery.state === "accepted"
					? "chat.draft.acceptedEdit"
					: "chat.draft.editRestart"
				: undefined,
		);
		setAppliedEditAcceptanceSequence(0);
		setInlineEditOutcomeNotice(undefined);
		automaticInlineRecoveryAttempted.current = undefined;
	}, [draftPersistenceAvailable, draftScope]);

	const applyAcceptedInlineEditResult = useCallback((result: DraftClearResult) => {
		setDurableInlineEditDelivery(result.draft.inlineEditDelivery);
		if (!result.ok) {
			setInlineEditRecoveryNotice(
				"chat.draft.acceptedEdit",
			);
			setDraftPersistenceError(
				"chat.draft.clearEditFailed",
			);
			return;
		}
		setDraftPersistenceError(undefined);
		setInlineEditRecoveryNotice(undefined);
		if (!result.cleared) return;
		messageEditRef.current = undefined;
		setMessageEdit(undefined);
	}, []);

	const acceptAndClearInlineEditDelivery = useCallback(
		(delivery: ChatInlineEditDelivery, mutationToken?: symbol) => {
			const accepted = markChatInlineEditDeliveryAccepted(
				draftScope,
				delivery.clientMessageId,
				delivery.revision,
			);
			if (!accepted.ok) {
				if (mutationToken) {
					cancelChatInlineEditMutation(draftScope, mutationToken);
				}
				setDurableInlineEditDelivery(delivery);
				setDraftPersistenceError(
					"chat.draft.recordEditFailed",
				);
				return false;
			}
			setDurableInlineEditDelivery(
				accepted.draft.inlineEditDelivery ?? { ...delivery, state: "accepted" },
			);
			const result = clearAcceptedChatInlineEdit(draftScope, delivery.revision);
			if (mutationToken) {
				finishChatInlineEditMutation(
					draftScope,
					mutationToken,
					delivery.revision,
					result,
				);
				return result.ok;
			}
			applyAcceptedInlineEditResult(result);
			return result.ok;
		},
		[applyAcceptedInlineEditResult, draftScope],
	);

	const abandonUncertainInlineEdit = useCallback(() => {
		if (!durableInlineEditDelivery) return;
		const result = clearUncertainChatInlineEditDelivery(
			draftScope,
			durableInlineEditDelivery.clientMessageId,
			durableInlineEditDelivery.revision,
		);
		setDurableInlineEditDelivery(result.draft.inlineEditDelivery);
		if (!result.ok) {
			setDraftPersistenceError(
				"chat.draft.abandonEditFailed",
			);
			return;
		}
		setInlineEditUncertain(false);
		setDraftPersistenceError(undefined);
		setInlineEditRecoveryNotice(undefined);
		setInlineEditOutcomeNotice(
			"chat.draft.abandonedEdit",
		);
	}, [draftScope, durableInlineEditDelivery]);

	useEffect(() => {
		if (!durableInlineEditDelivery || durableInlineEditDelivery.state !== "accepted") return;
		if (
			automaticInlineRecoveryAttempted.current ===
			durableInlineEditDelivery.clientMessageId
		) return;
		automaticInlineRecoveryAttempted.current = durableInlineEditDelivery.clientMessageId;
		acceptAndClearInlineEditDelivery(durableInlineEditDelivery);
	}, [acceptAndClearInlineEditDelivery, durableInlineEditDelivery]);

	useEffect(() => {
		const accepted = inlineEditMutation.accepted;
		if (!accepted || accepted.sequence <= appliedEditAcceptanceSequence) return;
		applyAcceptedInlineEditResult(accepted.result);
		setAppliedEditAcceptanceSequence(accepted.sequence);
		acknowledgeChatInlineEditMutation(draftScope, accepted.sequence);
	}, [
		appliedEditAcceptanceSequence,
		applyAcceptedInlineEditResult,
		draftScope,
		inlineEditMutation.accepted,
	]);

	const editableTurns = useStableSet(editableTurnsNow);
	const startMessageEdit = useCallback((message: ConversationMessage) => {
		if (!message.turnId || inlineEditLocked) return;
		const result = writeChatInlineEdit(draftScope, {
			turnId: message.turnId,
			text: message.text,
			content: message.content ?? [],
		});
		const next = result.draft.inlineEdit;
		if (!next) return;
		messageEditRef.current = next;
		setMessageEdit(next);
		setInlineEditRecoveryNotice(undefined);
		setInlineEditOutcomeNotice(undefined);
		setDraftPersistenceError(
			result.ok
				? undefined
				: "chat.draft.editSaveFailed",
		);
	}, [draftScope, inlineEditLocked]);
	const updateMessageEdit = useCallback((text: string) => {
		if (inlineEditLocked) return;
		const current = messageEditRef.current;
		if (!current) return;
		const result = writeChatInlineEdit(draftScope, {
			turnId: current.turnId,
			text,
			content: current.content,
		});
		const next = result.draft.inlineEdit;
		if (!next) return;
		messageEditRef.current = next;
		setMessageEdit(next);
		setInlineEditRecoveryNotice(undefined);
		setInlineEditOutcomeNotice(undefined);
		setDraftPersistenceError(
			result.ok
				? undefined
				: "chat.draft.editSaveFailed",
		);
	}, [draftScope, inlineEditLocked]);
	const cancelMessageEdit = useCallback(() => {
		if (inlineEditLocked) return;
		const result = writeChatInlineEdit(draftScope, undefined);
		if (!result.ok) {
			setDraftPersistenceError(
				"chat.draft.editDiscardFailed",
			);
			return;
		}
		messageEditRef.current = undefined;
		setMessageEdit(undefined);
		setInlineEditRecoveryNotice(undefined);
		setInlineEditOutcomeNotice(undefined);
		setDraftPersistenceError(undefined);
	}, [draftScope, inlineEditLocked]);
	const submitMessageEdit = useCallback(
		async (text: string) => {
			const current = messageEditRef.current;
			if (
				!current ||
				!onEditHumanMessage ||
				inlineEditPending ||
				(!durableInlineEditDelivery &&
					getChatInlineEditMutation(draftScope).accepted?.result.ok === false)
			) return;
				const prepared = prepareChatInlineEditDelivery(draftScope, {
					turnId: current.turnId,
					text,
					content: current.content,
					clientMessageId:
					durableInlineEditDelivery?.clientMessageId ?? crypto.randomUUID(),
			});
			if (!prepared.ok) {
				setDraftPersistenceError(
					"chat.draft.prepareEditFailed",
				);
				return;
			}
			const delivery = prepared.mutation;
			setInlineEditUncertain(false);
			setDurableInlineEditDelivery(delivery);
			setDraftPersistenceError(undefined);
			setInlineEditRecoveryNotice(
				delivery.state === "accepted"
					? "chat.draft.acceptedEdit"
					: undefined,
			);
			if (delivery.state === "accepted") {
				acceptAndClearInlineEditDelivery(delivery);
				return;
			}
			const mutationToken = beginChatInlineEditMutation(draftScope);
			if (!mutationToken) return;
			let mutationFinished = false;
			try {
				const outcome = await editHumanMessage(
					delivery.turnId,
					delivery.requestText,
					delivery.clientMessageId,
				);
				if (outcome?.status === "not-accepted") {
					const cleared = clearRejectedChatInlineEditDelivery(
						draftScope,
							delivery.clientMessageId,
							delivery.revision,
						);
						setDurableInlineEditDelivery(cleared.draft.inlineEditDelivery);
						if (cleared.ok) {
							setDraftPersistenceError(undefined);
							setInlineEditRecoveryNotice(undefined);
							setInlineEditOutcomeNotice(outcome.reason);
						} else {
						setDraftPersistenceError(
							"chat.draft.clearRefusedEditFailed",
						);
					}
					return;
				}
				acceptAndClearInlineEditDelivery(delivery, mutationToken);
				mutationFinished = true;
			} catch {
				setInlineEditUncertain(true);
				setInlineEditRecoveryNotice(
					"chat.draft.editUncertain",
				);
			} finally {
				if (!mutationFinished) {
					cancelChatInlineEditMutation(draftScope, mutationToken);
				}
			}
		},
		[
			acceptAndClearInlineEditDelivery,
			durableInlineEditDelivery,
			editHumanMessage,
			inlineEditPending,
			onEditHumanMessage,
			draftScope,
		],
	);

	// Both churn with their deps while streaming; a stable identity keeps memoized turn groups from re-rendering.
	const stableStartMessageEdit = useLatestCallback(startMessageEdit);
	const stableSubmitMessageEdit = useLatestCallback(submitMessageEdit);

	const replyStartFor = useMemo(() => indexSplitReplies(snapshot.items), [snapshot.items]);
	const readable = useMemo(() => readableItems(snapshot), [snapshot]);
	const items = useStableList(readable, itemKey, sameContent);
	const editedMessageVisible = Boolean(
		messageEdit &&
		items.some(
			(item) =>
				item.kind === "message" && item.role === "user" && item.turnId === messageEdit.turnId,
		),
	);
	const localItems = useMemo(() => {
		const backgroundQueuedTurnIds = new Set(
			localEchos
				.filter((echo) => echo.backgroundWake && echo.turnId)
				.map((echo) => echo.turnId as string)
				.filter((turnId) => snapshot.turns.some((turn) => turn.id === turnId && turn.state === "queued")),
		);
		return localEchos
			.filter(
				(echo) =>
					// A send made behind a running turn lives in the queue dock, not the chat.
					(!echo.queued || queuedInline) &&
					!items.some((item) => echoMatchesItem(echo, item, backgroundQueuedTurnIds)),
			)
			.flatMap((echo, index) => withLocalSwitchMarker(echo, items, {
				kind: "message",
				id: `local:${echo.clientMessageId}`,
				turnId: `local:${echo.clientMessageId}`,
				clientMessageId: echo.clientMessageId,
				sequence: snapshot.latestSequence + index + 0.01,
				revision: 0,
				role: "user",
				origin: "human",
				text: echo.text,
				continuation: echo.continuation,
				content: localEchoContent(echo),
				streaming: false,
				delivery: echo.delivery ?? (echo.backgroundWake || echo.turnId ? "accepted" : "sending"),
				createdAt: echo.createdAt,
			}));
	}, [items, localEchos, queuedInline, snapshot.latestSequence, snapshot.turns]);
	const backgroundQueuedTurnIds = useMemo(
		() => new Set(
			localEchos
				.filter((echo) => echo.backgroundWake && echo.turnId)
				.map((echo) => echo.turnId as string)
				.filter((turnId) => snapshot.turns.some((turn) => turn.id === turnId && turn.state === "queued")),
		),
		[localEchos, snapshot.turns],
	);
	const timelineItems = useStableList(
		[
			...withSwitchMarkerKeys(items.filter(
				(item) => !isSilentProviderSwitch(item) && !isStandaloneSessionRename(item) && !(item.kind === "message" && item.role === "user" && (
					(item.turnId && backgroundQueuedTurnIds.has(item.turnId)) ||
					// A terminal switch hands the note over as the first prompt; it is not the user's.
					item.text.trimStart().startsWith("<ao-handoff-request")
				)) &&
					// The model picker already names the model that answered.
					!isModelReroute(item),
			), localEchos),
			...localItems,
		],
		itemKey,
		sameContent,
	);
	const previousEchoIds = useRef<ReadonlySet<string>>(new Set(localEchos.map((echo) => echo.clientMessageId)));
	const previousComposerSends = useRef(composerSends);
	const previousSends = useRef({ sessionId: snapshot.sessionId, ids: sentMessageIds });
	useLayoutEffect(() => {
		const earlier = previousSends.current;
		previousSends.current = { sessionId: snapshot.sessionId, ids: sentMessageIds };
		if (earlier.sessionId !== snapshot.sessionId || !sentMessageIds) return;
		if ([...sentMessageIds].some((id) => !earlier.ids?.has(id))) requestEnd("instant");
	}, [requestEnd, sentMessageIds, snapshot.sessionId]);
	useLayoutEffect(() => {
		const ids = new Set(localEchos.map((echo) => echo.clientMessageId));
		// A send shows as a new local echo or as a send the main transcript took.
		const sent = [...ids].some((id) => !previousEchoIds.current.has(id)) || composerSends !== previousComposerSends.current;
		previousEchoIds.current = ids;
		previousComposerSends.current = composerSends;
		if (!sent) return;
		// The reader just sent: bring them to their prompt even if they had scrolled away.
		requestEnd("instant");
	}, [composerSends, localEchos, requestEnd]);
	// The brief that started this chat reads as working from the moment it was
	// sent, through the agent connecting, until its turn settles.
	const openingPending = Boolean(openingStartedAt) && !openingTurnSettled(snapshot, controllerStopped);
	const prevBatchedReports = useRef<BatchedReports>(NO_BATCHED_REPORTS);
	const batchedReports = useMemo(() => {
		const next = workerUpdates ? placeBatchedReports(snapshot.batchedDeliveries ?? [], snapshot.items) : NO_BATCHED_REPORTS;
		const prev = prevBatchedReports.current;
		if (prev === next) return prev;
		if (prev.moved.size === next.moved.size && prev.under.size === next.under.size) {
			let same = true;
			for (const id of prev.moved) {
				if (!next.moved.has(id)) {
					same = false;
					break;
				}
			}
			if (same) {
				for (const [id, list] of prev.under) {
					const nextList = next.under.get(id);
					if (!nextList || nextList.length !== list.length || nextList.some((u, i) => u !== list[i])) {
						same = false;
						break;
					}
				}
			}
			if (same) return prev;
		}
		prevBatchedReports.current = next;
		return next;
	}, [snapshot.batchedDeliveries, snapshot.items, workerUpdates]);
	const workerUpdateIndex = useWorkerUpdateIndex(snapshot.items);
	const endedSpawns = useEndedSpawns(snapshot.items);
	usePreloadSenderHosts(snapshot.items);
	const [readSubagentSessions, setSubagentSessions] = useState<ReadonlyMap<string, SubagentSession>>();
	const subagentSessions = readSubagentSessions ?? NO_SUBAGENT_SESSIONS;
	const hasSubagentSpawns = useMemo(() => snapshot.items.some(isSubagentSpawn), [snapshot.items]);
	const runKeys = useRef<ReadonlyMap<string, string>>(new Map());
	const collapseEmptyTurns = useContext(BubbleReplies);
	const eraLook = useContext(BotEraLook);
	const drawsBubbles = collapseEmptyTurns || Boolean(eraLook?.bubbles);
	const tailIsBot = !eraLook;
	const joinedReactions = useContext(JoinedReactions);
	const offersUndo = !useContext(TurnActionsCopyOnly) && Boolean(onRollback);
	const draws = useMemo(() => bubbleDrawing(workerUpdates, hideWakeTurns, workerUpdateIndex, batchedReports), [batchedReports, hideWakeTurns, workerUpdateIndex, workerUpdates]);
	const grouped = useMemo(() => {
		const hiddenTurns = hiddenTimelineTurnIds(snapshot);
		if (openingTurnId) hiddenTurns.delete(openingTurnId);
		if (queuedInline) for (const turn of snapshot.turns) if (turn.state === "queued" && turn.id !== editingQueuedTurnId) hiddenTurns.delete(turn.id);
		for (const turnId of dockedTurnIds ?? []) hiddenTurns.add(turnId);
		const firstTurn = snapshot.turns[0];
		if (openingPending && firstTurn) hiddenTurns.delete(firstTurn.id);
		// An AO action outlives a rolled-back or hidden turn, so it stands on its own there.
		const dropped = new Set([...hiddenTurns, ...snapshot.turns.filter((turn) => turn.rolledBack).map((turn) => turn.id)]);
		const daemonTurns = hideWakeTurns ? wakeTurnIds ?? daemonTurnIds(snapshot) : undefined;
		// An answer drawn only under its question still opened its turn, or made a wake the user's: that one is kept until what the wake shows is decided.
		const waiting = queuedTurnIds(snapshot);
		const loaded = new Set(timelineItems.map((item) => item.id));
		const given = hideWakeTurns ? snapshot.items.filter((item) => answeredQuestionRequestId(item) && !loaded.has(item.id) && !(item.turnId && waiting.has(item.turnId))) : [];
		const running = new Set(controllerStopped ? [] : snapshot.turns.filter((turn) => turn.state === "running").map((turn) => turn.id));
		const underQuestion = given.filter((item) => {
			if (item.kind === "message") return true;
			if (!item.turnId || !daemonTurns?.has(item.turnId)) return false;
			const turnItems = snapshot.items.filter((other) => other.turnId === item.turnId);
			return joiningAnswer(turnItems) === item && (running.has(item.turnId) || saidAfter(turnItems, item.sequence));
		});
		const answers = new Set(underQuestion.map((item) => item.id));
		const known = underQuestion.length > 0 ? withAnswers(timelineItems, underQuestion) : timelineItems;
		const unqueued = queuedInline ? known.map((item) => item.kind === "message" && item.delivery === "queued" ? { ...item, delivery: undefined } : item) : known;
		const kept = dropped.size > 0 ? unqueued.map((item) => outlivingAction(item, dropped)) : unqueued;
		const carried = atCarrier(kept, snapshot.batchedDeliveries ?? [], batchedReports.moved);
		const reports = workerUpdateIndex?.latest;
		const items = withLaunchHarness(reports ? withSpawnedSessions(carried, reports, subagentSessions) : carried, find.gapBeforeSequence);
		const pendingTurns = new Set(snapshot.turns.filter((turn) => turn.agentPending).map((turn) => turn.id));
		const visible = withResponseSwitches(withoutRepeatedRecords(groupByTurn({ ...snapshot, items }, { controllerStopped, movedReports: batchedReports.moved, undrawnTurns: new Set([...hiddenTurns, ...(daemonTurns ?? wakeTurnIds ?? [])]) })
			.filter((group) => !group.turnId || !hiddenTurns.has(group.turnId)), !drawsBubbles), snapshot);
		// The user's own queued prompts sit in the dock, so feedback queued around one still merges.
		// After the live labels are set, since a label takes the live row a compaction would show on.
		const groups = withTurnCompactions(mergeQueuedPullRequestFeedback(visible, queuedTurnIds(snapshot))
			.map((group, index) => openingPending && !group.outcome && (firstTurn ? group.turnId === firstTurn.id : index === 0 && group.turnId?.startsWith("local:"))
				? { ...group, live: true, liveStartedAt: openingStartedAt, liveStartupLabel: openingStartupLabel }
				: group)
			.map((group) => group.live && (!hideWakeTurns || group.items.some(isUserQueuePrompt)) && !group.liveStartupLabel && pendingTurnLabel && group.turnId && pendingTurns.has(group.turnId)
				? { ...group, liveStartupLabel: pendingTurnLabel }
				: group)
			// A bot is working from the moment its message is sent, before the daemon has the turn or the agent is up.
			.map((group) => collapseEmptyTurns && !group.live && !group.outcome && group.turnId?.startsWith("local:") && group.items.some(sentEcho) && !(queuedWaits && waiting.has(group.turnId))
				? { ...group, live: true, liveStartedAt: group.items[0]!.createdAt }
				: group));
		// A bubbles chat draws no card for a routine's hidden worker, so the record of its
		// start would leave a turn with nothing in it. Dropped here, with any turn it empties.
		const startsRoutine = (item: ConversationItem) => { const worker = spawnedWorker(item); return worker !== undefined && isRoutineWorker(worker); };
		const drawn = !collapseEmptyTurns || !groups.some((group) => group.items.some(startsRoutine)) ? groups : groups
			.map((group) => group.items.some(startsRoutine) ? { ...group, items: group.items.filter((item) => !startsRoutine(item)) } : group)
			.filter(stillDraws);
		const every = drawn;
		// The user waits for their newest message, so a queued one says so rather than the turn before it.
		const queuedPrompt = queuedInline ? drawn.findLast((group) => !group.outcome && group.items.some(isUserQueuePrompt) &&
			(group.turnId?.startsWith("local:") || snapshot.turns.some((turn) => turn.id === group.turnId && turn.state === "queued"))) : undefined;
		const retried = new Map(snapshot.turns.map((turn) => [turn.id, turn.retryOfTurnId]));
		// Work sent again after a stop carries on what its first turn was for.
		const awaitedWork = (group: TimelineGroup): [ConversationItem[], boolean] => {
			const chain = new Set<string>();
			let first = group.turnId;
			for (let id = first; id && !chain.has(id); id = retried.get(id)) { chain.add(id); first = id; }
			const since = given.filter((item) => item.turnId === group.turnId && item.sequence >= group.anchor && !answers.has(item.id));
			return [chain.size > 1 ? snapshot.items.filter((item) => item.turnId && chain.has(item.turnId)) : withAnswers(group.items, since), Boolean(first && daemonTurns?.has(first))];
		};
		const facts = { ...turnFacts(snapshot.turns), open: running };
		const repliesByTurn = new Map<string, ConversationItem[]>();
		for (const item of snapshot.items) {
			if (item.kind !== "message" || item.role !== "assistant" || !item.turnId) continue;
			const replies = repliesByTurn.get(item.turnId);
			if (replies) replies.push(item);
			else repliesByTurn.set(item.turnId, [item]);
		}
		const wakeItems = (group: TimelineGroup, wakes: ReadonlySet<string>, answered: boolean) => {
			const replies = group.turnId ? repliesByTurn.get(group.turnId) : undefined;
			const reactions = joinedReactions.filter((item) => item.turnId === group.turnId && !group.items.some((other) => other.id === item.id));
			if (!reactions.length) return shownWakeItems(group.items, group.outcome, wakes, answered, facts, replies);
			const items = [...group.items, ...reactions].sort((a, b) => a.sequence - b.sequence);
			return shownWakeItems(items, group.outcome, wakes, answered, facts, replies).filter((item) => !reactions.includes(item));
		};
		const ruledItems = (group: TimelineGroup) => daemonTurns ? wakeItems(group, daemonTurns, given.some((item) => item.turnId === group.turnId)) : group.items;
		const typesReply = (group: TimelineGroup) => { const tail = ruledItems(group).at(-1); return tail?.kind === "message" && tail.role === "assistant" && tail.streaming && tail.text.trim() !== ""; };
		// A waiting message takes the working row only when no running turn draws its own.
		const nextPrompt = queuedWaits && drawn.some((group) => group.live && group !== queuedPrompt && ((Boolean(group.liveStartupLabel || group.liveProviderFailure) && ruledItems(group).some((item) => !answers.has(item.id))) || typesReply(group) || userAwaits(...awaitedWork(group)))) ? undefined : queuedPrompt;
		const shown = daemonTurns
			? drawn.flatMap((group) => {
				const ruled = ruledItems(group);
				const items = ruled.some((item) => answers.has(item.id)) ? ruled.filter((item) => !answers.has(item.id)) : ruled;
				const awaited = group === nextPrompt || (group.live && !nextPrompt && userAwaits(...awaitedWork(group)));
				const answered = group.live && group.turnId !== undefined && daemonTurns.has(group.turnId) && group.items.length > 0 &&
					given.some((item) => item.turnId === group.turnId && item.sequence > group.items.at(-1)!.sequence);
				const turn = group === nextPrompt ? { ...group, live: true, liveStartedAt: group.items[0]!.createdAt } : answered ? { ...group, answered } : group;
				if (items === group.items) return [awaited ? { ...turn, awaited } : turn];
				return items.length > 0 || awaited ? [{ ...turn, awaited, items: [...items] }] : [];
			})
			// In V1, a stretch the chat spent in V2 still shows only what V2 showed.
			: !wakeTurnIds ? drawn : drawn.flatMap((group) => {
				const items = wakeItems(group, wakeTurnIds, false);
				if (items === group.items) return [group];
				return items.length > 0 || group.live ? [{ ...group, items: [...items] }] : [];
			});
		const unmoved = batchedReports.moved.size > 0 ? shown.filter((group) => !group.turnId || !batchedReports.moved.has(group.turnId)) : shown;
		const bubbleStretches = (list: readonly TimelineGroup[]) => drawsBubbles ? botEras(list, (group) => group.items.map(orchestratorModeMarker).findLast(Boolean), tailIsBot) : [];
		const placed = withSpawnsAtCommand(unmoved, bubbleStretches(unmoved));
		// A worker this chat spawned is drawn by its spawn tree row and then by its reports,
		// so the daemon's records of it would only repeat them: its termination while the row
		// is still up, and its spawn once it has answered and the row is gone. Dropped here,
		// before they can leave an empty group behind. One that ended without answering loses
		// its row at the next turn, and both records then stand for it.
		const spawned = new Set<string>();
		for (const item of snapshot.items) {
			const started = spawnedBy(item);
			if (started) spawned.add(started);
		}
		let cleaned = placed;
		if (spawned.size > 0) {
			const answered = (workerUpdateIndex ?? indexWorkerUpdates(snapshot.items)).latest;
			const eras = bubbleStretches(placed);
			// A bubbles stretch keeps a worker's card after it answers, so it keeps the record the card is drawn from.
			const repeats = (item: ConversationItem, bubbles: boolean | undefined) => {
				const started = spawnedBy(item);
				if (started) return !collapseEmptyTurns && !bubbles && answered.has(started);
				const ended = terminatedBy(item);
				return ended !== undefined && spawned.has(ended) && !answered.has(ended) && !endedSpawns.has(ended);
			};
			if (placed.some((group, index) => group.items.some((item) => repeats(item, eras[index])))) {
				cleaned = placed
					.map((group, index) => group.items.some((item) => repeats(item, eras[index])) ? { ...group, items: group.items.filter((item) => !repeats(item, eras[index])) } : group)
					.filter(stillDraws);
			}
		}
		if (drawsBubbles) {
			const eras = bubbleStretches(cleaned);
			cleaned = cleaned.filter((group, index) => !eras[index] || offersUndo && group.rollbackable || groupDrawsBubbles(group, draws));
		}
		if (!workerUpdates) return { listed: cleaned, every };
		const folded = foldBackground(cleaned, workerUpdateIndex, endedSpawns, new Set(snapshot.turns.map((turn) => turn.id)), runKeys.current, batchedReports.under, find.gapBeforeSequence, queued);
		runKeys.current = new Map(folded.flatMap((group) => group.folded ? group.folded.members.map((member) => [member.key, group.key] as const) : []));
		return { listed: folded, every };
	}, [batchedReports, collapseEmptyTurns, draws, drawsBubbles, controllerStopped, dockedTurnIds, editingQueuedTurnId, endedSpawns, find.gapBeforeSequence, hideWakeTurns, joinedReactions, offersUndo, openingPending, openingStartedAt, openingStartupLabel, openingTurnId, pendingTurnLabel, queued, queuedInline, queuedWaits, snapshot, wakeTurnIds, subagentSessions, tailIsBot, timelineItems, workerUpdateIndex, workerUpdates]);
	const { visibleGroups, tailBot } = useMemo(() => {
		const collapsed = collapseEmptyModeSwitches(grouped.listed);
		const sharing = drawsBubbles ? collapsed.visibleGroups : withOneLiveRow(collapsed.visibleGroups, hideWakeTurns);
		return { ...collapsed, visibleGroups: withLiveRowLast(sharing, hideWakeTurns) };
	}, [drawsBubbles, grouped, hideWakeTurns]);
	const groups = useStableList(visibleGroups, groupKey, sameGroup);
	// Read from every group, not the mounted ones: the timeline is virtualized, and the
	// panel lists a child whose turn has scrolled far out of view.
	const subagentPanelEnabled = subagentPanel !== undefined;
	const unloaded = useMemo(
		() => unloadedSubagents(snapshot.items, workerUpdateIndex?.latest ?? NO_REPORTS, subagentSessions),
		[snapshot.items, subagentSessions, workerUpdateIndex],
	);
	// Tabs also list what the chat leaves out: a subagent started in work Orchestrator opened by itself.
	const subagentTabs = subagentPanel?.tabs;
	const subagentsInTabs = subagentTabs !== undefined;
	const subagentTurns = useMemo(() => (subagentsInTabs ? grouped.every : groups.flatMap(turnsIn)), [grouped, groups, subagentsInTabs]);
	const subagents = useMemo(
		() => (subagentPanelEnabled ? [...unloaded, ...conversationSubagents(subagentTurns)] : NO_SUBAGENTS),
		[subagentPanelEnabled, subagentTurns, unloaded],
	);
	const readsSubagentSessions = hasSubagentSpawns || (Boolean(hasOlder) && subagentPanelEnabled);
	const subagentsKnown = !timelineHistoryPending && (!readsSubagentSessions || readSubagentSessions !== undefined);
	const entriesKnown = subagentsInTabs && subagentsKnown;
	const entries = useStableValue(useMemo(() => entriesKnown ? subagentEntries(subagents, snapshot.harness) : undefined, [entriesKnown, snapshot.harness, subagents]));
	const onSubagentEntries = subagentTabs?.onChange;
	useEffect(() => {
		onSubagentEntries?.(entries);
	}, [entries, onSubagentEntries]);
	useEffect(() => () => onSubagentEntries?.(undefined), [onSubagentEntries]);
	const [listOpenSubagentId, setOpenSubagentId] = useState<string>();
	const openSubagentId = subagentTabs
		? subagents.find((ref) => subagentEntryId(ref.launch) === subagentTabs.openId)?.launch.id
		: listOpenSubagentId;
	const closeSubagent = useCallback(() => setOpenSubagentId(undefined), []);
	const hasSubagents = !subagentTabs && subagents.length > 0;
	const reportSubagents = subagentPanel?.onAvailableChange;
	useEffect(() => {
		if (!reportSubagents) return;
		reportSubagents(hasSubagents || (subagentsKnown ? false : undefined));
		return () => reportSubagents(undefined);
	}, [hasSubagents, reportSubagents, subagentsKnown]);
	const revealSubagents = subagentPanel?.reveal;
	const openSubagentTab = subagentTabs?.open;
	const subagentLaunch = useLatestCallback((launchId: string) => subagents.find((ref) => ref.launch.id === launchId)?.launch);
	const openSubagent = useMemo(
		() => openSubagentTab
			? (launchId: string) => {
				const launch = subagentLaunch(launchId);
				if (launch) openSubagentTab(subagentEntryId(launch));
			}
			: revealSubagents
			? (launchId: string) => {
				setOpenSubagentId(launchId);
				revealSubagents();
			}
			: undefined,
		[openSubagentTab, revealSubagents, subagentLaunch],
	);
	const openSubagentSession = useLatestCallback((sessionId: string) => {
		const launch = subagents.find((ref) => launchedSession(ref.launch) === sessionId)?.launch;
		if (!launch || !openSubagent) return false;
		openSubagent(launch.id);
		return true;
	});
	// Whether the reader opened a step from the live row, kept for the step's own row
	// (LiveStepChoices). Read once, when that row mounts, so nothing re-renders on it.
	const [liveStepChoices] = useState(() => new Map<string, boolean>());
	const [liveStepMemories] = useState(() => new Map<string, LiveStepMemory>());
	// One slot carries the start-up row from the first frame: the opening turn's
	// group, or before that turn exists, the brief's own live group. Drawing it
	// anywhere else first would make it jump lines when the turn arrives.
	// A chat started from the new chat page reads as setting up from the send, before
	// its session reports any steps, so the row keeps its label through the handoff
	// and the steps fill in under it.
	const openingSetup = !startup && openingPending && turn?.state !== "running"
		? { failed: false, steps: [], agentName: agentLabel(snapshot.harness), label: openingStartupLabel }
		: undefined;
	const rowStartup = startup ?? openingSetup;
	const startupGroupKey = rowStartup && (openingSetup || showStartup)
		? (openingTurnId ? groups.findLast((group) => group.turnId === openingTurnId) : groups.find((group) => group.live))?.key
		: undefined;
	// Read by syncScrollLayout (a stable callback) so the initial snap only latches
	// once real conversation content exists (history can load after the chat opens).
	const groupsRef = useRef(groups);
	groupsRef.current = groups;
	const groupCountRef = useRef(groups.length);
	groupCountRef.current = groups.length;
	const layoutKey = useRef("");
	layoutKey.current = `${snapshot.latestSequence}:${groups.length}`;
	const laidOutKey = useRef("");
	const navigableGroups = useMemo(() => groups.filter(groupHasHumanPrompt), [groups]);
	const queuedPromptActions = useContext(QueuedPromptActions);
	// A message waiting in the chat leaves the running work where it is.
	const waits = useCallback((group: TimelineGroup) => Boolean(group.turnId && queuedPromptActions?.get(group.turnId)?.waits), [queuedPromptActions]);
	const lastHumanPromptIndex = useMemo(() => groups.findLastIndex((group) => (groupHasHumanPrompt(group) && !waits(group)) || (hideWakeTurns && group.items.some(isHumanSteer))), [groups, hideWakeTurns, waits]);
	const lastPromptIndexRef = useRef(lastHumanPromptIndex);
	lastPromptIndexRef.current = lastHumanPromptIndex;
	const hoveredGroup = hoveredMarker === null ? undefined : navigableGroups[hoveredMarker];
	const preview = useMemo(() => hoveredGroup && groupPreview(hoveredGroup), [hoveredGroup]);
	const virtualized = groups.length > CHAT_VIRTUALIZE_THRESHOLD;
	const findGapGroupKey = find.gapBeforeSequence === undefined ? undefined
		: groups.find((group) => group.items.some((item) => item.sequence >= find.gapBeforeSequence!))?.key;
	const botEraLook = useContext(BotEraLook);
	const bubbleReplies = useContext(BubbleReplies);
	const bubbleChatEnabled = Boolean(botEraLook ? botEraLook.bubbles : bubbleReplies);
	const botEraGroups = useMemo(
		() => botEras(groups, (group) => group.items.map(orchestratorModeMarker).findLast(Boolean), tailBot ?? !botEraLook),
		[groups, botEraLook, tailBot],
	);
	const plainJoinedAbove = useMemo(() => {
		const isBubbleTurn = (index: number) => Boolean(bubbleChatEnabled && botEraGroups[index]);
		const hasWaitingReports = (item: ConversationItem) => Boolean(
			workerUpdates &&
			(item.kind === "message" ? item.role === "user" : isSteer(item)) &&
			[...piggybackedUpdates(item), ...(batchedReports.under.get(item.id) ?? [])].some((update) => needsYouNow(workerUpdateIndex, update)),
		);
		const canJoinItem = (group: TimelineGroup, item: ConversationItem, direction: "above" | "below"): boolean => {
			if (workerUpdates && (workerUpdatesOf(item).length > 0 || Boolean(botReactionOf(item)))) return false;
			if (direction === "below" && hasWaitingReports(item)) return false;
			if (isClubbableHumanMessage(item, direction)) {
				if (!queuedInline && group.turnId && queued.has(group.turnId)) return false;
				if (item.turnId && queuedPromptActions?.get(item.turnId)?.waits) return false;
				if (item.turnId && messageEdit?.turnId === item.turnId) return false;
				if (direction === "below") {
					const login = group.turnId && group.outcome?.state === "failed" && group.outcome.failureCode === "auth_required"
						? loginLines?.get(group.turnId)
						: undefined;
					if (login?.align === "end") return false;
					if (item.turnId && canActivateBranch && branchPoints.has(item.turnId)) return false;
				}
				return true;
			}
			return direction === "above" ? isClubbableHumanSteerAbove(item) : isClubbableHumanSteer(item);
		};
		const edges = groups.map((group, index) => {
			if (isBubbleTurn(index) || group.folded || group.liveRowOf || group.items.length === 0) return undefined;
			const flowItems = turnFlowItems(group).filter(
				(item) => !isEmptyAssistantPlaceholder(item) && (endedSpawns.has(spawnedBy(item) ?? "") || !spawnedBy(item)),
			);
			if (flowItems.length === 0) return undefined;
			const first = flowItems[0]!;
			const last = flowItems[flowItems.length - 1]!;
			const leading = group.key !== findGapGroupKey && !group.responseSwitch && canJoinItem(group, first, "above") ? first : undefined;
			const hasFooterBelow = Boolean(
				group.outcome ||
				(group.live && !group.liveRowBelow) ||
				group.key === startupGroupKey ||
				group.plan ||
				group.switchPending ||
				flowItems.some((item) => item.kind === "activity" && item.detail?.event === "bot_reply") ||
				group.items.some((item) => spawnedWorker(item) !== undefined),
			);
			const trailing = !hasFooterBelow && canJoinItem(group, last, "below") ? last : undefined;
			return leading || trailing ? { leading, trailing } : undefined;
		});
		return groups.map((_group, index) => {
			if (index === 0) return false;
			const above = edges[index - 1]?.trailing;
			const current = edges[index]?.leading;
			return Boolean(above && current && canClubUserPair(above, current));
		});
	}, [batchedReports, botEraGroups, branchPoints, bubbleChatEnabled, canActivateBranch, endedSpawns, findGapGroupKey, groups, loginLines, messageEdit, queued, queuedInline, queuedPromptActions, startupGroupKey, workerUpdateIndex, workerUpdates]);
	const paddedRows = bubbleChatEnabled || plainJoinedAbove.some(Boolean);
	const turnGap = paddedRows ? 0 : CHAT_TURN_GAP;
	const groupKeysRef = useRef<string[]>([]);
	const groupKeys = useMemo(() => {
		const prev = groupKeysRef.current;
		if (prev.length === groups.length && prev.every((key, index) => key === groups[index]!.key)) return prev;
		const next = groups.map(groupKey);
		groupKeysRef.current = next;
		return next;
	}, [groups]);
	const virtualItemKey = useCallback((index: number) => groupKeys[index]!, [groupKeys]);
	const captureViewportResize = useCallback((instance: Virtualizer<HTMLDivElement, Element>) => {
		const node = instance.scrollElement;
		// Hidden (Settings over the page) is not a resize: keep the size it left with.
		if (!node || notRendered(node)) return;
		const previous = viewportSize.current;
		const next = { width: node.clientWidth, height: node.clientHeight };
		if (previous && (previous.width !== next.width || previous.height !== next.height) && !viewportResize.current) {
			// Anchor the row at the bottom of the view, by its bottom edge: the side
			// panels opening or closing reflow the text, and the line the reader was
			// last reading (by the composer) should stay put, not the top one. The
			// node already has its new height, so measure the bottom the reader saw
			// (a view that had no height yet had no bottom to keep: use the new one).
			const seenHeight = previous.height > 0 ? previous.height : next.height;
			const now = performance.now();
			const run = resizeRunAnchor.current;
			let anchor = run && now - run.at < RESIZE_RUN_MS ? run.anchor : undefined;
			if (!anchor) {
				const row = instance.getVirtualItemForOffset(bottomAnchorProbe(node.scrollTop, seenHeight));
				anchor = row ? { key: row.key, offset: bottomAnchorOffset(row.end, node.scrollTop, seenHeight) } : undefined;
			}
			if (pinnedRef.current) anchor = undefined;
			resizeRunAnchor.current = anchor ? { anchor, at: now } : undefined;
			viewportResize.current = { anchor };
		}
		viewportSize.current = next;
	}, []);
	const estimatedTurnHeight = collapseEmptyTurns ? CHAT_ESTIMATED_BUBBLE_TURN_HEIGHT : CHAT_ESTIMATED_TURN_HEIGHT;
	// A bot's open question holds the answers given so far in its card, so its turn stays mounted.
	const openQuestionId = useContext(BotQuestion)?.id;
	const virtualizer = useVirtualizer({
		// Scroll anchoring may notify during a layout effect; defer the React
		// update rather than attempting a synchronous flush inside that effect.
		useFlushSync: false,
		// Measure short histories too, so crossing the windowing threshold can
		// preserve the visible turn by key rather than restarting at the bottom.
		enabled: groups.length > 0,
		count: groups.length,
		getScrollElement: () => scroller.current,
		getItemKey: virtualItemKey,
		estimateSize: () => estimatedTurnHeight,
		onChange: (instance) => {
			followVirtualHeight.current();
			syncVirtualLayoutToDom.current(instance);
		},
		gap: turnGap,
		overscan: 4,
		scrollMargin: virtualScrollMargin,
		initialRect: { width: 768, height: CHAT_INITIAL_VIEWPORT_HEIGHT },
		initialOffset: () => virtualized
			? Math.max(0, groups.length * (estimatedTurnHeight + turnGap) - CHAT_INITIAL_VIEWPORT_HEIGHT)
			: 0,
		anchorTo: virtualized ? "end" : "start",
		// The virtualizer's distance-from-end excludes the trailing prompt spacer.
		// Disable end anchoring while unpinned so streamed output cannot mistake the
		// reader's position for the physical end of the scroll container.
		scrollEndThreshold: pinned ? 1 : -1,
		// Appends are followed by syncScrollLayout, which accounts for the
		// prompt spacer; the virtualizer's own follow would snap past both.
		followOnAppend: false,
		// Bootstrap unmeasurable panels until their real geometry is available.
		observeElementRect: (instance, callback) => observeElementRect(instance, (rect) => {
			// A hidden chat keeps the viewport it had; one never shown yet still bootstraps.
			if (instance.scrollElement && notRendered(instance.scrollElement) && viewportSize.current) return;
			captureViewportResize(instance);
			callback(rect.height ? rect : { width: rect.width, height: CHAT_INITIAL_VIEWPORT_HEIGHT });
		}),
		measureElement: (element, entry, instance) => {
			// Capture the old row positions before the first width remeasurement.
			captureViewportResize(instance);
			const index = Number(element.getAttribute("data-index"));
			// Hidden, every row reads 0 tall. Keep the size it had, so the chat comes back
			// at the height it left with instead of re-laying out from estimates.
			if (notRendered(element)) return instance.measurementsCache[index]?.size ?? CHAT_ESTIMATED_TURN_HEIGHT;
			const group = groups[index];
			if (group && !measuredVirtualGroups.current.has(group)) {
				measuredVirtualGroups.current.add(group);
				pendingVirtualLayout.current = true;
			}
			// The resize this measure leads to is applied synchronously, right after it.
			spacerTakes(pinnedRef.current && index >= lastHumanPromptIndex);
			// A bubbles chat can have a turn with nothing to draw (a routine's wake that only
			// started its hidden worker). It takes no room, not the estimate, and gives back
			// the gap that follows it, so the turns around it sit one gap apart.
			const drawsNothing = collapseEmptyTurns && element.childElementCount > 0 && element.textContent === "" && element.getBoundingClientRect().height - (parseFloat(getComputedStyle(element).paddingTop) || 0) <= 0;
			const size = drawsNothing ? -turnGap : (measureElement(element, entry, instance) || CHAT_ESTIMATED_TURN_HEIGHT) - tuckedBy(element);
			// Rows re-measure at the new width a frame after the viewport's last
			// resize, with no further resize to restore after them: one above the
			// anchored row would push it a line. Fresh from a resize run, a row that
			// changes size re-arms the run's anchor, restored once its new size lands.
			const run = resizeRunAnchor.current;
			if (
				run && !viewportResize.current && !pinnedRef.current &&
				performance.now() - run.at < RESIZE_RUN_MS &&
				size !== instance.measurementsCache[index]?.size
			) viewportResize.current = { anchor: run.anchor };
			// The restore lands with the next render, a frame later. Until then the
			// browser paints this row at its new size but its old place, so a row that
			// moves the anchor's bottom edge (the anchor itself, or with rows in flow,
			// one above it) would show a one-frame jump: hold that edge now.
			const anchor = viewportResize.current?.anchor;
			const node = instance.scrollElement;
			const before = instance.measurementsCache[index]?.size;
			if (anchor && node && !pinnedRef.current && before !== undefined && size !== before) {
				const anchorIndex = groups.findIndex((candidate) => candidate.key === anchor.key);
				if (index === anchorIndex || (!virtualized && anchorIndex >= 0 && index < anchorIndex)) {
					node.scrollTop += size - before;
					markWritten(node.scrollTop);
					lastScrollTop.current = node.scrollTop;
				}
			}
			return size;
		},
		scrollToFn: (offset, { adjustments = 0 }, instance) => {
			if (!instance.scrollElement) return;
			// A resize restores its anchor after the new row positions reach the DOM.
			if (viewportResize.current) return;
			if (adjustments !== 0 && !spacerTakesResize.current && virtualized && virtualContent.current) {
				const total = instance.getTotalSize();
				if (total > renderedVirtualHeight.current) {
					virtualContent.current.style.height = `${total}px`;
				}
			}
			// While our smooth glide is in flight, writing the virtualizer's offset would
			// abort it and land at a stale spot (its offset lags the animation). A plain
			// write re-aims the glide at the new end instead. A size change above the view
			// (adjustments) moves what is on screen, though: dropped, the reader sees the
			// chat jump and then ride back down, so the view moves by that much from where
			// the glide is now, and the glide goes on from there (shiftScroll). The next
			// scroll event re-syncs the virtualizer's offset.
			if (isFlying()) {
				if (adjustments !== 0 && !spacerTakesResize.current) {
					shiftScroll(adjustments);
					lastScrollTop.current = instance.scrollElement.scrollTop;
				} else reaim();
				return;
			}
			// Anchored to the end, the virtualizer moves the view by every change in the
			// latest prompt's turn: a fold opening or closing, a settled turn folding its
			// steps away. While the spacer under that prompt is open, the change is the
			// spacer's to take (syncStreamedGrowth sizes it, as without windowing), so
			// the view holds still instead of sliding the wrong way and snapping back.
			// The next scroll event re-syncs the virtualizer's offset.
			if (spacerTakesResize.current && adjustments !== 0) return;
			const nextScrollTop = adjustments !== 0 && instance.scrollOffset !== null
				? Math.max(0, instance.scrollElement.scrollTop + adjustments)
				: offset + adjustments;
			instance.scrollElement.scrollTop = nextScrollTop;
			// Anchoring writes are ours; they must never read as the reader leaving the end.
			markWritten(instance.scrollElement.scrollTop);
			lastScrollTop.current = instance.scrollElement.scrollTop;
		},
		rangeExtractor: (range) => {
			const indexes = defaultRangeExtractor(range);
			let added = false;
			const editing = messageEdit ? groups.findIndex((group) => turnEditing(group, messageEdit)) : -1;
			if (editing >= 0 && !indexes.includes(editing)) {
				indexes.push(editing);
				added = true;
			}
			if (pinned && groups.length > 0 && !indexes.includes(groups.length - 1)) {
				indexes.push(groups.length - 1);
				added = true;
			}
			const held = heldSourceId ? groups.findIndex((group) => group.items.some((item) => item.id === heldSourceId)) : -1;
			if (held >= 0 && !indexes.includes(held)) {
				indexes.push(held);
				added = true;
			}
			const asking = openQuestionId ? groups.findIndex((group) => group.items.some((item) => item.id === openQuestionId)) : -1;
			if (asking >= 0 && !indexes.includes(asking)) {
				indexes.push(asking);
				added = true;
			}
			return added ? indexes.sort((a, b) => a - b) : indexes;
		},
	});
	const migratingPadding = useRef(false);
	virtualizer.shouldAdjustScrollPositionOnItemSizeChange = virtualized
		? (item, _delta, instance) => {
			if (migratingPadding.current) return false;
			const scrollOffset = instance.scrollElement
				? instance.scrollElement.scrollTop
				: (instance.scrollOffset ?? 0) + instance.scrollAdjustments;
			if (!instance.itemSizeCache.has(item.key)) return item.start < scrollOffset;
			return item.end <= scrollOffset;
		}
		: () => false;
	const virtualRows = virtualizer.getVirtualItems();
	const virtualHeight = virtualizer.getTotalSize();
	const prevPaddedRows = useRef(paddedRows);
	useLayoutEffect(() => {
		if (prevPaddedRows.current === paddedRows) return;
		const delta = paddedRows ? CHAT_TURN_GAP : -CHAT_TURN_GAP;
		prevPaddedRows.current = paddedRows;
		migratingPadding.current = true;
		try {
			for (let index = 1; index < groupKeys.length; index += 1) {
				const cached = virtualizer.itemSizeCache.get(groupKeys[index]!);
				if (cached !== undefined) virtualizer.resizeItem(index, Math.max(0, cached + delta));
			}
		} finally {
			migratingPadding.current = false;
		}
		if (virtualContent.current) {
			for (const child of Array.from(virtualContent.current.children)) {
				if (child instanceof HTMLElement && child.hasAttribute("data-index")) {
					virtualizer.measureElement(child);
				}
			}
		}
	}, [groupKeys, paddedRows, virtualizer]);
	useEffect(() => {
		if (!findTarget) return;
		if (!find.open || !find.engaged || !find.active || occurrenceKey(find.active) !== occurrenceKey(findTarget)) {
			setFindTarget(undefined);
			return;
		}
		const index = groups.findIndex((group) => group.items.some((item) => item.id === findTarget.messageId));
		if (index < 0) return;
		const mounted = Array.from(scrollContent.current?.querySelectorAll<HTMLElement>("[data-find-message-id]") ?? [])
			.some((element) => element.dataset.findMessageId === findTarget.messageId);
		// The active highlight persists; mounting completes this one reveal request.
		if (mounted) { setFindTarget(undefined); return; }
		const keys = revealKeys(groups[index], (item) => item.id === findTarget.messageId);
		if (keys.some((key) => !activityDisclosureOverrides[key])) setActivityDisclosureOverrides((current) => ({ ...current, ...Object.fromEntries(keys.map((key) => [key, true])) }));
		if (virtualized) virtualizer.scrollToIndex(index, { align: "center" });
	}, [find.open, find.engaged, find.active, findTarget, groups, virtualRows, virtualized, virtualizer, activityDisclosureOverrides]);
	renderedVirtualHeight.current = virtualHeight;
	// Fork is offered on finished turns; the latest is marked because every
	// agent can fork it, while older turns need one that cuts its copy.
	const latestForkTurnId = useMemo(() => groups.flatMap(turnsIn).findLast(forkableGroup)?.turnId, [groups]);
	const { markers: scrollMarkers, current: currentMarker } = scrollbar;
	const markerTicks = useMemo(
		() => (minimapEnabled
			? scrollMarkers.map((marker, index) => {
								const distance =
									hoveredMarker === null
										? Number.POSITIVE_INFINITY
										: Math.abs(index - hoveredMarker);
								return (
									<span
										key={index}
										data-chat-scroll-marker=""
										data-scroll-target={marker.scrollTop}
										data-marker-index={index}
										// Releasing a press re-enters the hit box under the pointer: keep the pressed tick.
										onPointerEnter={() => setHoveredMarker((current) => current ?? index)}
										className="chat-scroll-marker-hit"
										style={{ top: marker.top }}
									>
										<span
											aria-hidden="true"
											className={cn(
												"chat-scroll-marker",
												index === currentMarker && "chat-scroll-marker-current",
												distance === 0 && "chat-scroll-marker-active",
												distance === 1 && "chat-scroll-marker-adjacent",
												distance === 2 && "chat-scroll-marker-near",
											)}
										/>
									</span>
								);
							})
			: null),
		[minimapEnabled, scrollMarkers, currentMarker, hoveredMarker],
	);
	const firstNewMessageId = useFirstNewMessageId(bubbleReplies, snapshot.sessionId, snapshot.latestSequence, timelineItems);
	const timelineStartTime = useContext(TimelineStartTime);
	// The time over timelineStart counts only while timelineStart shows (showTimelineStart, below).
	const stampedSince = timelineStart && (!hasOlder || timelineStartWithOlder) ? timelineStartTime : undefined;
	// Read from what the chat draws (a wake's prompt and reply are left out of its groups), and kept as one Set
	// while its members hold, so the row gaps and the stamped messages update only when a stamp comes or goes.
	const timeStamped = useStableSet(useMemo(() => (bubbleReplies ? timeStampedMessageIds(groups.flatMap((group) => group.items.filter(stampable)), stampedSince) : NO_TIME_STAMPS), [bubbleReplies, groups, stampedSince]));
	const timeStamps = useTimeStamps(timeStamped);
	const pendingMarker = useMemo(() => pendingV2MarkerId(snapshot), [snapshot]);
	const continuesTurn = useMemo(() => groups.map((_, index) => continuesTurnAbove(groups, index)), [groups]);
	const rowGapsAbove = useMemo(
		() => (paddedRows
			? groups.map((group, index) => {
				if (plainJoinedAbove[index]) return 4;
				const above = bubbleRowGapAbove(
					groups[index - 1],
					group,
					Boolean(bubbleChatEnabled && botEraGroups[index - 1]),
					Boolean(bubbleChatEnabled && botEraGroups[index]),
					timeStamped,
					draws,
				);
				return continuesTurn[index] && above === CHAT_TURN_GAP ? CHAT_ROW_GAP : above;
			})
			: undefined),
		[paddedRows, groups, plainJoinedAbove, bubbleChatEnabled, botEraGroups, timeStamped, continuesTurn, draws],
	);
	const renderedGroups = virtualized
		? virtualRows.map((row) => ({ group: groups[row.index]!, row, index: row.index }))
		: groups.map((group, index) => ({ group, row: undefined, index }));
	useEffect(() => {
		if (!annotationTarget) return;
		const activitySequence = annotationTarget.activitySequence;
		if (activitySequence !== undefined) {
			// A search match in a tool call or command: open the folds that hold its
			// row and mark the word there. Anything that fails falls back to the turn.
			const toTurn = () => setAnnotationTarget((current) => current && { ...current, activitySequence: undefined });
			const retry = () => setAnnotationTarget((current) => current && { ...current });
			const index = groups.findIndex((group) => group.items.some((item) => item.kind === "activity" && item.sequence === activitySequence));
			if (index < 0) {
				// Not loaded: one window around the row, rather than paging back
				// through everything newer than it.
				// A stream update while the window loads runs this again: wait for it, and
				// fall back to the turn only once it settled without the row.
				const request = annotationWindow.current;
				if (request?.sequence === activitySequence) return request.done ? toTurn() : undefined;
				const pending = { sequence: activitySequence, done: false };
				annotationWindow.current = pending;
				void showFindWindowAt(activitySequence).then(() => {
					pending.done = true;
					retry();
				});
				return;
			}
			const activity = groups[index]!.items.find((item) => item.kind === "activity" && item.sequence === activitySequence)!;
			setRevealedActivity(activity.id);
			// A child's step is drawn under its launch, not in its own turn: in the
			// Subagents panel when the chat has one, else inline under the launch's team.
			const members = groups.flatMap((group, outer) => turnsIn(group).map((turn) => ({ turn, outer })));
			const found = owningSubagent(members.map((each) => each.turn), activity.id);
			const owner = found && { ...found, groupIndex: members[found.groupIndex]!.outer };
			const inPanel = Boolean(owner && openSubagent);
			const holder = owner?.groupIndex ?? index;
			if (owner && inPanel) {
				if (openSubagentId !== owner.launchId) openSubagent!(owner.launchId);
			} else {
				const keys = revealKeys(groups[holder]!, (item) => item.id === (owner?.launchId ?? activity.id));
				if (owner) keys.push(owner.teamKey, `${owner.teamKey}:agent:${owner.launchId}`);
				if (keys.some((key) => !activityDisclosureOverrides[key])) {
					setActivityDisclosureOverrides((current) => ({ ...current, ...Object.fromEntries(keys.map((key) => [key, true])) }));
				}
			}
			// The panel's body exists only while its tab shows, so the row is looked for
			// again once revealing the tab mounts it.
			const rowRoot = inPanel ? subagentPanel?.container : scrollContent.current;
			const row = Array.from(rowRoot?.querySelectorAll<HTMLElement>("[data-chat-activity-id]") ?? [])
				.find((element) => element.dataset.chatActivityId === activity.id);
			const range = row ? annotationReferenceRange(row, annotationTarget) : undefined;
			// The row mounts once its folds open, and its output a moment later. Output
			// shows only its tail, so a word earlier in a long log marks the whole row.
			if (!row || !range) {
				if (!row && virtualized && !inPanel) virtualizer.scrollToIndex(holder, { align: "center" });
				if (annotationRetryCount.current++ >= (row ? 5 : 20)) {
					if (!row) return toTurn();
				} else {
					const retryTimer = window.setTimeout(retry, 80);
					return () => window.clearTimeout(retryTimer);
				}
			}
			const frame = requestAnimationFrame(() => {
				window.clearTimeout(annotationHighlightTimer.current);
				annotationHighlightCleanup.current?.();
				annotationHighlightCleanup.current = highlightChatAnnotation(row!, annotationTarget.text);
				const scrollerNode = scroller.current;
				const view = scrollerNode?.getBoundingClientRect();
				if (inPanel) {
					// The panel scrolls on its own, apart from the timeline.
					row!.scrollIntoView({ block: "center", behavior: "auto" });
				} else if (scrollerNode && view) {
					const delta = activityRevealScrollDelta((range ?? row!).getBoundingClientRect(), view, Boolean(range));
					if (delta !== 0) scrollerNode.scrollTo({ top: scrollerNode.scrollTop + delta, behavior: "auto" });
				}
				annotationHighlightTimer.current = window.setTimeout(() => {
					annotationHighlightCleanup.current?.();
					setRevealedActivity(undefined);
				}, 2200);
				setAnnotationTarget(undefined);
			});
			return () => cancelAnimationFrame(frame);
		}
		const index = groups.findIndex((group) => group.items.some((item) => item.id === annotationTarget.messageId));
		if (index < 0) {
			if (loadingOlder) return;
			if (hasOlder && onLoadOlder && annotationOlderRequestCursor.current !== sourceSnapshot.oldestSequence) {
				annotationOlderRequestCursor.current = sourceSnapshot.oldestSequence;
				onLoadOlder();
				return;
			}
			setAnnotationNavigationError("The referenced message is no longer available in this chat.");
			setAnnotationTarget(undefined);
			return;
		}
		const source = Array.from(scrollContent.current?.querySelectorAll<HTMLElement>("[data-chat-message-id], [data-chat-activity-id]") ?? [])
			.find((element) => (element.dataset.chatMessageId ?? element.dataset.chatActivityId) === annotationTarget.messageId);
		if (!source) {
			const keys = revealKeys(groups[index], (item) => item.id === annotationTarget.messageId);
			if (keys.some((key) => !activityDisclosureOverrides[key])) {
				setActivityDisclosureOverrides((current) => ({ ...current, ...Object.fromEntries(keys.map((key) => [key, true])) }));
			}
			if (virtualized) virtualizer.scrollToIndex(index, { align: "center" });
			if (annotationRetryCount.current++ >= 20) {
				setAnnotationNavigationError("The referenced message could not be brought into view.");
				setAnnotationTarget(undefined);
				return;
			}
			const retryTimer = window.setTimeout(() => {
				setAnnotationTarget((current) => current ? { ...current } : current);
			}, 80);
			return () => window.clearTimeout(retryTimer);
		}
		// Wait until the popover has closed/restored focus before scrolling.
		const frame = requestAnimationFrame(() => {
			window.clearTimeout(annotationHighlightTimer.current);
			annotationHighlightCleanup.current?.();
			annotationHighlightCleanup.current = highlightChatAnnotation(source, annotationTarget.text, annotationTarget.revision, annotationTarget.snapshot);
			const scrollerNode = scroller.current;
			const diagram = annotationDiagramBlock(source, annotationTarget);
			let range = annotationReferenceRange(source, annotationTarget);
			if (range && annotationRetryCount.current < 20 && revealFoldedRange(range)) {
				// The match was below a long message's fold, which is opening: measure
				// once it has rendered rather than center text the fold still clips.
				annotationRetryCount.current++;
				setAnnotationTarget((current) => current ? { ...current } : current);
				return;
			}
			if (diagram && scrollerNode) {
				const alignDiagram = () => {
					if (!diagram.isConnected) return;
					const rect = diagram.getBoundingClientRect();
					const viewport = scrollerNode.getBoundingClientRect();
					if (!rect.height || !viewport.height) return;
					const padding = 12;
					if (rect.top >= viewport.top + padding && rect.bottom <= viewport.bottom - padding) return;
					const delta = rect.height > viewport.height - padding * 2
						? rect.top - viewport.top - padding
						: rect.top + rect.height / 2 - (viewport.top + viewport.height / 2);
					scrollerNode.scrollTo({ top: scrollerNode.scrollTop + delta, behavior: "auto" });
				};
				alignDiagram();
				// Mermaid may replace its loading source with a differently sized SVG.
				// Follow that layout briefly, but stop immediately on user interaction.
				const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(alignDiagram);
				observer?.observe(diagram);
				observer?.observe(source);
				const stopFollowing = () => observer?.disconnect();
				const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
				const interactionTarget = scrollerNode.ownerDocument;
				for (const event of events) interactionTarget.addEventListener(event, stopFollowing, { passive: true });
				const clearHighlight = annotationHighlightCleanup.current;
				annotationHighlightCleanup.current = () => {
					stopFollowing();
					for (const event of events) interactionTarget.removeEventListener(event, stopFollowing);
					clearHighlight?.();
				};
			} else if (range && scrollerNode) {
				const rangeRect = range.getBoundingClientRect();
				const scrollerRect = scrollerNode.getBoundingClientRect();
				const padding = 12;
				const visible = rangeRect.top >= scrollerRect.top + padding && rangeRect.bottom <= scrollerRect.bottom - padding;
				if (!visible) {
					source.scrollIntoView({ behavior: "auto", block: "center" });
					// Re-read after the source jump; layout may have moved the selected
					// range before the final centering adjustment.
					range = annotationReferenceRange(source, annotationTarget);
					if (range) {
						const nextRect = range.getBoundingClientRect();
						const delta = nextRect.top + nextRect.height / 2 - (scrollerRect.top + scrollerRect.height / 2);
						scrollerNode.scrollTo({ top: scrollerNode.scrollTop + delta, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
					}
				}
			} else if (scrollerNode) {
				// The text is not an exact match for the rendered message (a search
				// snippet of raw Markdown, say): still bring the whole message into view.
				const sourceRect = source.getBoundingClientRect();
				const scrollerRect = scrollerNode.getBoundingClientRect();
				if (sourceRect.top < scrollerRect.top || sourceRect.bottom > scrollerRect.bottom) {
					source.scrollIntoView({ behavior: "auto", block: sourceRect.height > scrollerRect.height ? "start" : "center" });
				}
			}
			annotationHighlightTimer.current = window.setTimeout(() => annotationHighlightCleanup.current?.(), 2200);
			setAnnotationTarget(undefined);
		});
		return () => cancelAnimationFrame(frame);
	}, [annotationTarget, groups, hasOlder, loadingOlder, onLoadOlder, sourceSnapshot.oldestSequence, virtualized, virtualizer, virtualRows, activityDisclosureOverrides, showFindWindowAt, openSubagent, openSubagentId, subagentPanel?.container]);
	const showTimelineStart = Boolean(timelineStart) && (!hasOlder || Boolean(timelineStartWithOlder));
	// The prefix (timelineStart) sits above the virtual content: its coming or
	// going, and any change in its height (a bot's setup answers settling), move
	// where that content starts, so the margin is measured again for each.
	const timelineStartBox = useRef<HTMLDivElement | null>(null);
	useEffect(() => {
		const measure = () => {
			const node = scroller.current;
			const content = virtualized ? virtualContent.current
				: virtualContent.current?.querySelector<HTMLElement>('[data-index="0"]');
			// A hidden page (Settings over the chat) reads zero geometry: keep the last real margin.
			if (node && content && !notRendered(node)) {
				setVirtualScrollMargin(content.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop);
			}
		};
		measure();
		const box = timelineStartBox.current;
		if (!box || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(box);
		return () => observer.disconnect();
	}, [virtualized, hasOlder, showTimelineStart]);

	// Long transcripts use measured/estimated row positions for the full minimap,
	// including turns that are currently outside the mounted viewport.
	const anchorGeometry = useRef<{ height: number; width: number; tops: number[] } | null>(null);
	const contentMutations = useRef<MutationObserver | null>(null);

	const updateScrollbar = useCallback(() => {
		const node = scroller.current;
		const track = scrollTrack.current;
		if (!node || !track || notRendered(node)) return;

		const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
		const trackHeight = track.clientHeight;
		const fraction = maxScroll > 0 ? Math.min(1, Math.max(0, node.scrollTop / maxScroll)) : 0;
		if (contentMutations.current?.takeRecords().length) anchorGeometry.current = null;
		let geometry = anchorGeometry.current;
		if (virtualized || !geometry || geometry.height !== node.scrollHeight || geometry.width !== node.clientWidth) {
			const tops: number[] = [];
			if (virtualized) {
				groupsRef.current.forEach((group, index) => {
					const row = virtualizer.measurementsCache[index];
					if (!groupHasHumanPrompt(group) || !row) return;
					tops.push(row.start);
				});
			} else {
				const viewportRect = node.getBoundingClientRect();
				const anchors = Array.from(
					scrollContent.current?.querySelectorAll<HTMLElement>("[data-chat-scroll-anchor]") ?? [],
				);
				for (const anchor of anchors) {
					const rect = anchor.getBoundingClientRect();
					const top = rect.top - viewportRect.top + node.scrollTop;
					tops.push(top);
				}
			}
			geometry = { height: node.scrollHeight, width: node.clientWidth, tops };
			anchorGeometry.current = geometry;
		}
		const { tops } = geometry;
		// 8px is the existing 2px dash + 6px gap cadence.
		const markerGap = tops.length > 1 ? Math.min(8, (trackHeight - 12) / (tops.length - 1)) : 0;
		const markerStart = (trackHeight - markerGap * Math.max(0, tops.length - 1)) / 2;
		// A tick parks its prompt where the latest prompt rests, a band below the top.
		// Centering the whole turn landed mid-reply, or on the next prompt, for any
		// turn that was not about one viewport tall.
		const inset = promptTopInset(node.clientHeight);
		const markers = tops.map((contentY, index) => ({
			top: markerStart + index * markerGap,
			scrollTop: Math.min(maxScroll, Math.max(0, contentY - inset)),
		}));
		const atEnd = maxScroll - node.scrollTop <= 2;
		restingAtEnd.current = atEnd;
		const next = {
			percent: Math.round(fraction * 100),
			atEnd,
			markers,
			current: currentScrollMarker(tops, {
				scrollTop: node.scrollTop,
				viewportHeight: node.clientHeight,
				atEnd,
			}),
		};
		setScrollbar((current) => {
			const sameMarkers =
				current.markers.length === next.markers.length &&
				current.markers.every((marker, index) => {
					const candidate = next.markers[index];
					return (
						candidate !== undefined &&
						Math.abs(marker.top - candidate.top) < 0.5 &&
						Math.abs(marker.scrollTop - candidate.scrollTop) < 0.5
					);
				});
			if (
				sameMarkers &&
				current.atEnd === next.atEnd &&
				current.current === next.current &&
				current.percent === next.percent
			) return current;
			// The ticks keep their array while only the thumb moves, so they are not redrawn on every scroll frame.
			return sameMarkers ? { ...next, markers: current.markers } : next;
		});
	}, [virtualized, virtualizer]);

	/**
	 * Size the trailing spacer so scrolling to the bottom parks the latest human
	 * prompt below a band of prior chat — matching Cursor, where a little of the
	 * previous turn stays visible above the new prompt instead of flush to the top.
	 * Shrinks naturally as that reply grows.
	 */
	const syncPromptSpacer = useCallback(() => {
		const node = scroller.current;
		const pad = promptSpacer.current;
		if (!node || !pad || notRendered(node)) return;

		const anchors = scrollContent.current?.querySelectorAll<HTMLElement>(
			"[data-chat-scroll-anchor]",
		);
		const anchor = anchors && anchors.length > 0 ? anchors[anchors.length - 1] : null;
		const lastPromptIndex = lastPromptIndexRef.current;
		const virtualAnchor = virtualized && lastPromptIndex >= 0 ? virtualizer.measurementsCache[lastPromptIndex] : undefined;
		// A just-appended turn is measured in steps: the virtualizer learns its real height
		// before the DOM does, so for a moment the rendered content still carries the
		// 600px estimate. Sized from that, the spacer collapses to zero, the browser clamps
		// scrollTop to the shorter content, and the view jumps up and never comes back.
		// Wait for the DOM to catch up; the resize that follows re-runs this.
		if (virtualized && renderedVirtualHeight.current !== virtualizer.getTotalSize()) return;
		// A bubbles chat adds a message under the last one, as a messaging app does.
		const padHeight = pad.offsetHeight;
		const joinedId = hideWakeTurns ? groupsRef.current[lastPromptIndex]?.items.findLast(isHumanSteer)?.id : undefined;
		const joined = joinedId ? scrollContent.current?.querySelector<HTMLElement>(`[data-chat-focus-id="${CSS.escape(joinedId)}"]`) : undefined;
		const nextHeight = !followsBubbles && (joined || virtualAnchor || anchor)
			? promptSpacerHeight({
					viewportHeight: node.clientHeight,
					contentHeightWithoutSpacer: node.scrollHeight - padHeight,
					anchorOffset:
						(joined ? undefined : virtualAnchor?.start) ?? ((joined ?? anchor)!.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop),
					topInset: promptTopInset(node.clientHeight),
				})
			: 0;
		const nextStyle = `${nextHeight}px`;
		if (Math.abs(padHeight - nextHeight) > 0.5 && pad.style.height !== nextStyle) {
			pad.style.height = nextStyle;
		}
	}, [virtualized, virtualizer, followsBubbles, hideWakeTurns]);

	// Opening a chat lands at the end instantly. Long histories measure their rows
	// over the first frames (and may arrive in more than one snapshot), so keep
	// snapping briefly after the first real layout instead of animating across them.
	const followOrSnapToEnd = useCallback((node: HTMLElement, fromLayout = false) => {
		// While reading back, even a fully measured window can still exclude the new row.
		const instant = followsBubbles || endRequest.current === "instant";
		if (instant && virtualized && (
			virtualizer.getVirtualItems().at(-1)?.index !== groupCountRef.current - 1 ||
			renderedVirtualHeight.current !== virtualizer.getTotalSize() ||
			virtualizer.getVirtualItems().some((row) => !virtualizer.itemSizeCache.has(row.key))
		)) return;
		if (endRequest.current && (fromLayout || instant)) {
			scrollToEnd(endRequest.current);
			endRequest.current = null;
			return;
		}
		if (viewportResize.current && (endRequest.current || isFlying())) {
			reaim();
			return;
		}
		// The same goes for rows the reader did not watch arrive (a catch-up after they
		// return, or anything landing while the window is hidden, where a glide would
		// only start once they are back), and for the moments after the window is seen
		// again while rows that landed hidden measure.
		const now = performance.now();
		const hidden = pageHidden();
		const opening = !initialLayoutDone.current || now - initialLayoutAt.current < INITIAL_SNAP_MS;
		if (viewportResize.current || opening || now - entranceGate.catchUpAt < INITIAL_SNAP_MS || hidden) {
			if (!viewportResize.current && !opening && isFlying()) {
				// Only Jump to latest stays in flight when the window is visible.
				if (!hidden && isGliding()) {
					reaim();
					return;
				}
				cancelScrollFollow();
			}
			if (viewportResize.current) cancelScrollFollow();
			node.scrollTop = node.scrollHeight;
			markWritten(node.scrollTop);
			return;
		}
		followEnd();
	}, [followEnd, scrollToEnd, markWritten, cancelScrollFollow, isFlying, isGliding, reaim, followsBubbles, virtualized, virtualizer]);

	const syncScrollLayout = useCallback(() => {
		if (scroller.current && notRendered(scroller.current)) {
			hiddenAway.current = true;
			return;
		}
		anchorGeometry.current = null;
		laidOutKey.current = layoutKey.current;
		syncPromptSpacer();
		const node = scroller.current;
		const relatched = skipRelatchFollow.current;
		skipRelatchFollow.current = false;
		const reading = pendingReading.current;
		if (reading && node && groupCountRef.current > 0 && !initialLayoutDone.current) {
			pendingReading.current = undefined;
			const row = virtualizer.measurementsCache.find((candidate) => candidate.key === reading.key);
			if (row) {
				// Disclosures reopen collapsed, so the turn may be shorter than when the reader
				// left it; never land past its end, in a later turn.
				node.scrollTop = Math.min(row.start - reading.offset, Math.max(row.start, row.end - node.clientHeight));
				markWritten(node.scrollTop);
				lastScrollTop.current = node.scrollTop;
			} else {
				setPinnedNow(true);
			}
		}
		if (node && pinnedRef.current && !(relatched && !endRequest.current)) {
			followOrSnapToEnd(node, true);
		}
		if (groupCountRef.current > 0 && !initialLayoutDone.current) {
			initialLayoutDone.current = true;
			initialLayoutAt.current = performance.now();
		}
		updateScrollbar();
	}, [syncPromptSpacer, updateScrollbar, followOrSnapToEnd, virtualizer, markWritten, setPinnedNow]);

	const restoreViewportResize = useCallback(() => {
		const resize = viewportResize.current;
		const node = scroller.current;
		if (!resize || !node || (virtualized && renderedVirtualHeight.current !== virtualizer.getTotalSize())) return;
		syncPromptSpacer();
		if (pinnedRef.current) followOrSnapToEnd(node);
		else if (resize.anchor) {
			const anchor = resize.anchor;
			const row = virtualizer.measurementsCache.find((candidate) => candidate.key === anchor.key);
			if (row) node.scrollTop = scrollTopForBottomAnchor(row.end, anchor.offset, node.clientHeight);
		}
		markWritten(node.scrollTop);
		lastScrollTop.current = node.scrollTop;
		viewportResize.current = undefined;
		updateScrollbar();
	}, [virtualized, virtualizer, syncPromptSpacer, followOrSnapToEnd, markWritten, updateScrollbar]);

	// The composer's floating boxes resized: a reader at the end snaps now, unless new rows in this commit bring their own follow.
	// So does one at the end without the follow (a fold there released it), or the boxes grow over the last rows.
	useLayoutEffect(() => {
		if (!composerReserveRef) return;
		composerReserveRef.current = () => {
			const node = scroller.current;
			if (!node || !initialLayoutDone.current || viewportResize.current || laidOutKey.current !== layoutKey.current || notRendered(node)) return;
			if (!pinnedRef.current) {
				if (!restingAtEnd.current) return;
				node.scrollTop = node.scrollHeight;
				markWritten(node.scrollTop);
				lastScrollTop.current = node.scrollTop;
				updateScrollbar();
				return;
			}
			viewportResize.current = {};
			restoreViewportResize();
		};
		return () => { composerReserveRef.current = null; };
	}, [composerReserveRef, restoreViewportResize, markWritten, updateScrollbar]);

	// Streamed text grows the content without a new sequence. While following, let
	// the reply fill the prompt spacer first (the view holds still), then follow the
	// end smoothly once the reply is taller than the viewport.
	const syncStreamedGrowth = useCallback(() => {
		if (!pinnedRef.current || !initialLayoutDone.current) return;
		const node = scroller.current;
		if (node && notRendered(node)) return;
		anchorGeometry.current = null;
		// Something at the end shrank on its own (a finished plan folding away). The
		// browser has already clamped scrollTop by the time this observer runs, before
		// the spacer could grow back, so put the view back now, before paint, instead
		// of gliding back from the clamped spot. Without a spacer the clamp is already
		// the end and this writes nothing.
		const clampedFrom = node && node.scrollTop < lastScrollTop.current - 1 ? lastScrollTop.current : undefined;
		syncPromptSpacer();
		if (node && clampedFrom !== undefined) {
			node.scrollTop = Math.min(clampedFrom, Math.max(0, node.scrollHeight - node.clientHeight));
			markWritten(node.scrollTop);
			lastScrollTop.current = node.scrollTop;
		}
		if (node) followOrSnapToEnd(node);
		updateScrollbar();
	}, [syncPromptSpacer, followOrSnapToEnd, updateScrollbar, markWritten]);

	// A windowed chat learns a turn's new height (a fold opening or closing) a frame
	// before React draws it, and the spacer waits for the two to agree. Near the end,
	// a shrink then clamps the view to the stale height on every frame of the fold's
	// animation and snaps it back once the animation ends. Take the new height now and
	// size the spacer against it, as an unwindowed chat already does: following the
	// end, always; reading back, only when the shrink would otherwise clamp the view.
	followVirtualHeight.current = () => {
		const node = scroller.current;
		const content = virtualContent.current;
		if (!virtualized || !node || !content || viewportResize.current || !initialLayoutDone.current || notRendered(node)) return;
		const total = virtualizer.getTotalSize();
		const shrink = renderedVirtualHeight.current - total;
		if (shrink === 0) return;
		const following = pinnedRef.current;
		if (!following && (shrink < 0 || node.scrollTop + node.clientHeight <= node.scrollHeight - shrink)) return;
		const top = node.scrollTop;
		content.style.height = `${total}px`;
		renderedVirtualHeight.current = total;
		if (following) {
			// A new turn measures before its send layout effect can snap to it.
			if (laidOutKey.current === layoutKey.current) syncStreamedGrowth();
			return;
		}
		syncPromptSpacer();
		node.scrollTop = Math.min(top, Math.max(0, node.scrollHeight - node.clientHeight));
		markWritten(node.scrollTop);
		lastScrollTop.current = node.scrollTop;
	};
	syncVirtualLayoutToDom.current = (instance) => {
		const content = virtualContent.current;
		const node = scroller.current;
		if (!virtualized || !content || viewportResize.current || (node && notRendered(node))) return;
		const total = instance.getTotalSize();
		if (content.style.height !== `${total}px`) content.style.height = `${total}px`;
		renderedVirtualHeight.current = total;
		for (const item of instance.getVirtualItems()) {
			const element = instance.elementsCache.get(item.key);
			if (element instanceof HTMLElement) {
				const nextTransform = `translateY(${item.start - virtualScrollMargin}px)`;
				if (element.style.transform !== nextTransform) element.style.transform = nextTransform;
			}
		}
	};

	// Keeps a settled turn's row still under a reader who scrolled up, while its rows
	// re-measure (a reply leaving its streaming render, code highlighting landing).
	const settleHold = useRef<{ observer: ResizeObserver; timer: number } | undefined>(undefined);
	// How far the history anchor moved the view in the commit running now (see captureHistoryAnchor).
	const historyShift = useRef(0);
	const releaseSettleHold = useCallback(() => {
		const hold = settleHold.current;
		if (!hold) return;
		hold.observer.disconnect();
		window.clearTimeout(hold.timer);
		settleHold.current = undefined;
	}, []);
	useEffect(() => releaseSettleHold, [releaseSettleHold]);
	// A settling turn folds all of its steps under "Worked for" in one commit, so
	// everything under them (the reply, its action row) moves up by their height at
	// once, and the turn shrinks before the prompt spacer can grow back to take it.
	// Left alone, the browser or the virtualizer pulls the view up and the follow
	// glides it back down: the whole chat dips and returns. So note where the turn's
	// rows were on screen just before the fold...
	const captureSettle = useCallback((key: string): SettleAnchor | undefined => {
		const node = scroller.current;
		if (!node || !initialLayoutDone.current || notRendered(node)) return undefined;
		const settled = groups.find((group) => group.key === key && !group.live);
		const folded = !settled;
		if (folded && !(pinnedRef.current && groups.some((group) => group.folded?.members.some((member) => member.key === key)))) return undefined;
		const wrapper = Array.from(virtualContent.current?.children ?? [])
			.find((child) => (child as HTMLElement).dataset.chatTurn === key);
		const turn = wrapper?.firstElementChild as HTMLElement | null | undefined;
		if (!turn) return undefined;
		const following = pinnedRef.current;
		if (folded) return { turn, rows: [], tops: [], scrollTop: node.scrollTop, following, index: -1, offset: 0 };
		const { top, bottom } = node.getBoundingClientRect();
		const rows = Array.from(turn.children) as HTMLElement[];
		const rects = rows.map((row) => row.getBoundingClientRect());
		const index = following ? -1 : rects.findIndex((rect) => rect.bottom > top);
		// A reader who sees none of the turn has nothing to hold: below it, no row reaches
		// their view; above it, the first row starts past the view's bottom edge.
		if (!following && (index < 0 || rects[index]!.top >= bottom)) return undefined;
		return {
			turn,
			rows,
			tops: rects.map((rect) => rect.top),
			scrollTop: node.scrollTop,
			following,
			index,
			offset: index >= 0 ? rects[index]!.top - top : 0,
			splitBySteer: Boolean(settled?.splitBySteer),
		};
	}, [groups]);
	// ...and put the view back right after, before paint. A reader following the end
	// stays where they were: only a shrink the spacer cannot take moves the view, and
	// that lands on the end. For a reader who scrolled up, a row still in the turn
	// (the prompt, a steer, the reply) holds its place; a step that folded away hands
	// its place to "Worked for", which lands at the top of the view with the reply
	// under it. A turn that began lower in the view keeps its top where it was
	// instead: the reader is still on what came before it. Then every row that still
	// moved slides there from where it was.
	const restoreSettle = useCallback((settle: SettleAnchor) => {
		const node = scroller.current;
		if (!node) return;
		const { turn, rows, index, offset } = settle;
		// The live row popLayout lifted out of the flow still props the scroll height up
		// where it was, so leave it out while the spacer and the view are worked out.
		const liveRows = rows.filter((row) => row.isConnected && row.hasAttribute("data-turn-live-row"));
		for (const row of liveRows) row.style.display = "none";
		// A windowed list learns the turn's new height on its next measure, a frame
		// later, and only then shrinks; take it now, so the end is final before paint.
		const wrapper = turn.parentElement;
		const virtualIndex = Number(wrapper?.dataset.index);
		if (virtualized && wrapper?.isConnected && Number.isInteger(virtualIndex)) {
			spacerTakes(settle.following);
			virtualizer.resizeItem(virtualIndex, Math.round(wrapper.getBoundingClientRect().height) - tuckedBy(wrapper));
			// A row the same commit added (a message that split the turn) still stands at
			// the estimate; measure it too, or the end below lands past the real one and
			// the view drops back when the row is measured a frame later.
			for (const row of Array.from(virtualContent.current?.children ?? []) as HTMLElement[]) {
				const at = Number(row.dataset.index);
				if (!Number.isInteger(at) || at === virtualIndex || virtualizer.itemSizeCache.has(virtualItemKey(at))) continue;
				virtualizer.resizeItem(at, Math.round(row.getBoundingClientRect().height) - tuckedBy(row));
			}
			const total = virtualizer.getTotalSize();
			if (virtualContent.current) virtualContent.current.style.height = `${total}px`;
			renderedVirtualHeight.current = total;
		}
		// The fold changed what the end can reach, so size the spacer before moving.
		syncPromptSpacer();
		let held: Element | undefined;
		if (settle.following) {
			const end = Math.max(0, node.scrollHeight - node.clientHeight);
			const readerHeld = performance.now() - readerIntentAt.current < READER_INTENT_HOLD_MS;
			// When the turn grew past what the prompt spacer can absorb (a long reply
			// that already scrolled the view), advance scrollTop to the new end before
			// paint instead of leaving it short for followEnd to glide against the FLIP
			// slide. Honor an active reader-intent hold (upward wheel/key/touch before
			// its scroll event clears pinnedRef) so settling never pulls the reader back.
			if (!readerHeld) cancelScrollFollow();
			const top = readerHeld ? Math.min(settle.scrollTop + historyShift.current, end) : end;
			if (Math.abs(node.scrollTop - top) >= 0.5) node.scrollTop = top;
			markWritten(node.scrollTop);
			lastScrollTop.current = node.scrollTop;
		} else {
			const anchor = rows[index]!;
			const kept = anchor.isConnected && !anchor.hasAttribute("data-turn-live-row");
			const target = kept
				? anchor
				: Array.from(turn.children).find((child) => child.hasAttribute("data-turn-worked"))
					?? rows.slice(index + 1).find((row) => row.isConnected);
			if (target) {
				held = target;
				const landing = kept || (index === 0 && offset > 0) ? offset : 0;
				const place = () => {
					const delta = target.getBoundingClientRect().top - node.getBoundingClientRect().top - landing;
					if (Math.abs(delta) < 0.5) return;
					node.scrollTop += delta;
					markWritten(node.scrollTop);
					lastScrollTop.current = node.scrollTop;
				};
				place();
				// The log has no scroll anchoring of its own: re-place the row after each
				// layout step while the turn re-measures, or until the reader scrolls.
				releaseSettleHold();
				if (typeof ResizeObserver !== "undefined") {
					const observer = new ResizeObserver(place);
					observer.observe(turn);
					settleHold.current = { observer, timer: window.setTimeout(releaseSettleHold, SETTLE_HOLD_MS) };
				}
			}
		}
		for (const row of liveRows) row.style.display = "";
		updateScrollbar();
		// A hidden window would hold the slide until the reader returns, then play it.
		// A turn that settled while the reader was away (a cached copy caught up as the
		// chat opens, or rows landing just after it was shown again) was never on screen
		// as live: it lands in place, as history does, with nothing sliding into it.
		if (settle.splitBySteer || reducedMotionRef.current || pageHidden() || isChatQuiet(entranceGate) || typeof Element.prototype.animate !== "function") return;
		rows.forEach((row, at) => {
			// The row the hold keeps in place is measured on every re-place, so it must not move.
			if (row === held || !row.isConnected || row.parentElement !== turn) return;
			const delta = settle.tops[at]! - row.getBoundingClientRect().top;
			if (Math.abs(delta) < 1) return;
			const from = `translateY(${delta}px)`;
			// The live row is already out of the flow, fading where it was; if the view
			// moved under it, it stays put on screen (and inside the scroll height) while
			// it goes.
			if (row.hasAttribute("data-turn-live-row")) {
				row.animate([{ transform: from }, { transform: from }], { duration: SETTLE_SLIDE_MS, fill: "forwards" });
				return;
			}
			row.animate([{ transform: from }, { transform: "none" }], { duration: SETTLE_SLIDE_MS, easing: SETTLE_EASE });
		});
	}, [virtualized, virtualizer, virtualItemKey, spacerTakes, syncPromptSpacer, cancelScrollFollow, markWritten, updateScrollbar, releaseSettleHold, entranceGate]);

	// Rows above the view come and go: an older page loads in, or a reload re-reads the
	// chat's pages from its new newest row and drops the oldest ones (every send does
	// this). The log has no scroll anchoring of its own (it is off for the prompt
	// spacer), so whatever was added or dropped above would move the rows on screen:
	// the reader would see some earlier part of the chat, then ride back down to the
	// end. So hold the first rows they can see where they were. Several are noted, as
	// a reload can re-key the first one (a turn whose prompt it dropped).
	const captureHistoryAnchor = useCallback((): HistoryAnchor | undefined => {
		const node = scroller.current;
		const content = virtualContent.current;
		if (!node || !content || !initialLayoutDone.current || pendingReading.current) return undefined;
		const top = node.getBoundingClientRect().top;
		const rows: HistoryAnchor["rows"] = [];
		for (const child of Array.from(content.children) as HTMLElement[]) {
			const key = child.dataset.chatTurn;
			if (!key) continue;
			const rect = child.getBoundingClientRect();
			// Above the view. A hidden chat measures zero everywhere and notes nothing.
			if (rect.top + rect.height <= top) continue;
			rows.push({ key, offset: rect.top - top });
			if (rows.length === HISTORY_ANCHOR_ROWS) break;
		}
		return rows.length > 0 ? { scrollTop: node.scrollTop, rows } : undefined;
	}, []);
	const restoreHistoryAnchor = useCallback((anchor: HistoryAnchor) => {
		const node = scroller.current;
		const content = virtualContent.current;
		if (!node || !content) return;
		const elements = new Map((Array.from(content.children) as HTMLElement[]).map((child) => [child.dataset.chatTurn, child]));
		const row = anchor.rows.find((candidate) => elements.has(candidate.key));
		if (!row) return;
		// Reading layout clamps scrollTop first when rows dropped above shrank the log.
		const delta = elements.get(row.key)!.getBoundingClientRect().top - node.getBoundingClientRect().top - row.offset;
		// Moves a glide in flight along with the view, so it carries on from here.
		if (Math.abs(delta) >= 0.5) shiftScroll(delta);
		// The whole move since before the commit, clamp included: the settle restore
		// adds it to the position it noted then.
		const moved = node.scrollTop - anchor.scrollTop;
		if (Math.abs(moved) < 0.5) return;
		historyShift.current = moved;
		queueMicrotask(() => { historyShift.current = 0; });
		lastScrollTop.current = node.scrollTop;
		updateScrollbar();
	}, [shiftScroll, updateScrollbar]);

	// A disclosure animation changes the content box but is not new conversation
	// content. Re-measure it without re-pinning the viewport to the bottom; doing
	// that during a height animation makes the whole chat jump under the reader.
	const syncScrollMetrics = useCallback(() => {
		anchorGeometry.current = null;
		// UI-only disclosure resizes must not rewrite the trailing spacer. Doing so
		// every animation frame changes the scroll range and causes a small jerk when
		// a panel collapses near the bottom of the viewport.
		updateScrollbar();
	}, [updateScrollbar]);

	useLayoutEffect(() => {
		if (endRequest.current === "instant") syncScrollLayout();
	}, [composerSends, localEchos, sentMessageIds, syncScrollLayout]);
	useEffect(() => {
		syncScrollLayout();
	}, [pinned, snapshot.latestSequence, groups.length, messageEdit?.turnId, syncScrollLayout]);
	// The window is seen again: the reader starts watching from now. What landed
	// while it was hidden is history, so a glide queued then (it cannot play without
	// frames) is dropped, a reader at the end stays at the end, and the rows that
	// landed hidden measure in place instead of being chased down the log.
	// Read through a ref so streamed chunks (new layout callbacks) never re-register it.
	const onPageShown = useRef(() => {});
	onPageShown.current = () => {
		entranceGate.watchingSince = entranceGate.returnedAt = Date.now();
		entranceGate.catchUpAt = performance.now();
		if (isFlying()) cancelScrollFollow();
		const node = scroller.current;
		// Still hidden under Settings: the resize that shows it runs this again.
		if (!node || notRendered(node)) return;
		// Opened while hidden: this is its first layout, which lands at the end.
		if (!initialLayoutDone.current) {
			syncScrollLayout();
			return;
		}
		if (pinnedRef.current) {
			syncPromptSpacer();
			followOrSnapToEnd(node);
		}
		updateScrollbar();
	};
	useEffect(() => {
		const onVisibilityChange = () => {
			if (!pageHidden()) onPageShown.current();
		};
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => document.removeEventListener("visibilitychange", onVisibilityChange);
	}, []);
	useLayoutEffect(() => {
		restoreViewportResize();
	}, [virtualHeight, restoreViewportResize]);
	useEffect(() => {
		if (!virtualized || viewportResize.current) return;
		// Wait for measured sizes to reach the DOM before following new content.
		// Resizing an already measured group only refreshes scroll metrics.
		if (pendingVirtualLayout.current && virtualHeight === virtualizer.getTotalSize()) {
			pendingVirtualLayout.current = false;
			syncScrollLayout();
		} else syncScrollMetrics();
	}, [virtualized, virtualHeight, virtualizer, syncScrollLayout, syncScrollMetrics]);

	useEffect(() => {
		const content = scrollContent.current;
		const mutations = new MutationObserver(() => { anchorGeometry.current = null; });
		if (content) mutations.observe(content, {
			subtree: true, childList: true, attributes: true,
			attributeFilter: ["hidden", "open", "data-chat-scroll-anchor"],
		});
		contentMutations.current = mutations;
		return () => {
			mutations.disconnect();
			contentMutations.current = null;
			anchorGeometry.current = null;
		};
	}, []);

	// Read through a ref so a streamed chunk (new `groups` identity) does not tear
	// down and re-arm the observer, which would re-run a full layout per chunk.
	const onContentResize = useRef(syncScrollMetrics);
	onContentResize.current = () => {
		if (viewportResize.current) {
			restoreViewportResize();
			return;
		}
		if (pinnedRef.current) syncStreamedGrowth();
		else syncScrollMetrics();
	};
	// A history too short to scroll never produces the scroll that loads older
	// pages, so keep loading them until the chat fills the view or runs out. Once
	// per page: a page that failed or added nothing is not asked for again here;
	// an upward wheel at the top and the button above the first turn still ask.
	const olderPages = useRef({ hasOlder, loadingOlder, onLoadOlder });
	olderPages.current = { hasOlder, loadingOlder, onLoadOlder };
	// The oldest loaded row: an older page moves it (or oldestSequence when a page
	// held only hidden items), while live rows and turns do not.
	const oldestRow = `${groups[0]?.key ?? ""}:${groups[0]?.items[0]?.id ?? ""}:${snapshot.oldestSequence}`;
	const oldestRowRef = useRef(oldestRow);
	oldestRowRef.current = oldestRow;
	const fillRequestedFor = useRef<string | undefined>(undefined);
	const loadOlderToFill = useCallback(() => {
		const node = scroller.current;
		const { hasOlder, loadingOlder, onLoadOlder } = olderPages.current;
		// A hidden chat measures zero: it fills once it is shown.
		if (!node || !hasOlder || loadingOlder || !onLoadOlder || node.clientHeight === 0) return;
		// Within 2px, an upward scroll cannot register as one (see onScroll).
		if (node.scrollHeight - node.clientHeight > 2) return;
		if (fillRequestedFor.current === oldestRowRef.current) return;
		fillRequestedFor.current = oldestRowRef.current;
		onLoadOlder();
	}, []);
	useEffect(() => loadOlderToFill(), [loadOlderToFill, oldestRow, hasOlder, loadingOlder]);

	useEffect(() => {
		// Setting up means this chat runs effects: a hidden <Activity> (a kept session)
		// runs none, and showing it runs this again, laid out. Only a chat still under
		// Settings is away, and syncScrollLayout marks it so again.
		hiddenAway.current = false;
		syncScrollLayout();
		if (typeof ResizeObserver === "undefined") return;
		const runResize = () => {
			const node = scroller.current;
			if (node && (node.clientHeight === 0 || node.clientWidth === 0) && notRendered(node)) {
				hiddenAway.current = true;
				return;
			}
			// Shown again. Observers report before paint, so the chat is put back here,
			// in the frame it reappears: what it had stays where the browser restored it,
			// and what landed while it was hidden is history (as for a hidden window),
			// with a reader at the end snapped to the new end rather than gliding there.
			if (hiddenAway.current) {
				hiddenAway.current = false;
				onPageShown.current();
			}
			captureViewportResize(virtualizer);
			onContentResize.current();
			loadOlderToFill();
		};
		const observer = new ResizeObserver(runResize);
		if (scroller.current) observer.observe(scroller.current);
		if (scrollContent.current) observer.observe(scrollContent.current, { box: "border-box" });
		return () => {
			observer.disconnect();
		};
	}, [groups.length, captureViewportResize, virtualizer, loadOlderToFill]);

	// Opening a mention lands on its message, before the first paint when the
	// message is already here (the cache its arrival filled), and tints it for
	// a moment (lib/chat-flash.ts). The view stops following the end there; it follows again once
	// the reader scrolls back down. Each request key lands once; one the history
	// can't reach (gone, or past the pages it reads) opens the chat as usual.
	const focusRequest = useRef<{ key: string | number; landed: boolean; tries: number; olderAt?: string; olderAskedAt?: number; olderLoading?: boolean }>(undefined);
	const [focusRetry, setFocusRetry] = useState(0);
	useLayoutEffect(() => {
		if (!focusMessage) return undefined;
		if (focusRequest.current?.key !== focusMessage.key) focusRequest.current = { key: focusMessage.key, landed: false, tries: 0 };
		const request = focusRequest.current;
		if (request.landed) return undefined;
		const done = () => {
			request.landed = true;
			onFocusMessageDone?.(focusMessage.key);
		};
		const index = groups.findIndex((group) => group.items.some((item) => item.id === focusMessage.messageId));
		if (index < 0) {
			if (timelineHistoryPending) return undefined;
			if (loadingOlder) {
				request.olderLoading = true;
				return undefined;
			}
			if (hasOlder && onLoadOlder) {
				// Once per oldest row: an older page can add rows to a turn already
				// shown (the group count stays), and one that added nothing ends it.
				if (request.olderAt !== oldestRow) {
					request.olderAt = oldestRow;
					request.olderLoading = false;
					request.olderAskedAt = Date.now();
					onLoadOlder();
					return undefined;
				}
				// A render before the asked page starts loading is no answer: wait a
				// moment for the load, then open the chat as usual.
				if (!request.olderLoading && Date.now() - (request.olderAskedAt ?? 0) < FOCUS_OLDER_WAIT_MS) {
					const timer = window.setTimeout(() => setFocusRetry((value) => value + 1), 50);
					return () => window.clearTimeout(timer);
				}
			}
			done();
			return undefined;
		}
		const node = scroller.current;
		const source = Array.from(scrollContent.current?.querySelectorAll<HTMLElement>("[data-chat-focus-id]") ?? [])
			.find((element) => element.dataset.chatFocusId === focusMessage.messageId);
		if (!source || !node) {
			// A message inside a closed "Worked for" (or a folded turn) opens it first.
			const keys = revealKeys(groups[index]!, (item) => item.id === focusMessage.messageId);
			if (keys.some((key) => !activityDisclosureOverrides[key])) {
				setActivityDisclosureOverrides((current) => ({ ...current, ...Object.fromEntries(keys.map((key) => [key, true])) }));
			}
			if (virtualized) virtualizer.scrollToIndex(index, { align: "center" });
			if (request.tries++ >= 20) {
				done();
				return undefined;
			}
			const timer = window.setTimeout(() => setFocusRetry((value) => value + 1), 50);
			return () => window.clearTimeout(timer);
		}
		pendingReading.current = undefined;
		releaseFollow();
		// A relatch armed by an earlier nudge would pull the view off the message it landed on.
		window.clearTimeout(relatchTimer.current);
		relatchTimer.current = undefined;
		const sourceRect = source.getBoundingClientRect();
		const viewport = node.getBoundingClientRect();
		const inset = sourceRect.height > viewport.height - 24 ? 12 : (viewport.height - sourceRect.height) / 2;
		node.scrollTop = Math.max(0, node.scrollTop + sourceRect.top - viewport.top - inset);
		markWritten(node.scrollTop);
		lastScrollTop.current = node.scrollTop;
		// A jump is the reader moving: the next resize anchors at the message, not
		// before it, and a restore still pending must not pull them back.
		resizeRunAnchor.current = undefined;
		viewportResize.current = undefined;
		flashChatMessage(source);
		done();
		return undefined;
	}, [activityDisclosureOverrides, focusMessage, focusRetry, groups, hasOlder, loadingOlder, oldestRow, onFocusMessageDone, onLoadOlder, releaseFollow, markWritten, timelineHistoryPending, virtualRows, virtualized, virtualizer]);
	useEffect(() => clearChatFlash, []);

	// The pause-then-resume for a reader who only nudged up a little: armed by their
	// scroll, re-armed by each further scroll, dropped once they go past the band or
	// open something to read. Only the reader's own scrolling arms it, so streamed
	// growth while unpinned (which moves nothing) never does.
	const relatchTimer = useRef<number | undefined>(undefined);
	// A windowed tick click re-aims each frame until its row stops moving; any newer
	// navigation drops it.
	const markerReaim = useRef<number | undefined>(undefined);
	// Where a tick click parked the view. Landing near the end is not the reader
	// going there, so it must not pin the chat; any other position clears it.
	const markerParkedAt = useRef<number | undefined>(undefined);
	const renderMarkerJump = useReducer((count: number) => count + 1, 0)[1];
	const cancelMarkerReaim = useCallback(() => {
		if (markerReaim.current === undefined) return;
		window.cancelAnimationFrame(markerReaim.current);
		markerReaim.current = undefined;
	}, []);
	useEffect(() => cancelMarkerReaim, [cancelMarkerReaim]);
	const noteReaderIntent = useCallback(() => {
		readerIntentAt.current = performance.now();
		readerInputAt.current = readerIntentAt.current;
		cancelMarkerReaim();
	}, [cancelMarkerReaim]);
	const liveTurnRef = useRef(false);
	liveTurnRef.current = turn?.state === "running";
	const clearRelatch = useCallback(() => {
		if (relatchTimer.current === undefined) return;
		window.clearTimeout(relatchTimer.current);
		relatchTimer.current = undefined;
	}, []);
	const scheduleRelatch = useCallback(() => {
		if (findPausedFollow.current) return;
		clearRelatch();
		relatchTimer.current = window.setTimeout(() => {
			relatchTimer.current = undefined;
			const node = scroller.current;
			if (!node || pinnedRef.current || !liveTurnRef.current) return;
			const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
			if (distance > relatchBand(node)) return;
			requestEnd("smooth");
		}, RELATCH_AFTER_MS);
	}, [clearRelatch, requestEnd]);
	useEffect(() => clearRelatch, [clearRelatch]);

	function onScroll() {
		const node = scroller.current;
		if (!node) return;
		const top = node.scrollTop;
		const movedUp = top < lastScrollTop.current - 1;
		lastScrollTop.current = top;
		const distance = node.scrollHeight - top - node.clientHeight;
		// Moved off where a tick click parked it, by anything but our own writes: the
		// click is over, and its re-aim must not pull the view back.
		if (markerParkedAt.current !== undefined && Math.abs(top - markerParkedAt.current) > 1 && !isOwnScroll(top)) {
			markerParkedAt.current = undefined;
			cancelMarkerReaim();
		}
		// Classified by where the scroll landed, not when: our own glide, follow and
		// anchoring writes are recognized by position and never unpin. A reader scroll
		// releases the follow once it is away from the end, or whenever it moves up
		// (so a small nudge up is not pulled straight back). A scroll that only clamps
		// to the end after content shrank is not the reader leaving.
		// Any scroll of the reader's own ends a settled turn's hold on their row.
		if (!isOwnScroll(top)) {
			releaseSettleHold();
			// The reader moved: the next resize anchors where they are now.
			resizeRunAnchor.current = undefined;
			// A restore still pending would put them back. Only their own input cancels
			// it: the browser clamping the view mid-resize is not theirs either, and
			// that restore must still land.
			if (viewportResize.current && performance.now() - readerInputAt.current < RELATCH_INTENT_MS) {
				viewportResize.current = undefined;
			}
		}
		if (isOwnScroll(top) || findPausedFollow.current) {
			// Ours: no change.
		} else if (distance >= 64 || (movedUp && distance > 2)) {
			if (pinnedRef.current) releaseFollow();
			// Armed by the reader's input, then kept alive by each further scroll (touch
			// momentum scrolls after the finger lifts).
			const reading = relatchTimer.current !== undefined || performance.now() - readerIntentAt.current < RELATCH_INTENT_MS;
			if (reading && distance <= relatchBand(node)) scheduleRelatch();
			else clearRelatch();
		} else if (!pinnedRef.current && !movedUp && markerParkedAt.current === undefined) {
			// The reader is already here: the follow layout this re-pin triggers must not
			// snap the last few pixels under their scroll, which reads as a jitter.
			clearRelatch();
			skipRelatchFollow.current = true;
			setPinnedNow(true);
		}
		// Older history loads as the reader scrolls up within a screen of the top,
		// before they reach it. A history too short to scroll loads on its own
		// (loadOlderToFill); the button above the first turn shows the loading state
		// and retries a page that failed.
		// A scroll that only clamps to the end after content shrank (a reload dropping
		// the oldest rows) is not the reader moving up, and must not load a page above them.
		if (movedUp && distance > 2 && !isOwnScroll(top) && top < node.clientHeight && hasOlder && !loadingOlder) onLoadOlder?.();
		if (initialLayoutDone.current && !pendingReading.current) {
			const row = pinnedRef.current ? undefined : virtualizer.getVirtualItemForOffset(top);
			rememberReadingPosition(uiSessionId, row ? { key: row.key, offset: row.start - top } : undefined);
		}
		updateScrollbar();
	}

	// Already at the top, an upward wheel or key moves nothing, so no scroll comes
	// to load older history by: ask for it here.
	function loadOlderAtTop(target: EventTarget) {
		const node = scroller.current;
		if (!node || !hasOlder || loadingOlder || !onLoadOlder || node.scrollTop > 1) return;
		// A nested scroller (a code block) that can still move up takes the input.
		for (let element = target instanceof Element ? target : null; element && element !== node; element = element.parentElement) {
			if (element.scrollTop > 0) return;
		}
		onLoadOlder();
	}

	function onViewportWheel(event: ReactWheelEvent<HTMLDivElement>) {
		readerInputAt.current = performance.now();
		// Wheel intent arrives before the scroll it causes. Hold the follow so a
		// concurrent stream commit cannot pull the reader back, and let the scroll
		// itself decide: a wheel consumed by a nested scroller (a code block) never
		// moves the log, so it must not unpin it.
		// Either direction is newer navigation than a tick click's pending re-aim.
		if (event.deltaY !== 0) cancelMarkerReaim();
		if (event.deltaY < 0) {
			noteReaderIntent();
			holdScrollFollow(READER_INTENT_HOLD_MS);
			loadOlderAtTop(event.target);
		}
	}

	function onViewportKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
		const target = event.target as HTMLElement;
		if (event.defaultPrevented || target.closest("input, textarea, select, [contenteditable='true'], [contenteditable=''], [role='menu'], [role='listbox'], [role='textbox']")) return;
		if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) readerInputAt.current = performance.now();
		// A disclosure opened from the keyboard, as onViewportPointerDown does for a pointer.
		if ((event.key === "Enter" || (event.key === " " && !event.shiftKey)) && target.closest("[aria-expanded]:not([aria-haspopup])")) {
			clearRelatch();
			releaseFollow();
			return;
		}
		if (TRANSCRIPT_SCROLL_KEYS.has(event.key)) cancelMarkerReaim();
		if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home" || (event.key === " " && event.shiftKey)) {
			noteReaderIntent();
			holdScrollFollow(READER_INTENT_HOLD_MS);
			loadOlderAtTop(target);
		}
	}

	function onViewportPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
		// A disclosure the reader is opening: following the end would pull it out from
		// under them. Menu triggers (aria-haspopup) open a popup, not content, so they
		// keep the follow; so do clicks on empty margins.
		if ((event.target as HTMLElement).closest("[aria-expanded]:not([aria-haspopup])")) {
			clearRelatch();
			releaseFollow();
		}
	}

	/** The tick nearest a pointer on the track: what the hover preview names. */
	function markerNearest(clientY: number): number {
		const track = scrollTrack.current;
		if (!track || scrollbar.markers.length === 0) return -1;
		const pointerY = clientY - track.getBoundingClientRect().top;
		let nearest = 0;
		for (let index = 1; index < scrollbar.markers.length; index += 1) {
			if (
				Math.abs(scrollbar.markers[index]!.top - pointerY) <
				Math.abs(scrollbar.markers[nearest]!.top - pointerY)
			) {
				nearest = index;
			}
		}
		return nearest;
	}

	/** Parks a tick's prompt where `updateScrollbar` aimed it, mounting it first when windowed. */
	function jumpToMarker(index: number) {
		const node = scroller.current;
		const marker = scrollbar.markers[index];
		if (!node || !marker) return;
		cancelMarkerReaim();
		const group = navigableGroups[index];
		const groupIndex = virtualized && group ? groups.findIndex((candidate) => candidate.key === group.key) : -1;
		const park = (scrollTop: number) => {
			node.scrollTop = scrollTop;
			markerParkedAt.current = node.scrollTop;
			// Parked short of the end, even by a few pixels, the chat stops following:
			// new output must not carry the clicked prompt away.
			if (pinnedRef.current && node.scrollHeight - node.scrollTop - node.clientHeight > 2) releaseFollow();
			onScroll();
		};
		if (groupIndex < 0 || !group) {
			park(marker.scrollTop);
			return;
		}
		// An unmeasured row's start is an estimate: land on it, then re-aim each frame
		// while rows above it mount and measure, until it holds still for two frames.
		// By key, not index: older history can load above it before the re-aim runs.
		const target = () => {
			const row = virtualizer.measurementsCache.find((candidate) => candidate.key === group.key);
			const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
			return row ? Math.min(maxScroll, Math.max(0, row.start - promptTopInset(node.clientHeight))) : marker.scrollTop;
		};
		park(target());
		// The virtualizer hears of the jump a frame late, which would paint an empty view first.
		for (let pass = 0; pass < MARKER_SETTLE_PASSES; pass += 1) {
			virtualizer.scrollOffset = node.scrollTop;
			virtualizer.isScrolling = false;
			flushSync(renderMarkerJump);
			const next = target();
			if (Math.abs(node.scrollTop - next) <= 1) break;
			park(next);
		}
		let frames = 0;
		let still = 0;
		const reaim = () => {
			markerReaim.current = undefined;
			// Jump to latest (or a send) took the view to the end since: leave it there.
			if (pinnedRef.current) return;
			const next = target();
			if (Math.abs(node.scrollTop - next) > 1) {
				park(next);
				still = 0;
			} else {
				still += 1;
			}
			frames += 1;
			if (still < 2 && frames < MARKER_REAIM_MAX_FRAMES) markerReaim.current = window.requestAnimationFrame(reaim);
		};
		markerReaim.current = window.requestAnimationFrame(reaim);
	}

	/**
	 * Where a drag at `clientY` reads: each tick's own prompt on the tick, the turn
	 * between two ticks in proportion, and the track's ends at the chat's ends.
	 */
	function scrollTopAtTrack(clientY: number): number {
		const node = scroller.current;
		const track = scrollTrack.current;
		if (!node || !track) return 0;
		const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
		const y = clientY - track.getBoundingClientRect().top;
		const stops = [
			{ top: 0, scrollTop: 0 },
			...scrollbar.markers,
			{ top: Math.max(track.clientHeight, scrollbar.markers.at(-1)?.top ?? 0), scrollTop: maxScroll },
		];
		if (y <= 0) return 0;
		for (let index = 1; index < stops.length; index += 1) {
			const from = stops[index - 1]!;
			const to = stops[index]!;
			if (y > to.top) continue;
			const span = to.top - from.top;
			const scrollTop = span > 0 ? from.scrollTop + ((y - from.top) / span) * (to.scrollTop - from.scrollTop) : to.scrollTop;
			return Math.min(maxScroll, Math.max(0, scrollTop));
		}
		return maxScroll;
	}

	function onScrollbarPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
		readerInputAt.current = performance.now();
		cancelScrollFollow();
		if (!minimapEnabled || minimapCrowdedRef.current || event.button !== 0) return;
		// The nearest tick, not the hit box under the pointer: tightly packed ticks'
		// boxes overlap, and the later one used to win over the one being previewed.
		const index = markerNearest(event.clientY);
		if (index < 0) return;
		// No reader intent for the jump itself: it would arm the re-latch, and a live
		// chat would glide away from a prompt parked near the end. A drag notes it.
		// One an earlier scroll armed would re-arm from this jump, so clear it too, and
		// a wheel or key just before the click is not reader input for the jump either.
		// -Infinity, not 0: early in a page's life performance.now() is under 400ms.
		clearRelatch();
		readerIntentAt.current = Number.NEGATIVE_INFINITY;
		minimapKeyboardFocus.current = false;
		setHoveredMarker(index);
		// The jump waits for the release: a press between two ticks that turns into a
		// drag scrubs from where it was pressed, not from the nearest tick's prompt.
		drag.current = { pointerId: event.pointerId, startY: event.clientY, marker: index, scrubbing: false, clientY: event.clientY };
		event.currentTarget.setPointerCapture(event.pointerId);
	}

	function onScrollbarPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
		if (!minimapEnabled || minimapCrowdedRef.current) return;
		const active = drag.current;
		const node = scroller.current;
		if (!node) return;
		const nearest = markerNearest(event.clientY);
		if (!active) {
			if (nearest >= 0) setHoveredMarker(nearest);
			return;
		}
		if (active.pointerId !== event.pointerId) return;
		if (!active.scrubbing && Math.abs(event.clientY - active.startY) < MINIMAP_DRAG_SLOP_PX) return;
		active.scrubbing = true;
		active.clientY = event.clientY;
		if (nearest >= 0) setHoveredMarker(nearest);
		// One scroll write per frame, however fast the pointer moves. The write fires
		// its own scroll event, which updates the follow and the current tick.
		active.frame ??= window.requestAnimationFrame(() => scrubTo(active));
	}

	function scrubTo(active: NonNullable<typeof drag.current>) {
		active.frame = undefined;
		const node = scroller.current;
		if (!node) return;
		noteReaderIntent();
		node.scrollTop = scrollTopAtTrack(active.clientY);
	}

	function stopScrollbarDrag(event: ReactPointerEvent<HTMLDivElement>) {
		const active = drag.current;
		if (active?.pointerId !== event.pointerId) return;
		drag.current = null;
		if (event.currentTarget.hasPointerCapture(event.pointerId)) {
			event.currentTarget.releasePointerCapture(event.pointerId);
		}
		if (active.frame !== undefined) {
			// The release lands where the pointer let go, not a frame behind it.
			window.cancelAnimationFrame(active.frame);
			scrubTo(active);
		} else if (!active.scrubbing && event.type === "pointerup") {
			jumpToMarker(active.marker);
		}
	}

	function onScrollbarWheel(event: ReactWheelEvent<HTMLDivElement>) {
		readerInputAt.current = performance.now();
		cancelScrollFollow();
		cancelMarkerReaim();
		if (!minimapEnabled || minimapCrowdedRef.current) return;
		const node = scroller.current;
		if (!node) return;
		event.preventDefault();
		node.scrollTop += event.deltaY;
		onScroll();
	}

	function onScrollbarKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
		minimapKeyboardFocus.current = true;
		readerInputAt.current = performance.now();
		cancelScrollFollow();
		cancelMarkerReaim();
		if (!minimapEnabled || minimapCrowdedRef.current) return;
		const node = scroller.current;
		if (!node) return;
		const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
		const page = Math.max(48, node.clientHeight * 0.85);
		const next: Record<string, number> = {
			ArrowUp: node.scrollTop - 48,
			ArrowDown: node.scrollTop + 48,
			PageUp: node.scrollTop - page,
			PageDown: node.scrollTop + page,
			Home: 0,
			End: maxScroll,
		};
		if (!(event.key in next)) return;
		event.preventDefault();
		node.scrollTop = Math.min(maxScroll, Math.max(0, next[event.key]!));
		updateScrollbar();
	}

	// With older pages to read, the list stays: its "Load earlier messages" and
	// the fill that reads them live here, even before a row has loaded. So does
	// what is shown before the first message (a bot's setup answers).
	if (timelineItems.length === 0 && groups.length === 0 && !messageEdit && !turn && !showStartup && !hasOlder && !timelineStart && !newChatOffer) {
		return null;
	}

	return (
		<OpenSubagentContext.Provider value={openSubagent}>
		<ChatSubagentLinks open={openSubagentSession}>
		{readsSubagentSessions ? <SubagentSessionsSource sessionId={snapshot.sessionId} onSessions={setSubagentSessions} /> : null}
		{subagentPanel?.container ? createPortal(
			// A search match in a child's step opens the child here, so its folds read the
			// revealed row the way the timeline's do.
			<RevealedChatActivity.Provider value={revealedActivity}>
			<HideLiveStartup.Provider value={false}>
			<SubagentPanel
				subagents={subagents}
				sessions={subagentSessions}
				openId={openSubagentId}
				onOpen={setOpenSubagentId}
				onBack={closeSubagent}
				inTab={subagentsInTabs}
				harness={snapshot.harness}
				models={subagentPanel.models}
				disclosureOverrides={activityDisclosureOverrides}
				onDisclosureChange={onActivityDisclosureChange}
			/>
			</HideLiveStartup.Provider>
			</RevealedChatActivity.Provider>,
			subagentPanel.container,
		) : null}
		<ChatEntrance.Provider value={entranceGate}>
		<RevealedChatActivity.Provider value={revealedActivity}>
		<LiveStepChoices.Provider value={liveStepChoices}>
		<LiveStepMemories.Provider value={liveStepMemories}>
		<FirstNewMessage.Provider value={firstNewMessageId}>
		<TimeStampedMessages.Provider value={timeStamps}>
		<div
			ref={findSurface}
			data-chat-find-surface=""
			className="relative flex min-h-0 flex-1 flex-col [--edge-fade-end-size:var(--space-3)] [--edge-fade-surface:var(--color-bg-primary)]"
			data-testid="chat-timeline"
			// The timeline is a fixed-size flex item with its own scroll viewport.
			// Isolating its layout and paint means Lexical selection/composer updates
			// cannot invalidate the complete mounted conversation history or shell.
			style={{ contain: "layout paint" }}
		>
			{find.bar}
			{selectionAction ? <ChatSelectionActions key={selectionAction.excerpt.id} selection={selectionAction}
				viewportRef={scroller} onInvalid={clearSelectionAction} onAdd={addSelectionToChat} commentRef={selectionComment} canAskAgent={canAskAgent}
				onHeldChange={(held) => heldChange(selectionAction.excerpt.id, held)}
				onSide={onAddToSideChat ? excerpt => onAddToSideChat(captureExcerptTurn(excerpt, snapshot)) : undefined} checkingSide={checkingSideChatAvailability} /> :
				editingAnnotation ? <ChatSelectionActions key={`edit-${editingAnnotation.excerpt.id}`} selection={editingAnnotation}
					viewportRef={scroller} onInvalid={closeEditingAnnotation}
					onHeldChange={(held) => heldChange(editingAnnotation.excerpt.id, held)}
					onAdd={(comment) => rewriteAnnotation(editingAnnotation.excerpt.id, (item) => ({ ...item, comment: comment || undefined }))}
					onRemove={() => rewriteAnnotation(editingAnnotation.excerpt.id, () => undefined)} /> : null}
			{!excerptsEnabled ? null : onAddToChat ? (
				<ChatAnnotationMarkers markers={numberedReferences(annotations ?? [])} conversationId={snapshot.conversationId}
					contentRef={scrollContent} viewportRef={scroller} activeId={editingAnnotation?.excerpt.id} onOpen={openAnnotation} onActiveRemoved={closeEditingAnnotation} />
			) : (
				<DraftAnnotationMarkers draftScope={draftScope} conversationId={snapshot.conversationId}
					contentRef={scrollContent} viewportRef={scroller} activeId={editingAnnotation?.excerpt.id} onOpen={openAnnotation} onActiveRemoved={closeEditingAnnotation} />
			)}
			<TurnEndAnnouncement quiet={hideWakeTurns} turns={groups} viewportRef={scroller} />
			{swipesToReply ? <SwipeReplyIcon iconRef={swipeToReply.iconRef} /> : null}
			<div
				ref={scrollerRef}
				tabIndex={-1}
				onScroll={onScroll}
				onScrollEnd={endFlight}
				onWheel={onViewportWheel}
				onTouchMove={() => {
					noteReaderIntent();
					holdScrollFollow(READER_INTENT_HOLD_MS);
				}}
				onKeyDown={onViewportKeyDown}
				onPointerDown={onViewportPointerDown}
				className="chat-scroll-viewport cursor-chat-timeline edge-fade edge-fade--surface [--edge-fade-end-size:var(--space-3)] min-h-0 min-w-0 flex-1 select-text overflow-x-hidden overflow-y-auto px-4 pt-5 pb-0"
				role="log"
				aria-live="off"
				aria-label="Conversation"
				data-telemetry-surface="chat"
				style={virtualized ? { overflowAnchor: "none" } : undefined}
			>
				<PendingV2Marker.Provider value={pendingMarker}>
				{/* Before the settle snapshot: its restore reads how far this one moved the view. */}
				<HistoryAnchorSnapshot historyKey={`${oldestRow}:${hasOlder ? 1 : 0}`} capture={captureHistoryAnchor} restore={restoreHistoryAnchor} />
				<TurnSettleSnapshot liveKey={groups.find((group) => group.live)?.key} capture={captureSettle} restore={restoreSettle} />
				<div ref={scrollContent} data-chat-column="messages" className={cn("mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-4.5", commentColumn && COMMENT_COLUMN_CLASS, revealTranscript && "chat-transcript-reveal")}>
					{annotationNavigationError ? <p role="status" className="text-xs text-muted-foreground">{annotationNavigationError}</p> : null}
					{hasOlder ? (
						<div className="flex justify-center pb-1">
							<Button
								type="button"
								size="sm"
								variant="quiet"
								loading={loadingOlder} loadingLabel="Loading"
								onClick={onLoadOlder}
							>
								Load earlier messages
							</Button>
						</div>
					) : null}
					{showTimelineStart ? <div ref={timelineStartBox} className="min-w-0">{timelineStart}</div> : null}
					<div ref={bubbleColumn} className={virtualized ? "relative w-full" : paddedRows ? "flex min-w-0 flex-col" : "contents"}
						style={virtualized ? { height: virtualHeight } : undefined}>
					{renderedGroups.map(({ group, row, index }) => {
						const renderTurn = (turn: TimelineGroup, joinedAboveTurn = false, joinedBelowTurn = false) => {
							const retrySelected = !retryControl?.turnId || retryControl.turnId === turn.turnId;
							const retryableTurn = turn.turnId ? retryableTurns.get(turn.turnId) : undefined;
							const retry =
								turn.turnId &&
								retryControl &&
								retryableTurn &&
								!(composerRecoveryTurnId && (turn.turnId === composerRecoveryTurnId || retryableTurn.usageLimit)) &&
									turn.outcome?.state === "failed"
									? {
											onRetry: () => {
												void Promise.resolve(retryTurn(turn.turnId as string)).catch(
													() => undefined,
												);
											},
											pending: retryControl.pending && retrySelected,
											error: retrySelected ? retryControl.error : undefined,
											disabled:
												Boolean(durableTurn) ||
												Boolean(retryControl.pending) ||
												Boolean(newWorkDisabled),
										}
									: undefined;
							return (
								<ForkableTurnContext.Provider value={forkableGroup(turn) ? (turn.turnId as string) : null}>
								<TurnGroup
									group={turn.liveRowOf ?? turn}
									liveRowOnly={Boolean(turn.liveRowOf)}
									replyStart={replyStartFor(turn.items)}
									reserveWorkingRow={!durableTurn && !rowStartup && turn === groups.at(-1) && Boolean(turn.turnId?.startsWith("local:"))}
									harness={snapshot.harness}
									login={turn.turnId && turn.outcome?.state === "failed" && turn.outcome.failureCode === "auth_required"
										? loginLines?.get(turn.turnId)
										: undefined}
									workerUpdates={workerUpdates}
									hideWakeTurns={hideWakeTurns}
									startup={turn.key === startupGroupKey ? rowStartup : undefined}
									setupHoldsLiveRow={Boolean(startupGroupKey) && turn.turnCompactions?.liveRowGroup === startupGroupKey}
									onSelectAnnotation={selectAnnotation}
									activityDisclosureOverrides={disclosureOverridesForTurn(turn)}
									onActivityDisclosureChange={onActivityDisclosureChange}
									sessionId={snapshot.sessionId}
									apiBaseUrl={apiBaseUrl}
									onDecide={decide}
									onRollback={rollback}
									onOpenFiles={onOpenFiles ? openFiles : undefined}
									onOpenFile={onOpenFile ? openFile : undefined}
									onOpenArtifact={onOpenArtifact ? openArtifact : undefined}
									retry={retry}
									onEditHumanMessage={canEditHumanMessage ? editHumanMessage : undefined}
									messageEdit={turnEditing(turn, messageEdit) ? messageEdit : undefined}
									onStartMessageEdit={stableStartMessageEdit}
									onUpdateMessageEdit={updateMessageEdit}
									onCancelMessageEdit={cancelMessageEdit}
									onAbandonEditRecovery={
										canAbandonInlineEditRecovery ? abandonUncertainInlineEdit : undefined
									}
									onSubmitMessageEdit={stableSubmitMessageEdit}
									editPending={inlineEditPending}
									editSendBlocked={inlineEditSendBlocked}
									editRecoveryLabel={translateDraft(inlineEditRecoveryLabel)}
									editBusy={turnEditing(turn, messageEdit) && Boolean(editBusy || newWorkDisabled)}
									editError={translateDraft(editError ??
										draftPersistenceError ??
										inlineEditRecoveryNotice ??
										inlineEditOutcomeNotice)}
									branchPoints={branchPoints}
									editableTurns={editableTurns}
									onActivateBranch={canActivateBranch ? activateBranch : undefined}
									activateBranchPending={activateBranchPending}
									activateBranchDisabled={activateBranchDisabled || Boolean(durableTurn)}
									activateBranchTarget={activateBranchTarget}
									activateBranchError={activateBranchError}
									// Only a turn the provider actually accepted can be undone: a turn it
									// never saw holds no history to discard, and the daemon refuses it
									// rather than hiding rows the agent still remembers.
									canRollback={Boolean(onRollback && turn.turnId && turn.rollbackable)}
									rollbackDisabled={rollbackDisabled}
									busy={turnShowsApproval(turn) ? busy : undefined}
									queued={Boolean(!queuedInline && turn.turnId && queued.has(turn.turnId))}
									joinedAboveTurn={joinedAboveTurn}
									joinedBelowTurn={joinedBelowTurn}
								/>
								</ForkableTurnContext.Provider>
							);
						};
						return (
							<div
								key={group.key}
								ref={virtualizer.measureElement}
								data-index={index}
								// A turn drawn as bubbles: its bubbles take the shape in styles.css.
								data-bubble-turn={(botEraLook ? botEraLook.bubbles : bubbleReplies) && botEraGroups[index] ? "" : undefined}
								style={{
									...(row ? {
										position: "absolute", top: 0, left: 0, width: "100%",
										transform: `translateY(${row.start - virtualScrollMargin}px)`,
									} as const : !group.live ? { contain: "layout style" } as const : undefined),
									paddingTop: rowGapsAbove?.[index],
									...(rowGapsAbove && index > 0 ? { "--bubble-row-gap": `${rowGapsAbove[index]}px` } as CSSProperties : undefined),
								}}
								data-chat-scroll-anchor={groupHasHumanPrompt(group) && !waits(group) ? "" : undefined}
								data-chat-turn={group.key}
								// Drawn 8px up (18px turn gap less the 10px row gap); measureElement gives it back.
								data-continues-turn={!paddedRows && continuesTurn[index] ? "" : undefined}
								className="data-[continues-turn]:-mt-2"
							>
								{group.key === findGapGroupKey ? <div role="note" className="py-3 text-center text-caption text-muted-foreground">{t("chat.find.gap")}</div> : null}
								<WorkerUpdateIndexContext.Provider value={workerUpdateIndex}>
								<SubagentSessionsContext.Provider value={subagentSessions}>
								<EndedSpawnsContext.Provider value={endedSpawns}>
								<BatchedReportsContext.Provider value={batchedReports}>
								<LatestForkTurnContext.Provider value={latestForkTurnId}>
								<BotEraGroup look={botEraLook} bot={botEraGroups[index] ?? false} bubbles={bubbleReplies}>
								{group.folded ? (
									<FoldedTurns
										group={group}
										overrides={activityDisclosureOverrides}
										onOpenChange={onActivityDisclosureChange}
										renderTurn={renderTurn}
									/>
								) : renderTurn(group, plainJoinedAbove[index], plainJoinedAbove[index + 1])}
								</BotEraGroup>
								</LatestForkTurnContext.Provider>
								</BatchedReportsContext.Provider>
								</EndedSpawnsContext.Provider>
								</SubagentSessionsContext.Provider>
								</WorkerUpdateIndexContext.Provider>
							</div>
						);
					})}
					</div>
					{/* Normally drawn inside the opening turn's group; this covers a start
					    whose brief is not in the timeline. */}
					{rowStartup && (openingSetup || showStartup) && !startupGroupKey ? (
						<LiveResponseStatus
							startupLabel={startupStatusLabel(rowStartup, t)}
							failed={rowStartup.failed}
							startupPeek={!rowStartup.failed && rowStartup.steps.length > 0 ? <SessionStartup {...rowStartup} /> : undefined}
						>
							{rowStartup.failed ? <SessionStartup {...rowStartup} /> : null}
						</LiveResponseStatus>
					) : !hideWakeTurns && turn?.state === "running" && !groups.some((group) => group.turnId === turn.id) ? (
						<LiveResponseStatus startedAt={turn.startedAt ?? turn.requestedAt} startupLabel={turn.agentPending ? pendingTurnLabel : undefined} task="Thinking" />
					) : openingPending && (!hideWakeTurns || openingStartupLabel) && !groups.some((group) => group.live) ? (
						// Before the brief has a turn of its own (still being created).
						<LiveResponseStatus startedAt={openingStartedAt} startupLabel={openingStartupLabel} />
					) : null}
					{messageEdit && !editedMessageVisible ? (
						// No bubble to stand in for here, so the editor draws one, with Cancel
						// and Send on their own row below it.
						<div className="flex flex-col items-end gap-1" data-chat-scroll-anchor="">
							<HumanMessageEditor
								text={messageEdit.text}
								content={messageEdit.content}
								sessionId={snapshot.sessionId}
								apiBaseUrl={apiBaseUrl}
								className={humanBubbleClass()}
								actionsClassName="flex h-7 items-center gap-1"
								pending={inlineEditPending}
								locked={Boolean(inlineEditRecoveryLabel)}
								recoveryLabel={translateDraft(inlineEditRecoveryLabel)}
								sendBlocked={inlineEditSendBlocked}
								busy={Boolean(editBusy || newWorkDisabled)}
								error={translateDraft(editError ??
									draftPersistenceError ??
									inlineEditRecoveryNotice ??
									inlineEditOutcomeNotice)}
								onDraftChange={updateMessageEdit}
								onCancel={cancelMessageEdit}
								onAbandonRecovery={
									canAbandonInlineEditRecovery ? abandonUncertainInlineEdit : undefined
								}
								onSend={submitMessageEdit}
							/>
						</div>
					) : null}
					{timelineEnd}
					{newChatOffer}
					{/* Pushes the latest prompt toward the top of the viewport when following,
					    then shrinks as the reply fills the space below it. */}
					<div
						ref={promptSpacer}
						aria-hidden="true"
						className="chat-prompt-spacer"
						data-testid="chat-prompt-spacer"
					/>
				</div>
				</PendingV2Marker.Provider>
			</div>
			<span aria-hidden="true" className="edge-fade-cap edge-fade-cap--start" />
			<span aria-hidden="true" className="edge-fade-cap edge-fade-cap--end" />

				<div
					ref={scrollTrack}
					role="scrollbar"
					data-testid="chat-conversation-minimap"
					data-crowded={minimapCrowdedRef.current}
					data-minimap-side="left"
					tabIndex={minimapEnabled && !minimapCrowdedRef.current ? 0 : -1}
					aria-hidden={minimapCrowdedRef.current}
				aria-label="Conversation scrollbar"
				aria-orientation="vertical"
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={scrollbar.percent}
				onPointerDown={onScrollbarPointerDown}
				onPointerMove={onScrollbarPointerMove}
				onPointerUp={stopScrollbarDrag}
				onPointerCancel={stopScrollbarDrag}
				onWheel={onScrollbarWheel}
				onKeyDown={onScrollbarKeyDown}
				onFocus={() => {
					// A press focuses the track too: keep the tick under the pointer.
					if (drag.current || !minimapEnabled || minimapCrowdedRef.current || scrollbar.current < 0) return;
					minimapKeyboardFocus.current = true;
					setHoveredMarker(scrollbar.current);
				}}
				onBlur={() => {
					// A click hands focus to the composer with the pointer still on the tick.
					if (minimapKeyboardFocus.current) setHoveredMarker(null);
				}}
				onPointerLeave={() => setHoveredMarker(null)}
					className={cn(
						"group/scroll absolute inset-y-3 left-1 z-10 w-6 touch-none rounded-full outline-none focus-visible:ring-1 focus-visible:ring-logo-accent/60",
						minimapRevealed && "transition-opacity",
						minimapEnabled && !minimapCrowdedRef.current
							? "opacity-100"
							: "pointer-events-none opacity-0",
						"data-[crowded=true]:pointer-events-none data-[crowded=true]:opacity-0",
					)}
				>
					{/* Kept while crowded: widening the chat reveals the track without a rerender. */}
					<div className="chat-scroll-track absolute inset-0">
						{markerTicks}
				</div>

				{minimapEnabled &&
				hoveredMarker !== null &&
				scrollbar.markers[hoveredMarker] &&
				preview ? (
					<div
						role="tooltip"
						className={cn(
							"chat-scroll-preview pointer-events-none absolute z-20 w-80 rounded-xl border border-(--color-border-overlay) bg-raised px-3.5 py-3 shadow-(--shadow-popover)",
							"left-full ml-3",
						)}
						style={{
							top: `clamp(4rem, ${scrollbar.markers[hoveredMarker].top}px, calc(100% - 4rem))`,
						}}
					>
						<strong className="line-clamp-1 text-sm font-medium leading-snug text-foreground">
							{preview.title}
						</strong>
						{preview.detail ? (
							<p className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
								{preview.detail}
							</p>
						) : null}
					</div>
				) : null}
			</div>

			{/* Released is not the same as away: folding a panel at the end releases the
			    follow but leaves the reader at the bottom, where a jump has nowhere to go
			    and no scroll could bring the follow back to retire it. */}
			{!pinned && !scrollbar.atEnd ? (
				<Button
					type="button"
					size="icon-sm"
					variant="secondary"
					aria-label="Jump to latest"
					title="Jump to latest"
					onClick={(event) => {
						if (event.detail === 0) scroller.current?.focus({ preventScroll: true });
						requestEnd("smooth");
					}}
					className="chat-jump-to-latest absolute bottom-3 left-1/2 size-12 -translate-x-1/2 rounded-full border-border-strong bg-raised p-0 text-foreground shadow-sm hover:bg-surface dark:bg-raised dark:hover:bg-surface"
				>
					<ArrowDown aria-hidden="true" className="size-icon-lg" />
				</Button>
			) : null}
		</div>
		</TimeStampedMessages.Provider>
		</FirstNewMessage.Provider>
		</LiveStepMemories.Provider>
		</LiveStepChoices.Provider>
		</RevealedChatActivity.Provider>
		</ChatEntrance.Provider>
		</ChatSubagentLinks>
		</OpenSubagentContext.Provider>
	);
}

/**
 * How long a step stays on the live row once it shows there. Claude Code reports
 * most tool calls as pending and then done, with nothing in between, and a quick
 * one is done within a second. Without a floor the live row would never name it,
 * and it would only ever appear in the list above.
 */
const LIVE_STEP_MIN_MS = 900;

type LiveStepMemory = { shownAt: Map<string, number>; waited: Set<string>; startedAt: Map<string, string>; doneAtMount?: Set<string> };

/** A working row drawn apart from its turn keeps the turn's step memory, by the turn's key. */
const LiveStepMemories = createContext<Map<string, LiveStepMemory> | undefined>(undefined);

/**
 * The step the live row names in place of its own row: the newest step that is
 * running, or pending while nothing waits on the reader. A pending step right
 * behind an unfinished one may not have started, so it is `waiting` and stays
 * hidden. Once no step is in progress, the newest one stays on the row until it
 * has been there for LIVE_STEP_MIN_MS, so each step shows beside the loader before it moves up into
 * the list. Only a step that completed stays: one that failed or was stopped goes
 * straight to its row, which says so. A step that was already done when the turn
 * mounted (a session reopened mid-turn) never comes back to the row. A step in a
 * subagent's tree, or one with a subagent under it, keeps its row, so the tree
 * stays whole.
 *
 * While the row shows a retry or the setup checklist (`paused`), it cannot show a
 * step, so every step keeps its own row.
 */
function useLiveRowStep(group: TimelineGroup, paused: boolean): {
	step?: ConversationActivity;
	stepStartedAt?: string;
	waiting: Set<string>;
} {
	const [, setTick] = useState(0);
	const own = useRef<LiveStepMemory>({ shownAt: new Map(), waited: new Set(), startedAt: new Map() });
	const shared = useContext(LiveStepMemories);
	if (group.liveRowBelow && shared && !shared.has(group.key)) shared.set(group.key, own.current);
	if (!group.liveRowBelow) shared?.delete(group.key);
	const memory = (group.liveRowBelow ? shared?.get(group.key) : undefined) ?? own.current;
	const parents = new Set<string>();
	for (const item of group.items) {
		if (item.kind === "activity" && item.detail?.parentProviderItemId) parents.add(item.detail.parentProviderItemId);
	}
	const steps = group.live
		? group.items.filter(
				(item): item is ConversationActivity =>
					item.kind === "activity" &&
					isLiveStepKind(item) &&
					!item.detail?.parentProviderItemId &&
					!(item.providerItemId && parents.has(item.providerItemId)),
			)
		: [];
	memory.doneAtMount ??= new Set(steps.filter((step) => !stepInProgress(step)).map((step) => step.id));

	const now = Date.now();
	const waiting = new Set<string>();
	for (const [index, step] of steps.entries()) {
		if (!stepInProgress(step)) continue;
		const behind = index > 0 && stepInProgress(steps[index - 1]!);
		if (behind && step.status === "pending") {
			waiting.add(step.id);
			memory.waited.add(step.id);
		} else if (memory.waited.delete(step.id) && !behind) {
			memory.startedAt.set(step.id, new Date(now).toISOString());
		}
	}
	let step = paused
		? undefined
		: [...steps]
				.reverse()
				.find(
					(candidate) =>
						candidate.status === "running" || (candidate.status === "pending" && !group.blocked && !waiting.has(candidate.id)),
				);
	const latest = steps.at(-1);
	if (!paused && !step && latest?.status === "completed" && !memory.doneAtMount.has(latest.id)) {
		const shownAt = memory.shownAt.get(latest.id);
		if (shownAt === undefined || now - shownAt < LIVE_STEP_MIN_MS) step = latest;
	}
	if (step && !memory.shownAt.has(step.id)) memory.shownAt.set(step.id, now);

	// A finished step on the row moves up once its time is out.
	const holding = step && !stepInProgress(step) ? step.id : undefined;
	useEffect(() => {
		if (!holding) return;
		const shownAt = memory.shownAt.get(holding) ?? Date.now();
		const timer = window.setTimeout(
			() => setTick((tick) => tick + 1),
			Math.max(0, shownAt + LIVE_STEP_MIN_MS - Date.now()) + 20,
		);
		return () => window.clearTimeout(timer);
	}, [holding, memory]);
	return { step, stepStartedAt: step && (memory.startedAt.get(step.id) ?? step.createdAt), waiting };
}

/**
 * The live row inside its AnimatePresence: it fades out as the turn settles and
 * is then removed. An effect removes it, not a motion exit: a chat kept alive
 * in a hidden <Activity> (KeepRecentAlive) whose turn settles while hidden, or
 * in the render that shows it again, never started motion's exit, so the row
 * stayed under the finished answer with its timer still counting. Effects run
 * again when the chat is shown, so this one always ends the row.
 */
function LiveRowPresence({ reducedMotion, className, children, ref }: {
	reducedMotion: boolean;
	className?: string;
	children: ReactNode;
	/** PopChild measures the leaving row through this. */
	ref?: Ref<HTMLDivElement>;
}) {
	const [isPresent, safeToRemove] = usePresence();
	const entranceGate = useContext(ChatEntrance);
	const row = useRef<HTMLDivElement | null>(null);
	const setRow = useCallback((node: HTMLDivElement | null) => {
		row.current = node;
		if (typeof ref === "function") ref(node);
		else if (ref) ref.current = node;
	}, [ref]);
	// AnimatePresence hands each render a new callback, so the timer reads the
	// latest one instead of restarting whenever the turn re-renders.
	const remove = useRef(safeToRemove);
	useLayoutEffect(() => {
		remove.current = safeToRemove;
	});
	// A layout effect, so a bot's next row, mounted later in the same commit, can hide this one before paint.
	useLayoutEffect(() => {
		if (isPresent) return;
		const node = row.current;
		// A turn that settled while the reader was away goes without a fade (see restoreSettle).
		const duration = reducedMotion || isChatQuiet(entranceGate) ? 0 : LIVE_ROW_EXIT_MS;
		// A script animation, as motion's exit was: restoreSettle hides the row for
		// a moment as the turn settles, which would cancel a CSS transition.
		const fade = duration > 0 && typeof node?.animate === "function"
			? node.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing: cssEase(EASE_OUT), fill: "forwards" })
			: undefined;
		const hide = () => {
			fade?.cancel();
			node?.style.setProperty("opacity", "0");
		};
		// Without a fade it is gone at once, not drawn over the answer until the timer runs.
		if (!fade) hide();
		entranceGate?.leavingRows.add(hide);
		const timer = window.setTimeout(() => remove.current?.(), duration);
		return () => {
			entranceGate?.leavingRows.delete(hide);
			window.clearTimeout(timer);
			fade?.cancel();
			node?.style.removeProperty("opacity");
		};
	}, [isPresent, reducedMotion, entranceGate]);
	return (
		<div
			ref={setRow}
			className={className}
			// Kept in the DOM while it fades, but it never outlasts the turn.
			data-turn-live-row=""
		>
			{children}
		</div>
	);
}

const LIVE_ROW_EXIT_MS = MOTION_MS.fast;

/**
 * One turn, and the memo boundary that keeps a poll from re-rendering the whole
 * conversation. A turn is the right granularity because it is what changes: while
 * the agent works, one group grows and every other group is finished history.
 */
const TurnGroup = memo(function TurnGroup({
	group,
	liveRowOnly = false,
	replyStart,
	reserveWorkingRow,
	harness,
	activityDisclosureOverrides,
	onActivityDisclosureChange,
	sessionId,
	apiBaseUrl,
	onDecide,
	onRollback,
	onOpenFiles,
	onOpenFile,
	onOpenArtifact,
	onEditHumanMessage,
	messageEdit,
	onStartMessageEdit,
	onUpdateMessageEdit,
	onCancelMessageEdit,
	onAbandonEditRecovery,
	onSubmitMessageEdit,
	editPending,
	editSendBlocked,
	editRecoveryLabel,
	editBusy,
	editError,
	branchPoints,
	editableTurns,
	onActivateBranch,
	activateBranchPending,
	activateBranchDisabled,
	activateBranchTarget,
	activateBranchError,
	canRollback,
	rollbackDisabled,
	retry,
	login,
	busy,
	queued,
	startup,
	setupHoldsLiveRow = false,
	onSelectAnnotation,
	workerUpdates = false,
	hideWakeTurns = false,
	joinedAboveTurn = false,
	joinedBelowTurn = false,
}: {
	group: TimelineGroup;
	liveRowOnly?: boolean;
	replyStart?: number;
	reserveWorkingRow: boolean;
	harness: string;
	activityDisclosureOverrides: Readonly<Record<string, boolean>>;
	onActivityDisclosureChange: (key: string, open: boolean) => void;
	sessionId: string;
	apiBaseUrl: string | null;
	onDecide: (requestId: string, decisionId: string) => void;
	onRollback: (turnId: string) => void;
	onOpenFiles?: () => void;
	onOpenFile?: (path: string, line?: number) => void;
	/** Opens one of the session's artifacts in the inspector's Artifacts tab, by its artifact path. */
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void;
	onEditHumanMessage?: ChatWorkspaceProps["onEditMessage"];
	messageEdit?: MessageEditDraft;
	onStartMessageEdit: (message: ConversationMessage) => void;
	onUpdateMessageEdit: (text: string) => void;
	onCancelMessageEdit: () => void;
	onAbandonEditRecovery?: () => void;
	onSubmitMessageEdit: (text: string) => Promise<void>;
	editPending?: boolean;
	editSendBlocked?: boolean;
	editRecoveryLabel?: string;
	editBusy?: boolean;
	editError?: string;
	branchPoints: Map<string, ConversationBranchPoint>;
	editableTurns: Set<string>;
	onActivateBranch?: (branchId: string) => Promise<unknown> | void;
	activateBranchPending?: boolean;
	activateBranchDisabled?: boolean;
	activateBranchTarget?: string;
	activateBranchError?: string;
	/** The daemon would accept a rollback of this turn, so offer the affordance. */
	canRollback: boolean;
	/** Keep rollback mounted but inert while another turn is active. */
	rollbackDisabled: boolean;
	/** Present only when this failed turn is eligible for a new attempt. */
	retry?: TurnOutcomeRetryControl;
	/** This failed turn's login was refused: how its card offers the login. */
	login?: TurnOutcomeLogin;
	busy?: boolean;
	/** This turn was recorded but not sent, so its message can say so. */
	queued: boolean;
	/** The opening turn of a starting session: its setup checklist. */
	startup?: ComponentProps<typeof SessionStartup> & { label?: string };
	/** Setup holds the live row of this turn's live group, so it shows no compaction there. */
	setupHoldsLiveRow?: boolean;
	onSelectAnnotation?: (annotation: { text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number }) => void;
	workerUpdates?: boolean;
	/** Orchestrator V2: leave out turns AO opened (reports, wakes) and worker rows; the chat shows only the user's turns. */
	hideWakeTurns?: boolean;
	joinedAboveTurn?: boolean;
	joinedBelowTurn?: boolean;
}) {
	const hostId = useContext(ChatHostId);
	const batched = useContext(BatchedReportsContext);
	const updateIndex = useContext(WorkerUpdateIndexContext);
	const endedSpawns = useContext(EndedSpawnsContext);
	const queuedPromptActions = useContext(QueuedPromptActions);
	// A chat drawn as bubbles keeps only the replies: no "Worked for" over them.
	const bubbleReplies = useContext(BubbleReplies);
	const openSubagent = useContext(OpenSubagentContext);
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const { steps: subagentSteps, live: subagentsLive, stopped: subagentsStopped } = groupSubagents(group);
	// The turn's own compactions, in every group a steer split it into. Only an AO turn
	// merges them: a loose group can hold several provider cycles, and each cycle's
	// compaction keeps its own row.
	const turnCompactions = group.turnId ? group.turnCompactions?.items ?? ownCompactions(group) : undefined;
	const firstCompactionId = turnCompactions?.[0]?.id;
	const runs = useMemo(
		() => {
			// A worker the turn spawned draws under the turn as its own row, not as a step,
			// until it has ended without answering and the row is gone.
			const flowItems = turnFlowItems(group).filter(
				(item) => !isEmptyAssistantPlaceholder(item) && (endedSpawns.has(spawnedBy(item) ?? "") || !spawnedBy(item)),
			);
			// A turn's later compactions leave its flow before it is cut into runs, so the
			// steps between them still read as one run.
			return runsOf(group.turnId ? flowItems.filter((item) => !(item.kind === "activity" && isCompaction(item)) || item.id === firstCompactionId) : flowItems);
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps -- turnFlowItems reads only these fields of the group.
		[group.items, group.subagents, group.liveProviderFailure, group.outcome?.state, group.outcome?.error, group.turnId, firstCompactionId, endedSpawns],
	);
	const bursts = useMemo(() => {
		const singles = runs.map((run) => (run.kind === "single" ? run.items[0] : undefined));
		return pullRequestBursts(singles);
	}, [runs]);
	const lastAssistantId = [...group.items]
		.reverse()
		.find((item) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "")?.id;
	// A running turn offers copy only while its newest item is the reply itself, so the
	// action does not flash under prose the agent is about to follow with more work.
	const copyableMessageId = group.outcome
		? lastAssistantId
		: group.live && group.items.at(-1)?.id === lastAssistantId
			? lastAssistantId
			: undefined;
	// A turn that stopped or failed closes on its outcome, so the answer above it
	// hands its copy and undo down to the outcome's action row: one row per turn.
	// An account switch shows its own marker instead of an outcome, so its turn keeps
	// the answer's row (or the tool-only fallback) like a finished one.
	// A compaction that could not run says why on its own row ("Couldn't compact
	// conversation · reason"), so the turn does not tell the same failure again.
	// The turn's one compaction row shows its newest compaction, so only that one can have told it.
	const lastCompaction = (turnCompactions ?? ownCompactions(group)).at(-1);
	const compactionToldFailure = group.outcome?.state === "failed" && Boolean(group.outcome.error?.trim()) &&
		lastCompaction?.status === "failed" &&
		lastCompaction.detail?.error?.trim() === group.outcome?.error?.trim();
	// So does a stopped /compact ("Couldn't compact conversation · Stopped"), when
	// compacting was all the turn did.
	const compactionToldStop = group.outcome?.state === "interrupted" &&
		lastCompaction?.status === "cancelled" &&
		group.items.every((item) => (item.kind === "activity" && isCompaction(item)) || (item.kind === "message" && item.role === "user"));
	const compactionToldOutcome = compactionToldFailure || compactionToldStop;
	const endsWithOutcome = Boolean(group.outcome && group.outcome.state !== "completed" && !group.outcome.sentAgain && !group.switchReplacesOutcome && !compactionToldOutcome);
	// Only the failure is told once: the turn can still be retried.
	const compactionRetry = compactionToldFailure ? retry : undefined;
	// A message refused for its login, in a turn that did nothing else, says what
	// happens to it under its own bubble, so the turn needs no outcome of its own.
	const loginNoteMessageId = login?.align === "end"
		? group.items.find((item) => item.kind === "message" && item.role === "user" && (item.origin === "human" || relayedVia(item)?.automation))?.id
		: undefined;
	// Counted here, not in the outcome, so a failure shown as a login note counts too.
	// A usage limit carries no failure code of its own, so it is named here; any
	// other failure is named from its error text, which itself is never sent.
	const reportedFailureCode = group.outcome?.failureCode ?? (group.outcome?.usageLimit ? "usage_limit" : chatFailureReason(group.outcome?.error));
	useFreshFailureReport(endsWithOutcome ? group.outcome?.state : undefined, group.outcome?.completedAt, group.turnId, reportedFailureCode);
	const copyableMessage = endsWithOutcome && copyableMessageId
		? group.items.find(
				(item): item is ConversationMessage => item.kind === "message" && item.id === copyableMessageId,
			)
		: undefined;
	let finalAssistantRunIndex = -1;
	if (group.outcome) {
		for (let index = runs.length - 1; index >= 0; index -= 1) {
			const item = runs[index]?.items[0];
			if (bubbleReplies && item?.kind === "activity" && item.activityKind === "user_input") break;
			if (item?.kind === "message" && item.role === "assistant" && item.text.trim() !== "") {
				finalAssistantRunIndex = index;
				break;
			}
		}
	}
	// Only the prompt that opened the turn sits above the Working row. A steer or a
	// later message stays where it happened among the work, so the reader sees
	// what the agent had done when it arrived.
	const firstWorkIndex = runs.findIndex((run) => !isHumanRun(run.items[0]));
	const leadingHumanCount = firstWorkIndex < 0 ? runs.length : firstWorkIndex;
	const humanRuns = runs.slice(0, leadingHumanCount);
	// Mentioned bots and an offer to add Slack read below the turn's reply, whenever their notices landed.
	const belowReplyRuns = runs.filter(readsBelowReply);
	const workedRuns = runs.filter(
		(run, index) => index >= leadingHumanCount && index !== finalAssistantRunIndex && !readsBelowReply(run),
	);
	const finalRun = finalAssistantRunIndex >= 0 ? runs[finalAssistantRunIndex] : undefined;
	// Questions, errors, and system warnings stay readable after the turn settles, and
	// so does anything the user said mid-turn: folding a steer away would leave the
	// reply under the Worked row answering a message the reader can no longer see.
	// So does a subagent team, which says who did the work and opens each of them.
	const keepReply = (run: TimelineRun) => isReplyRun(run) && !rendersNothing(run) &&
		(bubbleReplies || group.splitBySteer || (replyStart !== undefined && run.items[0]!.sequence >= replyStart));
	const folds: FoldRules = {
		bubbles: bubbleReplies,
		noFold: bubbleReplies || Boolean(loginNoteMessageId),
		noReply: !finalRun,
		// The card under the reply shows only what a completed turn that replied created or changed.
		carded: group.outcome?.state === "completed" && copyableMessageId ? group.artifacts : undefined,
	};
	const noticeRuns = group.outcome
		// A bubbles chat has no "Worked for" to unfold, so what the agent said mid-turn stays out of the fold too.
		? workedRuns.filter((run) => isHumanRun(run.items[0]) || isNoticeRun(run, folds) || run.kind === "subagents" || keepReply(run) || isPendingQuestionRun(run, bubbleReplies))
		: [];
	const foldedRuns = workedRuns.filter((run) => !noticeRuns.includes(run) && !rendersNothing(run));
	// A worker turn the orchestrator only read has nothing to unfold; its duration alone is noise.
	const onlyRead = workerUpdates && foldedRuns.length === 0 && !finalRun && (group.leadless || isWorkerLead(group.items[0]));
	// What the live row names: the step the agent is on right now. Items the user acts
	// on (approvals, questions) are not work, and a provider retry has its own slot. A
	// subagent's step is the child's work, named in its own row and panel instead.
	const currentTask = group.live
		? [...group.items]
				.reverse()
				.find(
					(item): item is ConversationActivity =>
						item.kind === "activity" &&
						item.status === "running" &&
						!group.subagents?.stepIds.has(item.id) &&
						item.activityKind !== "plan" &&
						item.activityKind !== "approval" &&
						item.activityKind !== "user_input" &&
						item.detail?.event !== "provider.failure" &&
						!isCompaction(item),
				)
		: undefined;
	// Setup and a provider retry say so on the live row before anything else.
	const liveRowTaken = Boolean(startup || group.liveStartupLabel || group.liveProviderFailure || group.liveRowElsewhere);
	// A compaction under way takes over the live row ("Compacting conversation 1m")
	// instead of drawing a row of its own; its row joins the turn when it settles.
	// While the live row says something else, it keeps its own running row.
	const liveCompaction = group.live && !liveRowTaken
		? [...group.items]
				.reverse()
				.find((item): item is ConversationActivity => item.kind === "activity" && isCompaction(item) && item.status === "running")
		: undefined;
	// The step in progress shows once, on the live row next to the loader, which
	// opens onto its command and output; its own row joins the steps above when it
	// is done and has had its moment on the live row. While a compaction holds the
	// live row, the step keeps its own row.
	const { step: liveStep, stepStartedAt, waiting: waitingSteps } = useLiveRowStep(group, liveRowTaken || Boolean(liveCompaction));
	// An agent can compact many times in one long turn. The turn keeps one row for
	// them, where the first happened, and its figures follow the newest one the live
	// row is not already showing, so a new compaction changes the numbers in place.
	// One running after a steer shows on the later group's live row, unless setup or a
	// retry holds that row.
	const onTurnLiveRow = setupHoldsLiveRow ? undefined : group.turnCompactions?.onLiveRow;
	const shownCompaction = turnCompactions
		? [...turnCompactions].reverse().find((item) => item.id !== liveCompaction?.id && item.id !== onTurnLiveRow)
		: undefined;
	// The live row names a visible step while it runs; between steps it says Thinking.
	const liveTask = liveStep ?? currentTask;
	const botCall = useBotCall(group.items, bubbleReplies ? liveTask : undefined);
	const turnFollowUps = useTurnFollowUps(group.turnId);
	const renderRun = (run: TimelineRun, userCluster?: UserMessageCluster) => {
		if (run.kind === "subagents") {
			// A bubbles chat: the bot says what it started. With a Subagents panel, a name opens it there.
			if (bubbleReplies) return <SubagentsBubble key={run.key} launches={run.items} harness={harness} onOpen={openSubagent} />;
			return (
				<SubagentTeam
					key={run.key}
					launches={run.items}
					steps={subagentSteps}
					live={subagentsLive}
					stopped={subagentsStopped}
					harness={harness}
					disclosureKey={`${group.key}:${run.key}`}
					disclosureOverrides={activityDisclosureOverrides}
					onDisclosureChange={onActivityDisclosureChange}
				/>
			);
		}
		if (run.kind === "single" && group.turnId && isCompaction(run.items[0]!)) {
			// Nothing settled yet: the only compaction is on the live row.
			return shownCompaction ? renderSingleRun({ ...run, items: [shownCompaction] }) : null;
		}
		if (run.kind === "single" && liveCompaction && run.items[0]?.id === liveCompaction.id) return null;
		if (run.kind !== "activities") return renderSingleRun(run, undefined, userCluster);
		const activities = run.items.filter(
			(item): item is ConversationActivity => item.kind === "activity" && item.id !== liveStep?.id && !waitingSteps.has(item.id),
		);
		if (activities.length === 0) return null;
		return (
			<ActivityRun
				key={run.key}
				disclosureKey={`${group.key}:${run.key}`}
				disclosureOverrides={activityDisclosureOverrides}
				onDisclosureChange={onActivityDisclosureChange}
				activities={activities}
			/>
		);
	};
	const handleTurnRollback = useCallback(() => {
		if (group.turnId) onRollback(group.turnId);
	}, [onRollback, group.turnId]);
	const renderSingleRun = (
		run: TimelineRun,
		beforeActions?: ReactNode,
		userCluster?: UserMessageCluster,
	) => (
		<TimelineItem
			key={run.key}
			item={run.items[0]!}
			pullRequestBurst={bursts.get(run.items[0]!.id)}
			harness={harness}
			sessionId={sessionId}
			apiBaseUrl={apiBaseUrl}
			onDecide={onDecide}
			onEditHumanMessage={onEditHumanMessage}
			messageEdit={messageEdit}
			onStartMessageEdit={onStartMessageEdit}
			onUpdateMessageEdit={onUpdateMessageEdit}
			onCancelMessageEdit={onCancelMessageEdit}
			onAbandonEditRecovery={onAbandonEditRecovery}
			onSubmitMessageEdit={onSubmitMessageEdit}
			editPending={editPending}
			editSendBlocked={editSendBlocked}
			editRecoveryLabel={editRecoveryLabel}
			editBusy={editBusy}
			editError={editError}
			branchPoints={branchPoints}
			editableTurns={editableTurns}
			onActivateBranch={onActivateBranch}
			activateBranchPending={activateBranchPending}
			activateBranchDisabled={activateBranchDisabled}
			activateBranchTarget={activateBranchTarget}
			activateBranchError={activateBranchError}
			busy={busy}
			queued={queued}
			showCopy={!endsWithOutcome && run.items[0]?.id === copyableMessageId}
			live={group.live}
			settled={Boolean(group.splitBySteer)}
			onRollback={
				canRollback && !endsWithOutcome && run.items[0]?.id === copyableMessageId
					? handleTurnRollback
					: undefined
			}
			rollbackDisabled={rollbackDisabled}
			retry={run.items[0]?.id === copyableMessageId ? compactionRetry : undefined}
			onSelectAnnotation={onSelectAnnotation}
			status={run.items[0]?.id === loginNoteMessageId && login
				? <LoginStatusNote status={login.status} {...(login.ownRetry && retry ? { retry } : {})} />
				: undefined}
			beforeActions={beforeActions}
			userJoinedAbove={userCluster?.joinedAbove}
			userCompactGapAbove={userCluster?.compactGapAbove}
			userJoinedBelow={userCluster?.joinedBelow}
			disclosureKey={`${group.key}:sent:${run.key}`}
			disclosureOpen={Boolean(activityDisclosureOverrides[`${group.key}:sent:${run.key}`])}
			onDisclosureChange={onActivityDisclosureChange}
		/>
	);
	// One flat keyed list rather than a slot per section, so a run keeps its element
	// when the turn settles: the final answer leaving the worked runs, or a notice
	// moving out from among them, does not remount it or drop the reader's selection.
	// Orchestrator chat: whatever a worker sent (a message, a mid-turn steer, a
	// report batch, or reports folded into the user's message) draws as rows, and
	// AO's task-naming prompt as the name it produced.
	const reportsLine = (key: string, updates: readonly WorkerUpdate[]) => (
		<ReportsLine
			key={key}
			updates={updates}
			open={Boolean(activityDisclosureOverrides[key])}
			onOpenChange={(open) => onActivityDisclosureChange(key, open)}
		/>
	);
	const renderWorkerRun = (run: TimelineRun, userCluster?: UserMessageCluster): ReactNode | ReactNode[] => {
		const item = run.kind === "single" ? run.items[0] : undefined;
		const updates = item ? workerUpdatesOf(item) : [];
		// Any chat draws its subagents' results as that line.
		if (!item || (!workerUpdates && !updates[0]?.state)) return renderRun(run, userCluster);
		// Orchestrator V2 shows worker traffic only where a worker needs the user.
		if (hideWakeTurns && updates.length > 0) {
			const needed = updates.filter((update) => needsYouNow(updateIndex, update));
			return needed.length > 0 ? reportsLine(run.key, needed) : [];
		}
		// A direct send or steer is one row; a batch of reports is one line that opens to them.
		if (updates.length > 0 && updates[0]?.state === undefined) {
			const rows = <WorkerUpdateRows key={run.key} updates={updates} />;
			// Reports a worker's steer carried in travel with it, as their own line.
			const carried = batched?.under.get(item.id) ?? [];
			if (carried.length === 0) return rows;
			return [rows, reportsLine(`${run.key}:reports`, carried)];
		}
		if (updates.length > 0) return reportsLine(run.key, updates);
		const namedTitle = isTaskTitleUpdate(item) ? renamedTitle(group.items) : undefined;
		if (namedTitle) return <TaskNamedLine key={run.key} title={namedTitle} />;
		// Reports delivered with a human message or steer draw only where a worker still needs the user.
		const waiting = (item.kind === "message" ? item.role === "user" : isSteer(item))
			? [...piggybackedUpdates(item), ...(batched?.under.get(item.id) ?? [])].filter((update) => needsYouNow(updateIndex, update))
			: [];
		if (botReactionOf(item)) return waiting.length ? reportsLine(`${run.key}:waiting`, waiting) : [];
		if (waiting.length === 0) return renderRun(run, userCluster);
		return [renderRun(run, userCluster), reportsLine(`${run.key}:waiting`, waiting)];
	};
	const hasWaitingReportsUnder = (run: TimelineRun): boolean => {
		const item = run.items[0];
		return Boolean(
			workerUpdates &&
			item &&
			(item.kind === "message" ? item.role === "user" : isSteer(item)) &&
			[...piggybackedUpdates(item), ...(batched?.under.get(item.id) ?? [])].some((update) => needsYouNow(updateIndex, update)),
		);
	};
	const userRunCanJoin = (run: TimelineRun | undefined, direction: "above" | "below"): boolean => {
		const item = run?.kind === "single" ? run.items[0] : undefined;
		if (!item) return false;
		if (workerUpdates && (workerUpdatesOf(item).length > 0 || Boolean(botReactionOf(item)))) return false;
		if (direction === "below" && hasWaitingReportsUnder(run!)) return false;
		if (isClubbableHumanMessage(item, direction)) {
			if (queued) return false;
			if (item.turnId && queuedPromptActions?.get(item.turnId)?.waits) return false;
			if (item.turnId && messageEdit?.turnId === item.turnId) return false;
			if (direction === "below") {
				if (item.id === loginNoteMessageId) return false;
				if (item.turnId && onActivateBranch && branchPoints.has(item.turnId)) return false;
			}
			return true;
		}
		return direction === "above" ? isClubbableHumanSteerAbove(item) : isClubbableHumanSteer(item);
	};
	const sentUpdates = (run: TimelineRun) => {
		const item = run.kind === "single" ? run.items[0] : undefined;
		const updates = workerUpdates && !hideWakeTurns && item && !isUserQueuePrompt(item) ? workerUpdatesOf(item) : [];
		return updates.length > 0 && updates[0]?.state === undefined && !batched?.under.get(item!.id)?.length ? updates : undefined;
	};
	const renderWorkerRuns = (
		list: readonly TimelineRun[],
		edge?: { joinedAboveFirst?: boolean; joinedBelowLast?: boolean },
	): ReactNode[] => {
		const out: ReactNode[] = [];
		for (let start = 0; start < list.length;) {
			let end = start;
			while (end < list.length && sentUpdates(list[end]!)) end += 1;
			if (end - start < 2) {
				const current = list[start]!;
				const prev = start > 0 ? list[start - 1] : undefined;
				const next = list[start + 1];
				const currentCanAbove = userRunCanJoin(current, "above");
				const currentCanBelow = userRunCanJoin(current, "below");
				const siblingJoinedAbove = Boolean(
					prev && currentCanAbove && userRunCanJoin(prev, "below") && canClubUserPair(prev.items[0]!, current.items[0]!),
				);
				const turnJoinedAbove = Boolean(start === 0 && edge?.joinedAboveFirst && currentCanAbove);
				const siblingJoinedBelow = Boolean(
					next && currentCanBelow && userRunCanJoin(next, "above") && canClubUserPair(current.items[0]!, next.items[0]!),
				);
				const turnJoinedBelow = Boolean(start === list.length - 1 && edge?.joinedBelowLast && currentCanBelow);
				const joinedAbove = siblingJoinedAbove || turnJoinedAbove;
				const joinedBelow = siblingJoinedBelow || turnJoinedBelow;
				const userCluster = joinedAbove || joinedBelow
					? { joinedAbove, compactGapAbove: siblingJoinedAbove, joinedBelow }
					: undefined;
				out.push(...[renderWorkerRun(current, userCluster)].flat());
				start += 1;
				continue;
			}
			const sent = list.slice(start, end);
			const keys = sent.map((run) => `${group.key}:sent:${run.key}`);
			out.push(
				<BackgroundUpdates
					key={keys[0]}
					turns={sent.map((run) => ({ at: run.items[0]!.createdAt, updates: sentUpdates(run)! }))}
					open={keys.some((key) => activityDisclosureOverrides[key])}
					onOpenChange={(open) => keys.forEach((key) => onActivityDisclosureChange(key, open))}
				>
					<WorkerUpdateRows updates={sent.flatMap((run) => sentUpdates(run)!)} timeOnly />
				</BackgroundUpdates>,
			);
			start = end;
		}
		return out;
	};
	const leadingRuns = group.responseSwitch ? humanRuns.slice(1) : humanRuns;
	const humanEndsTurn = joinedBelowTurn && !group.outcome && workedRuns.length === 0 && !finalRun && belowReplyRuns.length === 0;
	const body: ReactNode[] = renderWorkerRuns(leadingRuns, {
		joinedAboveFirst: joinedAboveTurn && !group.responseSwitch,
		joinedBelowLast: humanEndsTurn,
	});
	if (group.responseSwitch) {
		body.unshift(<ProviderSwitchMarker key="response-switch" activity={group.responseSwitch}
			response={group.live ? "resuming" : group.outcome?.state === "completed" ? "resumed" : undefined} />);
	}
	const tail = workedRuns.at(-1);
	const tailIsReply = group.live && tail !== undefined && isReplyRun(tail);
	const tailItem = tail?.items[0];
	const quiet = hideWakeTurns && !group.awaited;
	const typing = Boolean(quiet && tailIsReply && tailItem?.kind === "message" && tailItem.streaming && !rendersNothing(tail!));
	const showsLiveRow = Boolean(group.live) && !group.liveRowElsewhere && (!quiet || typing || Boolean(group.liveStartupLabel || group.liveProviderFailure));
	const planStep = group.live && !quiet ? group.plan?.steps.find((step) => step.status === "in_progress")?.text?.trim() || undefined : undefined;
	const replyReplacesStatus = !quiet && !group.answered && bubbleReplies && tailIsReply && !rendersNothing(tail) && !planStep &&
		!liveRowTaken && !liveCompaction && !group.blocked && !currentTask && (!liveStep || !stepInProgress(liveStep));
	// The live row sits at the end of the turn, under what the agent has written so
	// far, where the reader is already looking: orb, current step, timer. A provider
	// retry shows in the same row. The setup checklist shares it too, so the handoff
	// from setup to work does not move anything.
	const idleTask = group.responseSwitch ? t("status.working") : tailIsReply ? undefined : "Thinking";
	const workingRow =
		(startup || showsLiveRow) && (liveRowOnly || !group.liveRowBelow) ? (
			<LiveResponseStatus
				entranceKey={`live:${group.key}`}
				startedAt={group.liveStartedAt}
				startupLabel={startup ? startupStatusLabel(startup, t) : group.liveStartupLabel}
				failed={startup?.failed}
				typing={typing}
				// Between steps the agent is still working out what to do next, so the row
				// says "Thinking" beside the loader rather than only a timer. A turn waiting
				// on the reader's answer is not thinking, and one writing its reply is
				// writing, so both keep the timer alone.
				task={quiet ? undefined : liveTask ? liveTaskLabel(liveTask) : group.live && !group.blocked ? idleTask : undefined}
				step={quiet ? undefined : liveStep}
				call={quiet ? undefined : botCall}
				planStep={planStep}
				stepStartedAt={stepStartedAt}
				blocked={group.live && group.blocked}
				compaction={quiet ? undefined : liveCompaction}
				reconnect={group.liveProviderFailure ? reconnectCopy(group.liveProviderFailure) : undefined}
				startupPeek={startup && !startup.failed && startup.steps.length > 0 ? <SessionStartup {...startup} /> : undefined}
			>
				{startup?.failed ? <SessionStartup {...startup} /> : null}
			</LiveResponseStatus>
		) : null;
	const workingAboveReply = group.responseSwitch && !bubbleReplies && !liveRowOnly;
	if (workingAboveReply && workingRow) body.push(<div key="response-working">{workingRow}</div>);
	const outcome = group.outcome;
	// "Worked for" heads every settled turn with how long it ran. With work to fold it
	// is the fold, opening onto the steps; a turn that went straight to its answer has
	// nothing to open, so it is the same words without the chevron. No blank row is
	// reserved for it while the turn runs: as the turn settles it fades in and
	// restoreSettle FLIP-animates the rows below into their new positions on the
	// compositor thread, so the space opens smoothly without layout thrashing. A
	// settled turn loaded from history mounts it without the fade.
	const disclosureKey = `${group.key}:worked`;
	const workedDurationMs = outcome?.durationMs !== undefined && outcome.durationMs > 0 ? outcome.durationMs : undefined;
	// Each worker the turn spawned is a row in the spawn tree under it, from the moment
	// the daemon records the spawn until the worker answers, so it stays out of the fold.
	// One that ended without answering keeps its row only until the next turn.
	// `ao spawn` output still names the workers a daemon too old to record the spawn started.
	const recordedSpawns = group.items.flatMap((item) => spawnedWorker(item) ?? []);
	const commandSpawns = workerUpdates && outcome ? spawnedSessionIds(group.items) : [];
	// The tree goes with its last waiting worker, so the reply keeps no empty space for it.
	// A bubbles chat (a bot's) hides the workers' reports, so its tree keeps every worker the turn started.
	// A recorded worker is drawn from its record alone, which can be in another part of a split turn.
	const unrecordedSpawns = commandSpawns.filter((id) => !updateIndex?.spawnRecorded.has(id));
	const waitingWorkers = bubbleReplies ? waitingSpawns(recordedSpawns, unrecordedSpawns, null) : waitingSpawns(recordedSpawns, commandSpawns, updateIndex, endedSpawns);
	const spawnTree = waitingWorkers.length === 0 || bubbleReplies ? null : <SpawnedAgents key="spawned" spawns={waitingWorkers} />;
	// In a bubbles chat a worker's card sits where the bot started it, so what the bot
	// says afterwards reads below the card. One with no record of when goes last.
	let cardsLeft = bubbleReplies ? waitingWorkers.filter((spawn) => !isRoutineWorker(spawn)) : [];
	const spawnCards = (spawns: readonly SpawnedWorker[]) => <SpawnedAgentsBubble key={`spawned:${spawns[0]!.sessionId}`} spawns={spawns} />;
	const cardsBefore = (run: TimelineRun): ReactNode[] => {
		const at = group.items.findIndex((item) => item.id === run.items[0]?.id);
		const due = cardsLeft.filter((spawn) => {
			const started = group.items.findIndex((item) => spawnedWorker(item)?.sessionId === spawn.sessionId);
			return started >= 0 && started < at;
		});
		if (due.length === 0) return [];
		cardsLeft = cardsLeft.filter((spawn) => !due.includes(spawn));
		return [spawnCards(due)];
	};
	const renderRunsWithCards = (
		list: readonly TimelineRun[],
		edge?: { joinedAboveFirst?: boolean; joinedBelowLast?: boolean },
	): ReactNode[] => {
		const out: ReactNode[] = [];
		let from = 0;
		list.forEach((run, index) => {
			const cards = cardsLeft.length > 0 ? cardsBefore(run) : [];
			if (cards.length === 0) return;
			out.push(...renderWorkerRuns(list.slice(from, index)), ...cards);
			from = index;
		});
		return [...out, ...renderWorkerRuns(list.slice(from), edge)];
	};
	const finalReply = finalRun?.kind === "single" && finalRun.items[0]?.kind === "message" && finalRun.items[0].role === "assistant";
	const hasFoldedWork = foldedRuns.length > 0;
	const foldedWork = (): ReactNode[] => renderWorkerRuns(foldedRuns);
	const emptyEarlierSegment = Boolean(group.earlierSegment && !hasFoldedWork && noticeRuns.length === 0 && !finalRun);
	const showsWorked = Boolean(
		// A message refused for its login did no work, so it gets no "Worked for".
		// A bubbles chat never has one: it shows what the bot says, never its steps.
		outcome && !emptyEarlierSegment && !onlyRead && !loginNoteMessageId && !bubbleReplies && (hasFoldedWork || workedDurationMs !== undefined),
	);
	body.push(
		<AnimatePresence key="turn-worked" initial={false}>
			{outcome && showsWorked ? (
				<motion.div
					key="turn-worked-summary"
					// A turn that settled while the window was hidden is already settled
					// when the reader returns; its fade would only start then.
					initial={pageHidden() || group.splitBySteer ? false : { opacity: 0 }}
					animate={{ opacity: 1 }}
					transition={{ duration: reducedMotion || group.splitBySteer ? 0 : MOTION_S.slow, ease: EASE_OUT }}
					data-turn-worked=""
				>
					<TurnWorkSummary
						durationMs={workedDurationMs}
						open={Boolean(activityDisclosureOverrides[disclosureKey])}
						onOpenChange={(open) => onActivityDisclosureChange(disclosureKey, open)}
					>
						{hasFoldedWork ? foldedWork() : undefined}
					</TurnWorkSummary>
				</motion.div>
			) : null}
		</AnimatePresence>,
	);
	// While the agent works, its steps draw in the conversation itself as they arrive,
	// with no scroll box of their own. They go straight into the turn's flat list, so
	// a step keeps its element as later ones land under it and an image the reader
	// opened from it stays open. Once the turn settles they fold beneath "Worked for".
	// A bubbles chat keeps the steps out of it: the live row names the one under way,
	// and only what is said (replies, steers, questions and errors) and the subagents it starts show while it works.
	if (!outcome) body.push(...renderRunsWithCards(
		bubbleReplies ? workedRuns.filter((run) => isHumanRun(run.items[0]) || isNoticeRun(run, LIVE_BUBBLES) || isReplyRun(run) || isPendingQuestionRun(run, true) || run.kind === "subagents") : workedRuns,
		{ joinedBelowLast: joinedBelowTurn && !finalRun && belowReplyRuns.length === 0 },
	));
	// Settled steers still carry the reports they delivered.
	const askedAfterReply = (run: TimelineRun) => {
		const item = run.items[0];
		return finalRun !== undefined && item?.kind === "activity" && item.activityKind === "user_input" && item.sequence > finalRun.items[0]!.sequence;
	};
	if (outcome) body.push(...renderRunsWithCards(noticeRuns.filter((run) => !askedAfterReply(run))));
	// Under the reply, so the reply streams in above the tree, and above the reply's
	// copy and undo row, which belongs to the whole turn.
	if (finalRun) body.push(...cardsBefore(finalRun), finalReply && spawnTree ? renderSingleRun(finalRun, spawnTree) : renderRun(finalRun));
	if (outcome) body.push(...renderRunsWithCards(noticeRuns.filter(askedAfterReply)));
	if (spawnTree && !finalReply) body.push(spawnTree);
	body.push(...renderWorkerRuns(belowReplyRuns));
	const endsTurn = Boolean(outcome) && !group.earlierSegment;
	if (endsTurn) for (const kind of turnFollowUps.fired) body.push(<FollowUpFiredLabel key={`turn-${kind}-fired`} kind={kind} />);
	if (endsTurn && turnFollowUps.set.length > 0) body.push(<TurnFollowUpLines key="turn-follow-ups" followUps={turnFollowUps.set} hinted={turnFollowUps.hinted} />);
	if (cardsLeft.length > 0) body.push(spawnCards(cardsLeft));
	const commandRuns = !bubbleReplies ? [] : group.items.flatMap((item) => {
		if (item.kind !== "activity" || item.activityKind !== "command" || (item.status !== "completed" && item.status !== "failed")) return [];
		const command = (ranCommand(item.detail) ?? item.detail?.command)?.trim();
		return command ? [{ command, failed: item.status === "failed" }] : [];
	});
	const showResults = group.outcome?.state === "completed" && Boolean(copyableMessageId);
	return (
		<TurnCommandRuns.Provider value={commandRuns}>
		{/* Positioned, so the live row that popLayout lifts out of the flow as the turn
		    settles fades where it was rather than against some outer ancestor. */}
		<div className="relative flex min-w-0 flex-col gap-2.5" data-bubble-stack={bubbleReplies ? "" : undefined}>
			<TurnResults
				diff={showResults ? group.diff : undefined}
				reportedArtifacts={showResults ? group.artifacts : undefined}
				items={group.items}
				onReview={onOpenFiles}
				onOpenFile={onOpenFile}
				onOpenArtifact={onOpenArtifact}
			>
			{liveRowOnly ? null : body}
			{reserveWorkingRow && bubbleReplies && !workingRow && group.items.some((item) =>
				item.kind === "message" && (item.delivery === "sending" || item.delivery === "accepted")
			) ? <div aria-hidden="true" className="bot-working-label chat-bubble invisible text-sm leading-body-md">&nbsp;</div> : null}
			{/* The live row comes straight after the steps, so the step it names sits
			    under the work it continues, and the plan reads below it. Once the turn
			    settles the row fades away and "Worked for" takes over at the top of the
			    turn. */}
			{/* popLayout lifts the leaving row out of the flow at once, so the action row
			    that takes its place sits where it was instead of waiting for a collapse. */}
			{!workingAboveReply && !replyReplacesStatus && (!group.liveRowElsewhere || startup) && (liveRowOnly || !group.liveRowBelow) && !group.splitBySteer ? (
				<AnimatePresence initial={false} mode="popLayout">
					{workingRow ? (
						<LiveRowPresence
							key="turn-working"
							reducedMotion={Boolean(reducedMotion)}
							// Under a reply, sit where that reply's action row will (its 4px
							// gap, not the turn's 10px).
							className={cn("overflow-hidden", tailIsReply && !liveRowOnly && "-mt-1.5")}
						>
							{workingRow}
						</LiveRowPresence>
					) : null}
				</AnimatePresence>
			) : null}
			{/* Both of these are current state of the turn rather than steps in it, which
			    is why they sit at its end, under the live row: a checklist that ticks
			    itself off and a file list that grows both change while the reader
			    watches, and at the end of a turn neither pushes anything the reader is
			    already looking at. */}
			{group.plan && !bubbleReplies && !liveRowOnly ? (
				<TurnPlan
					plan={group.plan}
					live={group.live && !quiet}
					stopped={Boolean(group.outcome && group.outcome.state !== "completed" && group.outcome.state !== "recovered")}
					stateKey={group.turnId}
				/>
			) : null}
			</TurnResults>
			{/* No assistant prose to hang the undo on — still offer it so a tool-only
			    turn is not stuck without a way back. A stopped or failed turn carries
			    it on its outcome's row instead. One whose compaction row already said
			    why it failed has no outcome, so its Retry is here too, or on its
			    answer's row when it has one. */}
			{!copyableMessageId && !group.live && !endsWithOutcome && (canRollback || compactionRetry) ? (
				<TurnActions
					retry={compactionRetry}
					onRollback={canRollback ? () => onRollback(group.turnId as string) : undefined}
					rollbackDisabled={rollbackDisabled}
				/>
			) : null}
			{group.switchPending && !liveRowOnly ? <ProviderSwitchMarker activity={{ createdAt: group.outcome?.completedAt ?? "", detail: { event: "provider_switch", switching: true } }} /> : null}
			{group.outcome && group.outcome.state !== "completed" && endsWithOutcome && !loginNoteMessageId ? (
				<TurnOutcome
					state={group.outcome.state}
					sessionEnded={group.outcome.sessionEnded}
					stoppedBy={group.outcome.stoppedBy}
					error={group.outcome.error}
					failureCode={group.outcome.failureCode}
					onConfigure={harness === "deepseek-harness" && group.outcome.failureCode === "provider_key_missing"
						? () => useUiStore.getState().openGlobalSettings("harness", { focusAgentId: harness, ...(hostId ? { hostId } : {}), harnessView: "local", preserveProject: true, startLogin: true })
						: undefined}
					login={login}
					usageLimit={group.outcome.usageLimit}
					retry={group.outcome.state === "failed" ? retry : undefined}
					copyText={copyableMessage?.text}
					onRollback={canRollback ? () => onRollback(group.turnId as string) : undefined}
					rollbackDisabled={rollbackDisabled}
					timestamp={copyableMessage?.createdAt}
				/>
			) : null}
		</div>
		</TurnCommandRuns.Provider>
	);
});

const TimelineItem = memo(function TimelineItem({
	item,
	harness,
	sessionId,
	apiBaseUrl,
	onDecide,
	onEditHumanMessage,
	messageEdit,
	onStartMessageEdit,
	onUpdateMessageEdit,
	onCancelMessageEdit,
	onAbandonEditRecovery,
	onSubmitMessageEdit,
	editPending,
	editSendBlocked,
	editRecoveryLabel,
	editBusy,
	editError,
	branchPoints,
	editableTurns,
	onActivateBranch,
	activateBranchPending,
	activateBranchDisabled,
	activateBranchTarget,
	activateBranchError,
	busy,
	queued,
	showCopy,
	live,
	settled,
	onRollback,
	rollbackDisabled,
	retry,
	onSelectAnnotation,
	status,
	beforeActions,
	userJoinedAbove,
	userCompactGapAbove,
	userJoinedBelow,
	pullRequestBurst,
	disclosureKey,
	disclosureOpen = false,
	onDisclosureChange,
}: {
	item: ConversationItem;
	harness?: string;
	sessionId: string;
	apiBaseUrl: string | null;
	onDecide?: (requestId: string, decisionId: string) => void;
	onEditHumanMessage?: ChatWorkspaceProps["onEditMessage"];
	messageEdit?: MessageEditDraft;
	onStartMessageEdit: (message: ConversationMessage) => void;
	onUpdateMessageEdit: (text: string) => void;
	onCancelMessageEdit: () => void;
	onAbandonEditRecovery?: () => void;
	onSubmitMessageEdit: (text: string) => Promise<void>;
	editPending?: boolean;
	editSendBlocked?: boolean;
	editRecoveryLabel?: string;
	editBusy?: boolean;
	editError?: string;
	branchPoints: Map<string, ConversationBranchPoint>;
	editableTurns: Set<string>;
	onActivateBranch?: (branchId: string) => Promise<unknown> | void;
	activateBranchPending?: boolean;
	activateBranchDisabled?: boolean;
	activateBranchTarget?: string;
	activateBranchError?: string;
	busy?: boolean;
	/**
	 * The enclosing turn was recorded but not yet sent, so a waiting message can say
	 * so. A group is one turn, so this holds for every item in it.
	 */
	queued?: boolean;
	/** This is the final assistant response of a turn that has finished. */
	showCopy?: boolean;
	live?: boolean;
	settled?: boolean;
	/** Undo this finished turn from the answer that owns its copy action. */
	onRollback?: () => void;
	/** Keep the action row mounted while another turn is running. */
	rollbackDisabled?: boolean;
	/** Retry the failed turn from the answer that owns its action row. */
	retry?: TurnOutcomeRetryControl;
	onSelectAnnotation?: (annotation: { text: string; snapshot?: ChatExcerptSnapshot; messageId?: string; revision?: number }) => void;
	/** Where a human message stands, leading the row under its bubble. */
	status?: ReactNode;
	/** What an answer introduced, between its prose and its action row. */
	beforeActions?: ReactNode;
	userJoinedAbove?: boolean;
	userCompactGapAbove?: boolean;
	userJoinedBelow?: boolean;
	/** This message's PR feedback burst (see `pullRequestBursts`): the messages it draws for, or null when another draws it. */
	pullRequestBurst?: readonly ConversationMessage[] | null;
	/** Where this row's open state is kept, so Find can open an opening brief that holds a match. */
	disclosureKey?: string;
	disclosureOpen?: boolean;
	onDisclosureChange?: (key: string, open: boolean) => void;
}) {
	// A bot's chat (drawn as bubbles) offers no Edit on the user's messages.
	const bubbleChat = useContext(BubbleReplies);
	const hasCommentMarkers = Boolean(useContext(CommentMarkersContext));
	const wrapCompactGap = !bubbleChat && Boolean(userCompactGapAbove) && hasCommentMarkers && item.sequence !== undefined;
	if (item.kind === "message") {
		if (item.role === "assistant") {
			return (
				<CommentTarget finished={!item.streaming && !live} kind="agent_message" sequence={item.sequence} text={item.text}>
					<AssistantMessage
						message={item}
						showCopy={showCopy}
						live={live}
						settled={settled}
						onRollback={onRollback}
						rollbackDisabled={rollbackDisabled}
						beforeActions={beforeActions}
						retry={retry}
					/>
				</CommentTarget>
			);
		}
		// A continue after a stop reaches the agent as a message, but the user did
		// not write it: mark where the turn picked back up instead of a bubble.
		if (item.continuation) return <ContinuedMarker />;
		// A user-role message that did not come from this human is an automation or
		// worker relay, and is attributed differently. So is one an outside tool
		// sent through the API, which AO can store as the human's.
		if (item.origin === "human" && !relayedVia(item)) {
			const editAvailable = Boolean(
				!bubbleChat && item.editAvailable && item.turnId && editableTurns.has(item.turnId) && onEditHumanMessage,
			);
			// An edit opened before the chat turned to bubbles waits, draft kept, until it turns back.
			const editing = !bubbleChat && Boolean(item.turnId && messageEdit?.turnId === item.turnId);
			const human = (
				<CommentTarget
					asideId={item.asideId}
					authorName={item.authorName}
					className={wrapCompactGap ? "-mt-1.5" : undefined}
					finished={!queued && !editing && (item.delivery === undefined || item.delivery === "accepted")}
					kind="user_message"
					sequence={item.sequence}
					text={item.text}
				>
				<HumanMessage
					message={item}
					sessionId={sessionId}
					apiBaseUrl={apiBaseUrl}
					queued={queued}
					onEdit={editAvailable ? (_turnID, text) => onSubmitMessageEdit(text) : undefined}
					editing={editing}
					editText={editing ? messageEdit?.text : undefined}
					onEditStart={editAvailable ? () => onStartMessageEdit(item) : undefined}
					onEditDraftChange={onUpdateMessageEdit}
					onEditCancel={onCancelMessageEdit}
					onEditAbandonRecovery={onAbandonEditRecovery}
					editPending={editPending}
					editSendBlocked={editSendBlocked}
					editRecoveryLabel={editRecoveryLabel}
					editBusy={editBusy}
					editError={editError}
					branchPoint={item.turnId ? branchPoints.get(item.turnId) : undefined}
					onActivateBranch={onActivateBranch}
					activateBranchPending={activateBranchPending}
					activateBranchDisabled={activateBranchDisabled}
					activateBranchTarget={activateBranchTarget}
					activateBranchError={activateBranchError}
					onSelectAnnotation={onSelectAnnotation}
					status={status}
					joinedAbove={userJoinedAbove}
					compactGapAbove={wrapCompactGap ? false : userCompactGapAbove}
					joinedBelow={userJoinedBelow}
				/>
				</CommentTarget>
			);
			if (!isOpeningBrief(item) || editing) return human;
			return (
				<OpeningBrief
					message={item}
					queued={queued}
					status={status}
					open={disclosureOpen}
					onOpenChange={(open) => disclosureKey && onDisclosureChange?.(disclosureKey, open)}
				/>
			);
		}
		// The note that asks a new orchestrator to open its chat is for the agent only.
		if (isOrchestratorGreetingNote(item)) return null;
		// An earlier message of its PR feedback burst draws this one.
		if (pullRequestBurst === null) return null;
		// The row is the message's focus target, so a search hit or a link to the
		// message (a PR event, a notice) lands on it like any other message.
		return (
			<div className="min-w-0" data-chat-focus-id={item.id}>
				<FromAgent item={item} queued={queued} status={status}>
					<AutomationMessage message={item} queued={queued} burst={pullRequestBurst} fallback={<OriginMessage message={item} queued={queued} />} />
				</FromAgent>
			</div>
		);
	}
	if (item.activityKind === "approval") {
		// Pending approval owns the composer. Keeping it in the grouping model still
		// marks the live turn as blocked, while omitting the timeline card itself.
		if (item.status === "pending") return null;
		return <ApprovalCard activity={item} onDecide={onDecide} busy={busy} />;
	}
	if (item.activityKind === "user_input") {
		return item.status === "pending" ? <PendingBotQuestion activity={item} /> : <ElicitationHistory activity={item} harness={harness} />;
	}
	if (isCompaction(item)) {
		return <CompactionMarker activity={item} />;
	}
	if (item.detail?.event === "provider_switch" || item.detail?.event === "context_reset") {
		return item.detail.event === "provider_switch" && item.detail.silent ? null : <ProviderSwitchMarker activity={item} />;
	}
	if (item.activityKind === "system" && item.detail?.event === "orchestrator.v2") {
		return <OrchestratorV2Marker activity={item} />;
	}
	if (item.activityKind === "system" && item.detail?.event === "orchestrator.v1") {
		return <OrchestratorV1Marker />;
	}
	// Read by the event, not the kind: a steer is stored as a `system` activity
	// because that is AO's only durable write that can attach to a turn in flight,
	// but it is the user speaking and the timeline shows it that way.
	if (isSteer(item)) {
		const annotations = steeredBrowserFeedback(item);
		const automation = annotations ? null : steeredAutomationOf(item);
		return (
			<FromAgent item={item}>
				{annotations ? (
					<SteeredBrowserFeedback annotations={annotations} />
				) : automation ? (
					<SteeredAutomation activity={item} automation={automation} />
				) : (
					<CommentTarget asideId={item.detail?.asideId} className={wrapCompactGap ? "-mt-1.5" : undefined} finished kind="steer" sequence={item.sequence} text={item.detail?.text ?? ""}>
						<SteerMessage
							activity={item}
							sessionId={sessionId}
							apiBaseUrl={apiBaseUrl}
							onSelectAnnotation={onSelectAnnotation}
							joinedAbove={userJoinedAbove}
							compactGapAbove={wrapCompactGap ? false : userCompactGapAbove}
							hideFooter={userJoinedBelow}
						/>
					</CommentTarget>
				)}
			</FromAgent>
		);
	}
	// A plan no turn holds: work the agent did on its own after a turn ended, or a
	// provider turn AO never correlated. The turn-level checklist cannot show it, so
	// the row carries it. AO cannot tell when such work stops, so its step never spins.
	if (item.activityKind === "plan") {
		if (bubbleChat) return null;
		const plan = activityPlan(item);
		return plan ? <TurnPlan plan={plan} stateKey={item.id} earlier={item.detail?.earlier === true} /> : <ActivityRow activity={item} />;
	}
	return <ActivityRow activity={item} />;
});

/* -------------------------------------------------------------------------- */
/* identity                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * A human message keeps one key from the moment it is sent. The local echo carries the
 * sender's `clientMessageId` and the daemon row echoes it back, so swapping one for the
 * other keeps the same React node instead of unmounting and replaying the entrance.
 */
const itemKey = (item: ConversationItem): string =>
	item.kind === "message" && item.role === "user" && item.clientMessageId
		? `client:${item.clientMessageId}`
		: item.id;

const isSilentProviderSwitch = (item: ConversationItem): boolean =>
	item.kind === "activity" && item.detail?.event === "provider_switch" && Boolean(item.detail.silent);

/**
 * The daemon's "Switched" line takes the id of the optimistic one above the same message,
 * so React keeps the node and its label morphs from "Switching…" to "Switched". The line
 * can arrive before its message does; it then takes the id of the echo still showing.
 */
/** The pending question a chat asks in the timeline (BotQuestion); any other stays in the dock. */
function PendingBotQuestion({ activity }: { activity: ConversationActivity }) {
	const question = useContext(BotQuestion);
	if (question?.id !== activity.id) return null;
	const offer = reviewOffer(activity);
	if (offer) return <ReviewQuestionCard key={activity.id} activity={activity} offer={offer} onResolve={question.onResolve} />;
	return <BotQuestionCard key={activity.id} activity={activity} harness={question.harness} draftScope={question.draftScope} onResolve={question.onResolve} />;
}

/**
 * One turn group's look. A bot's chat draws bubbles only in the bot's stretch.
 * The orchestrator's own chat (`look` set) draws that stretch as the bot's chat
 * drew it: its face, its bubbles, no turn changes and Copy alone under a reply.
 * A bot's chat draws the orchestrator's stretch with its turn changes, as V1 did.
 */
function BotEraGroup({ look, bot, bubbles, children }: { look: { face: ReactNode; bubbles: boolean } | undefined; bot: boolean; bubbles: boolean; children: ReactNode }) {
	if (!look && !bot) {
		return (
			<HideTurnChanges.Provider value={false}>
				<LiveWorkingMarkOverride.Provider value={undefined}>
					<BubbleReplies.Provider value={false}>{children}</BubbleReplies.Provider>
				</LiveWorkingMarkOverride.Provider>
			</HideTurnChanges.Provider>
		);
	}
	if (!look) return <BubbleReplies.Provider value={bubbles}>{children}</BubbleReplies.Provider>;
	if (!bot) return <>{children}</>;
	return (
		<LiveWorkingMarkOverride.Provider value={look.face}>
			<TurnActionsCopyOnly.Provider value>
				<HideTurnChanges.Provider value>
					<BubbleReplies.Provider value={look.bubbles}>{children}</BubbleReplies.Provider>
				</HideTurnChanges.Provider>
			</TurnActionsCopyOnly.Provider>
		</LiveWorkingMarkOverride.Provider>
	);
}

function withResponseSwitches(groups: TimelineGroup[], snapshot: ConversationSnapshot): TimelineGroup[] {
	let harness = snapshot.harness;
	for (let index = groups.length - 1; index >= 0; index--) {
		const group = groups[index]!;
		const first = group.items[0];
		if (snapshot.switchingTurnId && group.turnId === snapshot.switchingTurnId && group.outcome?.state === "interrupted" && !group.switchReplacesOutcome) {
			const next = groups[index + 1]?.items[0];
			group.switchReplacesOutcome = true;
			group.switchPending = !(next?.kind === "activity" && next.detail?.event === "provider_switch");
		}
		for (let i = group.items.length - 1; i >= 0; i--) {
			const item = group.items[i];
			if (item?.kind === "activity" && item.detail?.event === "provider_switch") harness = item.detail.sourceHarness ?? harness;
		}
		if (first?.kind !== "message" || !first.continuation || !first.clientMessageId?.startsWith("switch-continue:")) continue;
		const previous = groups[index - 1];
		const marker = previous?.items.at(-1);
		if (previous && marker?.kind === "activity" && marker.detail?.event === "provider_switch" && marker.id === `local-switch:${first.clientMessageId}`) {
			group.responseSwitch = marker;
			harness = marker.detail.sourceHarness ?? harness;
			if (previous.items.length === 1) {
				index -= 1;
				groups.splice(index, 1);
			} else {
				previous.items = previous.items.slice(0, -1);
			}
		}
		const source = groups[index - 1];
		if (source?.outcome?.state !== "interrupted") continue;
		source.switchReplacesOutcome = true;
		if (group.responseSwitch) continue;
		const from = snapshot.turns.find((turn) => turn.id === source.turnId);
		const to = snapshot.turns.find((turn) => turn.id === group.turnId);
		group.responseSwitch = {
			createdAt: first.createdAt,
			detail: {
				event: "provider_switch",
				sourceHarness: harness,
				targetHarness: harness,
				sourceModel: from?.model,
				targetModel: to?.model,
				targetEffort: to?.reasoningEffort,
			},
		};
	}
	return groups;
}

function withSwitchMarkerKeys(items: ConversationItem[], echoes: readonly ConversationLocalEcho[]): ConversationItem[] {
	const nextMessageId = (marker: ConversationItem) => {
		let next: ConversationMessage | undefined;
		for (const candidate of items) {
			if (candidate.kind !== "message" || candidate.role !== "user" || !candidate.clientMessageId) continue;
			if (candidate.sequence > marker.sequence && (!next || candidate.sequence < next.sequence)) next = candidate;
		}
		if (next?.clientMessageId || marker.kind !== "activity") return next?.clientMessageId;
		return echoes.find(({ providerSwitch: sent }) =>
			sent !== undefined && sent.targetHarness === marker.detail?.targetHarness && marker.sequence > sent.afterSequence,
		)?.clientMessageId;
	};
	const isMarker = (item: ConversationItem) => item.kind === "activity" && (item.detail?.event === "provider_switch" || item.detail?.event === "context_reset") && (item.detail.event === "context_reset" || !item.detail.silent);
	// Only the marker nearest before a message was drawn with it (a failed switch, then another, leaves two).
	const nearest = new Map<string, number>();
	for (const item of items) {
		const id = isMarker(item) ? nextMessageId(item) : undefined;
		if (id && item.sequence > (nearest.get(id) ?? -Infinity)) nearest.set(id, item.sequence);
	}
	return items.map((item) => {
		const id = isMarker(item) ? nextMessageId(item) : undefined;
		return id && nearest.get(id) === item.sequence ? { ...item, id: `local-switch:${id}` } : item;
	});
}

/** A message sent with a switch shows the "Switched" line above it at once, until the daemon's arrives. */
function withLocalSwitchMarker(echo: ConversationLocalEcho, items: ConversationItem[], message: ConversationMessage): ConversationItem[] {
	const sent = echo.providerSwitch;
	const switchArrived = sent && items.some(
		(item) =>
			item.kind === "activity" &&
			(item.detail?.event === "provider_switch" || item.detail?.event === "context_reset") &&
			!item.detail.silent &&
			item.detail.targetHarness === sent.targetHarness &&
			item.sequence > sent.afterSequence,
	);
	if (!sent || switchArrived) return [message];
	const { afterSequence: _afterSequence, ...display } = sent;
	const marker: ConversationActivity = {
		kind: "activity",
		id: `local-switch:${echo.clientMessageId}`,
		sequence: message.sequence - 0.005,
		revision: 0,
		activityKind: "system",
		status: "completed",
		summary: "Switched agent",
		createdAt: echo.createdAt,
		detail: { event: "provider_switch", ...display, switching: true },
	};
	return [marker, message];
}

const NO_TURN_IDS: ReadonlySet<string> = new Set();
const NO_TIME_STAMPS: ReadonlySet<string> = new Set();

/** Whether a durable row is the one a local echo stands in for. */
function echoMatchesItem(
	echo: ConversationLocalEcho,
	item: ConversationItem,
	backgroundQueuedTurnIds: ReadonlySet<string>,
): boolean {
	if (isDeliveredSteer(item)) return Boolean(item.detail?.clientMessageId) && item.detail?.clientMessageId === echo.clientMessageId;
	if (item.kind !== "message" || item.role !== "user" || item.origin !== "human") return false;
	if (echo.opening) return true;
	// A background wake keeps its echo in the timeline while the durable turn sits queued.
	if (echo.turnId && backgroundQueuedTurnIds.has(echo.turnId) && item.turnId === echo.turnId) return false;
	if (item.clientMessageId) return item.clientMessageId === echo.clientMessageId;
	// Rows from a sender that supplied no key fall back to the turn id, then to text and time.
	if (echo.turnId) return item.turnId === echo.turnId;
	return item.text === echo.text && item.createdAt >= echo.createdAt;
}

/**
 * The messages Up and Down recall into the composer, oldest first: the human prompts
 * and steers the timeline shows as sent, then local echoes the daemon has not
 * returned yet. The daemon already leaves other branches out; rolled-back turns and
 * queued prompts, which the dock edits, are skipped here. A repeat of the message
 * before it is one stop, not two.
 */
function sentMessageHistory(
	snapshot: ConversationSnapshot,
	localEchos: readonly ConversationLocalEcho[],
	openingTurnId: string | undefined,
	backgroundQueuedTurnIds: ReadonlySet<string>,
): string[] {
	const skipped = hiddenTimelineTurnIds(snapshot);
	if (openingTurnId) skipped.delete(openingTurnId);
	for (const turn of snapshot.turns) if (turn.rolledBack) skipped.add(turn.id);
	const human = snapshot.items.filter(
		(item): item is ConversationMessage => item.kind === "message" && item.role === "user" && item.origin === "human",
	);
	const sent = [...human, ...snapshot.items.filter(isHumanSteer)]
		.filter((item) => !item.turnId || !skipped.has(item.turnId))
		.sort((a, b) => a.sequence - b.sequence);
	const texts = [
		...sent.map((item) => item.kind === "message" ? item.text : item.detail?.text ?? item.summary),
		...localEchos
			.filter((echo) => !echo.queued && !snapshot.items.some((item) => echoMatchesItem(echo, item, backgroundQueuedTurnIds)))
			.map((echo) => echo.text),
	];
	return texts.reduce<string[]>((history, text) => {
		// The body the bubble shows; AO's attachment and report footers are not the user's words.
		const body = stagedAttachmentParts(humanVisibleText(text)).body;
		if (body.trim() && body !== history.at(-1)) history.push(body);
		return history;
	}, []);
}
const groupKey = (group: TimelineGroup): string => group.key;

/**
 * Whether two groups say the same thing.
 *
 * A group carries more than its items: a turn's plan and its changed files are
 * current state that the daemon overwrites, and both move while the turn's items
 * stay exactly as they were. Comparing only the items would keep the previous
 * group object — and with it the previous plan — so a checklist would stop ticking
 * until something else in the turn happened to change.
 */
function sameGroup(a: TimelineGroup, b: TimelineGroup): boolean {
	return (
		a.anchor === b.anchor &&
		a.turnId === b.turnId &&
		a.live === b.live &&
		a.awaited === b.awaited &&
		a.answered === b.answered &&
		a.liveRowBelow === b.liveRowBelow &&
		a.liveRowElsewhere === b.liveRowElsewhere &&
		(a.liveRowOf === b.liveRowOf || Boolean(a.liveRowOf && b.liveRowOf && sameGroup(a.liveRowOf, b.liveRowOf))) &&
		a.switchReplacesOutcome === b.switchReplacesOutcome &&
		a.switchPending === b.switchPending &&
		sameContent(a.responseSwitch, b.responseSwitch) &&
		a.liveStartupLabel === b.liveStartupLabel &&
		a.rollbackable === b.rollbackable &&
		Boolean(a.earlierSegment) === Boolean(b.earlierSegment) &&
		Boolean(a.splitBySteer) === Boolean(b.splitBySteer) &&
		sameContent(a.outcome, b.outcome) &&
		sameContent(a.diff, b.diff) &&
		sameContent(a.plan, b.plan) &&
		sameSubagents(a.subagents, b.subagents) &&
		a.turnCompactions?.onLiveRow === b.turnCompactions?.onLiveRow &&
		a.turnCompactions?.liveRowGroup === b.turnCompactions?.liveRowGroup &&
		a.turnCompactions?.items.length === b.turnCompactions?.items.length &&
		(a.turnCompactions?.items.every((item, index) => item === b.turnCompactions!.items[index]) ?? true) &&
		a.items.length === b.items.length &&
		// The items are already identity-stable by the time a group is compared, so a
		// reference check here is exact and avoids walking their contents twice.
		a.items.every((item, index) => item === b.items[index]) &&
		a.folded?.kind === b.folded?.kind &&
		a.folded?.members.length === b.folded?.members.length &&
		(a.folded?.members.every((member, index) => member.key === b.folded!.members[index]!.key && sameGroup(member, b.folded!.members[index]!)) ?? true)
	);
}

const turnsIn = (group: TimelineGroup): TimelineGroup[] => group.folded?.members ?? [group];

function revealKeys(group: TimelineGroup, holds: (item: ConversationItem) => boolean): string[] {
	const member = group.folded?.members.find((candidate) => candidate.items.some(holds));
	const turn = member ?? group;
	const target = turn.items.find(holds);
	const inside = [`${turn.key}:worked`, ...(target ? [`${turn.key}:sent:${itemKey(target)}`] : [])];
	if (!member) return inside;
	const { kind } = group.folded!;
	if (member === bannerOf(group) && (kind === "failed" || !holds(member.items[0]!))) return inside;
	if (kind === "replaced") return [`${group.key}:open`, ...inside];
	return [`${member.key}:line`, `${member.key}:worker`, `${member.key}:open`, ...inside];
}

const isAccountFailure = (group: TimelineGroup) => Boolean(group.outcome && accountFailure(group.outcome));

const LOOSE_ACTIONS: Readonly<Record<string, "started" | "stopped">> = { "session.spawned": "started", "session.terminated": "stopped" };

function looseNotice(item: ConversationItem): "started" | "stopped" | "reset" | undefined {
	if (item.kind !== "activity" || outlived.has(item)) return undefined;
	if (item.activityKind === "system" && item.detail?.event === "context.reset") return "reset";
	return item.activityKind === "ao_action" && item.status === "completed" ? LOOSE_ACTIONS[aoActionName(item)] : undefined;
}

const isLooseNotices = (group: TimelineGroup) => !group.turnId && group.items.length > 0 && group.items.every((item) => looseNotice(item) !== undefined);

function bannerOf(group: TimelineGroup): TimelineGroup | undefined {
	const { kind, members } = group.folded!;
	if (kind === "failed") return members.at(-1);
	if (kind !== "background") return undefined;
	const last = members.findLast((member) => !isLooseNotices(member));
	return last && isAccountFailure(last) ? last : undefined;
}

function foldBackground(groups: readonly TimelineGroup[], index: WorkerUpdateIndex | null, endedSpawns: ReadonlySet<string>, known: ReadonlySet<string>, prior: ReadonlyMap<string, string>, carried: ReadonlyMap<string, readonly WorkerUpdate[]>, gap?: number, queued?: ReadonlySet<string>): TimelineGroup[] {
	const out: TimelineGroup[] = [];
	const used = new Set<string>();
	const held: TimelineGroup[] = [];
	let run: { kind: "background" | "waiting" | "failed"; key: string; members: TimelineGroup[] } | undefined;
	const close = () => {
		if (!run) return;
		const { kind, members } = run;
		const first = members[0]!;
		const fallback = `${kind}:${members.at(-1)!.key}`;
		const key = members.map((member) => prior.get(member.key)).find((carried) => carried?.startsWith(`${kind}:`) && !used.has(carried))
			?? (used.has(fallback) ? `${fallback}:${first.key}` : fallback);
		if (kind !== "failed" || members.length > 1) used.add(key);
		out.push(kind === "failed" && members.length === 1
			? first
			: { key, anchor: first.anchor, items: members.flatMap((member) => member.items), folded: { kind, members } });
		out.push(...held.splice(0));
		run = undefined;
	};
	const segments = new Map<string, number>();
	for (const group of groups) if (group.turnId) segments.set(group.turnId, (segments.get(group.turnId) ?? 0) + 1);
	const afterGap = gap === undefined ? undefined : groups.find((group) => group.items.some((item) => item.sequence >= gap));
	for (const group of groups) {
		if (group === afterGap) close();
		if (run?.kind === "background" && isLooseNotices(group)) {
			held.push(group);
			continue;
		}
		const outcome = group.turnId && !group.live && segments.get(group.turnId) === 1
			? group.outcome ?? (queued?.has(group.turnId) || !known.has(group.turnId) ? { state: "completed" as const } : undefined)
			: undefined;
		const { steps, live, stopped } = groupSubagents(group);
		const teamWorking = group.items.some((item) => isSubagentLaunch(item) && isUnfinished(readSubagent(item, steps.get(item.id) ?? [], live.has(item.id), stopped)));
		// A turn stays in view while a worker it spawned has not answered, as one does while
		// a subagent it launched works: the worker's line is under the reply until then. One
		// that ended before it answered keeps it until the next turn, since that line is where
		// the chat says so, and then lets the turn go.
		const spawnWaiting = waitingSpawns(group.items.flatMap((item) => spawnedWorker(item) ?? []), spawnedSessionIds(group.items), index, endedSpawns).length > 0;
		const judged = outcome && !teamWorking && !spawnWaiting ? turnStanding(group.items, outcome, index, carried, group.plan) : "yours";
		const standing = !group.turnId || !queued?.has(group.turnId) ? judged : judged === "background" ? "waiting" : "yours";
		if (standing !== "background" && standing !== "waiting" && standing !== "failed") {
			close();
			out.push(standing === "replaced"
				? { key: `replaced:${group.key}`, anchor: group.anchor, items: group.items, folded: { kind: "replaced", members: [group] } }
				: group);
			continue;
		}
		const key = standing === "failed" ? `failed:${outcome!.state}:${outcome!.failureCode ?? ""}:${(outcome!.error ?? "").replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|(?<![\w:.])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s?[AP]M)?(?![\w:])/gi, "")}` : standing;
		if (run?.key !== key) {
			close();
			run = { kind: standing, key, members: [] };
		}
		run.members.push(...held.splice(0), group);
	}
	close();
	return out;
}

const leadless = new WeakMap<TimelineGroup, TimelineGroup>();
function withoutLead(member: TimelineGroup): TimelineGroup {
	let body = leadless.get(member);
	if (!body) leadless.set(member, body = { ...member, items: member.items.slice(1), leadless: true });
	return body;
}

function backgroundRows(members: readonly TimelineGroup[], updatesOf: ReadonlyMap<TimelineGroup, readonly WorkerUpdate[]>) {
	const rows: { key: string; members: TimelineGroup[]; sender?: string; latest?: WorkerUpdate; at?: string; handled?: boolean; count: number }[] = [];
	const latest = new Map<string, WorkerUpdate>();
	for (const member of members) {
		const updates = updatesOf.get(member) ?? [];
		if (!isAccountFailure(member)) for (const update of updates) latest.set(senderOf(update), update);
		const senders = new Set(updates.map(senderOf));
		const sender = senders.size === 1 ? [...senders][0] : undefined;
		const at = sender === undefined ? -1 : rows.findIndex((row) => row.sender === sender);
		const row = at >= 0 ? rows.splice(at, 1)[0]! : { key: member.key, members: [], sender, count: 0 };
		row.members.push(member);
		if (sender !== undefined) {
			const handled = !isAccountFailure(member);
			if (handled || !row.handled) {
				row.latest = updates.at(-1);
				row.at = member.items[0]!.createdAt;
				row.handled = handled;
			}
			row.count += updates.length;
		}
		rows.push(row);
	}
	const tally: BackgroundTally = {};
	const add = (name: keyof BackgroundTally, count = 1) => { tally[name] = (tally[name] ?? 0) + count; };
	for (const { state } of latest.values()) {
		if (state === "done") add("done");
		else if (state === "needs_input") add("neededYou");
		else if (state === "stuck") add("stuck");
	}
	for (const member of members) {
		if (isAccountFailure(member)) add("notHandled", Math.max(1, updatesOf.get(member)?.length ?? 0));
		if (isLooseNotices(member)) for (const item of member.items) add(looseNotice(item)!);
	}
	return { rows, tally };
}

function FoldedTurns({ group, overrides, onOpenChange, renderTurn }: {
	group: TimelineGroup;
	overrides: Readonly<Record<string, boolean>>;
	onOpenChange: (key: string, open: boolean) => void;
	renderTurn: (turn: TimelineGroup) => ReactNode;
}) {
	const carried = (useContext(BatchedReportsContext) ?? NO_BATCHED_REPORTS).under;
	const { kind, members } = group.folded!;
	const lineKey = `${group.key}:open`;
	const body = (member: TimelineGroup) => renderTurn(withoutLead(member));
	if (kind === "replaced") {
		return (
			<ReplacedNotice open={Boolean(overrides[lineKey])} onOpenChange={(open) => onOpenChange(lineKey, open)}>
				{body(members[0]!)}
			</ReplacedNotice>
		);
	}
	const banner = bannerOf(group);
	const listed = kind === "failed" ? members.slice(0, -1) : members;
	const updates = new Map(listed.map((member) => [member, turnUpdates(member.items, carried)] as const));
	const toggleAll = (suffix: string, among: readonly TimelineGroup[]) => ({
		open: among.some((member) => overrides[`${member.key}:${suffix}`]),
		onOpenChange: (open: boolean) => { for (const member of among) onOpenChange(`${member.key}:${suffix}`, open); },
	});
	const turnRow = (member: TimelineGroup) => (
		<BackgroundTurnRow
			key={member.key}
			items={member.items}
			open={Boolean(overrides[`${member.key}:open`])}
			onOpenChange={(open) => onOpenChange(`${member.key}:open`, open)}
		>
			{member === banner ? null : body(member)}
		</BackgroundTurnRow>
	);
	const { rows, tally } = kind !== "failed" ? backgroundRows(listed, updates) : { rows: undefined, tally: undefined };
	const line = (
		<BackgroundUpdates
			turns={listed.filter((member) => !isLooseNotices(member)).map((member) => ({ at: member.items[0]!.createdAt, updates: updates.get(member)! }))}
			tally={tally}
			failed={kind === "failed"}
			waiting={kind === "waiting"}
			{...toggleAll("line", listed)}
		>
			{rows ? rows.map((row) => {
				const [only] = row.members;
				if (row.members.length === 1) return isLooseNotices(only!) ? <Fragment key={row.key}>{renderTurn(only!)}</Fragment> : turnRow(only!);
				const worker = toggleAll("worker", row.members);
				return (
					<BackgroundWorkerRow
						key={row.key}
						update={row.latest!}
						count={row.count}
						at={row.at!}
						open={worker.open || row.members.some((member) => overrides[`${member.key}:open`])}
						onOpenChange={(open) => {
							worker.onOpenChange(open);
							if (!open) for (const member of row.members) onOpenChange(`${member.key}:open`, false);
						}}
					>
						{row.members.map(turnRow)}
					</BackgroundWorkerRow>
				);
			}) : listed.map(turnRow)}
		</BackgroundUpdates>
	);
	if (!banner) return line;
	return <div className="flex min-w-0 flex-col gap-2.5">{line}{renderTurn(kind === "failed" ? banner : withoutLead(banner))}</div>;
}

/**
 * A child's steps can sit in a later group than its launch, so the launch's group
 * changes when they do even though its own items stay as they were.
 */
function sameSubagents(a: GroupSubagents | undefined, b: GroupSubagents | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.stopped !== b.stopped || a.live.size !== b.live.size || a.steps.size !== b.steps.size || a.stepIds.size !== b.stepIds.size) return false;
	for (const id of a.live) if (!b.live.has(id)) return false;
	for (const id of a.stepIds) if (!b.stepIds.has(id)) return false;
	for (const [launchId, steps] of a.steps) {
		const other = b.steps.get(launchId);
		if (other?.length !== steps.length || steps.some((step, index) => step !== other[index])) return false;
	}
	return true;
}

/**
 * A steer the composer sent that the daemon has not yet recorded. `sentAfterSequence`
 * is the newest row when it was sent; `acceptedAfterSequence`, the newest when the
 * daemon accepted it, which is where the daemon's own row lands.
 */
type SteerEcho = { clientMessageId: string; text: string; createdAt: string; turnId: string; sentAfterSequence: number; acceptedAfterSequence?: number; excerpts?: ChatDraftExcerptReference[] };

/** A steer's excerpt drawn on its echo as the daemon will record it. */
function steerEchoExcerpt({ id, order, conversationId, messageId, revision, text, comment, snapshot }: ChatDraftExcerptReference) {
	return { type: "excerpt", text, excerpt: { reference: { id, order, conversationId, messageId, revision, text, comment, snapshot }, selectedText: text } };
}

/** Whether this row is the daemon's record of the steer. */
function steerEchoArrived(item: ConversationItem, echo: SteerEcho): boolean {
	if (item.kind !== "activity" || item.detail?.event !== "steer") return false;
	return item.detail.clientMessageId
		? item.detail.clientMessageId === echo.clientMessageId
		: item.sequence > echo.sentAfterSequence && (item.detail.text ?? item.summary) === echo.text;
}

/**
 * A callback whose identity survives its caller re-rendering.
 *
 * `useConversationCommands` returns fresh arrows every render and the preview
 * harness passes literals, so without this every memo boundary below would be
 * invalidated by the one prop that never meaningfully changes.
 */
function useStableCallback<Args extends unknown[], Result>(
	fn: ((...args: Args) => Result) | undefined,
): (...args: Args) => Result | undefined {
	const latest = useRef(fn);
	useEffect(() => {
		latest.current = fn;
	});
	// Only ever called from an event handler, which runs after the commit that
	// updated the ref — there is no render-phase caller to read a stale closure.
	return useCallback((...args: Args) => latest.current?.(...args), []);
}


/** Retain an unchanged JSON-shaped value across snapshot refreshes. */
function useStableValue<T>(value: T): T {
	const previous = useRef(value);
	if (!sameContent(previous.current, value)) previous.current = value;
	return previous.current;
}

/** A settling turn's rows from just before the fold, and the one at the top of the view. */
// A turn a fork can copy: finished, not still running.
function forkableGroup(group: TimelineGroup): boolean {
	if (!group.turnId || group.live) return false;
	const state = group.outcome?.state;
	return state === "completed" || state === "recovered";
}

/**
 * The log's scrollTop and the first rows the reader could see, top down, each with
 * its distance from the view's top, all read just before the commit.
 */
type HistoryAnchor = { scrollTop: number; rows: Array<{ key: string; offset: number }> };
const HISTORY_ANCHOR_ROWS = 4;

type SettleAnchor = {
	turn: HTMLElement;
	rows: HTMLElement[];
	/** Each row's top on screen just before the fold, for it to slide from. */
	tops: number[];
	scrollTop: number;
	/** The reader was following the end, rather than reading back. */
	following: boolean;
	/** For a reader who scrolled up: the first row they could see, and how far down. */
	index: number;
	offset: number;
	splitBySteer?: boolean;
};

/** How long after a login a waiting turn still runs again by itself. */
const LOGIN_RETRY_WINDOW_MS = 60_000;

type TimelineGroup = {
	key: string;
	turnId?: string;
	/** A part of a turn that a steer or a turn beside it cut off; the last part ends the turn. */
	earlierSegment?: true;
	/** Where this group sits in the timeline: the lowest sequence it contains. */
	anchor: number;
	items: ConversationItem[];
	/** Orchestrator V2: the user waits for this live turn, so it shows its work. */
	awaited?: boolean;
	/** The user answered an earlier question after the last thing this live wake said. */
	answered?: boolean;
	/** Rows arrived after this live turn, so its working row draws in the chat's last row. */
	liveRowBelow?: true;
	/** That last row: the turn whose working row it draws. */
	liveRowOf?: TimelineGroup;
	/** A turn running below this one draws the chat's working row, so this one draws none. */
	liveRowElsewhere?: true;
	outcome?: {
		/**
		 * `unknown`: the controller stopped while the turn ran, so nothing reported how it ended.
		 * `not_run`: it ended before the agent started on it (ConversationTurn.notRun).
		 */
		state: "completed" | "recovered" | "interrupted" | "failed" | "unknown" | "not_run";
		/** Stopped for the user's newer message and run again: the later turn tells how it ended. */
		sentAgain?: boolean;
		/** An interrupted Cloud turn its session's end cut off (ConversationTurn.sessionEnded). */
		sessionEnded?: ConversationTurn["sessionEnded"];
		/** An interrupted Cloud turn a person stopped, when known (ConversationTurn.stoppedBy). */
		stoppedBy?: ConversationTurn["stoppedBy"];
		durationMs?: number;
		error?: string;
		usageLimit?: ConversationUsageLimit;
		failureCode?: ConversationTurn["failureCode"];
		/** When the turn ended, for telling a failure that just happened from one in history. */
		completedAt?: string;
	};
	/** What the turn changed on disk, when the daemon reported anything. */
	diff?: TurnDiff;
	/** The session artifacts the turn created or edited, whatever wrote them. */
	artifacts?: TurnArtifactChange[];
	/** The agent's plan for this turn, when it made one. */
	plan?: ConversationPlan;
	/** The turn is still running, so its diff and plan can still change. */
	live?: boolean;
	liveStartedAt?: string;
	/** Names the start in place of the timer, such as a Cloud sandbox still coming up. */
	liveStartupLabel?: string;
	blocked?: boolean;
	/** A live provider failure replaces the generic Working label until the turn settles. */
	liveProviderFailure?: ConversationActivity;
	/** The provider accepted this turn, so there is history it can be asked to drop. */
	rollbackable?: boolean;
	switchReplacesOutcome?: boolean;
	switchPending?: boolean;
	responseSwitch?: Pick<ConversationActivity, "detail" | "createdAt">;
	/** Subagents' steps, read from the whole conversation. See `withSubagentSteps`. */
	subagents?: GroupSubagents;
	/** Every compaction of this group's AO turn, across its groups. See `withTurnCompactions`. */
	turnCompactions?: TurnCompactions;
	folded?: { kind: "background" | "waiting" | "failed" | "replaced"; members: TimelineGroup[] };
	leadless?: boolean;
	splitBySteer?: boolean;
	/** A report that came in while another turn ran, drawn where it arrived. */
	arrivedMidTurn?: true;
};

type GroupSubagents = {
	/** Each of this group's launches, with every step its child took, in any turn. */
	steps: ReadonlyMap<string, ConversationActivity[]>;
	/** This group's items that are a child's steps, wherever the child's launch is. */
	stepIds: ReadonlySet<string>;
	/**
	 * This group's launches whose child can still be working: an AO turn holding the
	 * launch or one of its steps is still running, even when this group is a settled
	 * part before a steer.
	 */
	live: ReadonlySet<string>;
	/** The controller has really stopped: no child is working, whatever its records say. */
	stopped: boolean;
};

const NO_SUBAGENT_STEPS: ReadonlyMap<string, ConversationActivity[]> = new Map();
const NO_LIVE_SUBAGENTS: ReadonlySet<string> = new Set();
const NO_STEPS: readonly ConversationActivity[] = [];
const NO_SUBAGENTS: readonly SubagentRef[] = [];

/** The steps a group's launches read, and which of them can still be working. */
function groupSubagents(group: TimelineGroup): { steps: ReadonlyMap<string, ConversationActivity[]>; live: ReadonlySet<string>; stopped: boolean } {
	return {
		steps: group.subagents?.steps ?? NO_SUBAGENT_STEPS,
		live: group.subagents?.live ?? NO_LIVE_SUBAGENTS,
		stopped: group.subagents?.stopped ?? false,
	};
}

const NO_SUBAGENT_SESSIONS: ReadonlyMap<string, SubagentSession> = new Map();
const NO_REPORTS: ReadonlyMap<string, SessionReport> = new Map();

/** Reads the chat's subagent sessions. Mounted only for a chat that has some, or history that may. */
function SubagentSessionsSource({ sessionId, onSessions }: { sessionId: string; onSessions: (sessions: ReadonlyMap<string, SubagentSession> | undefined) => void }) {
	const sessions = useContext(SubagentSourceContext).useSessions(sessionId, useContext(ChatHostId));
	useEffect(() => onSessions(sessions), [onSessions, sessions]);
	return null;
}

/**
 * Every subagent the chat shows, in launch order. A launch nested under another is one
 * of that child's steps, so only the outermost ones are listed.
 */
function conversationSubagents(groups: readonly TimelineGroup[]): SubagentRef[] {
	return groups.flatMap((group) => {
		const { steps, live, stopped } = groupSubagents(group);
		return group.items.flatMap((item) =>
			isSubagentLaunch(item) && !group.subagents?.stepIds.has(item.id)
				? [{ launch: item, steps: steps.get(item.id) ?? NO_STEPS, live: live.has(item.id), stopped }]
				: [],
		);
	});
}

type GroupPreview = { title: string; detail?: string };

/** A turn-sized, plain-text preview for the minimap hover card. */
function groupPreview(group: TimelineGroup): GroupPreview {
	const userMessage = group.items.find(
		(item) => item.kind === "message" && item.role === "user" && item.origin === "human",
	);
	const assistantMessage = [...group.items]
		.reverse()
		.find(
			(item) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "",
		);
	const firstActivity = group.items.find(
		(item): item is ConversationActivity => item.kind === "activity",
	);
	const title = previewText(
		(userMessage && userSideWords(userMessage).text) || firstActivity?.summary || "Conversation update",
		120,
	);
	const detailSource =
		assistantMessage?.kind === "message"
			? assistantMessage.text
			: firstActivity?.detail?.text || firstActivity?.detail?.output || firstActivity?.summary;
	const detail = detailSource ? previewText(detailSource, 240) : undefined;
	return { title, detail: detail && detail !== title ? detail : undefined };
}

type BubbleDrawing = (item: ConversationItem) => boolean;

/** Whether a bubbles chat draws an item: what is said, asked or shown, and the workers started, never the steps of the work. */
function bubbleDrawing(workerUpdates: boolean, hideWakeTurns: boolean, index: WorkerUpdateIndex | null, batched: BatchedReports): BubbleDrawing {
	return (item) => {
		const fromUserSide = item.kind === "message" ? item.role === "user" : isSteer(item);
		if (fromUserSide) {
			const updates = workerUpdatesOf(item);
			if (updates.length > 0 && hideWakeTurns && (workerUpdates || updates[0]?.state)) return updates.some((update) => needsYouNow(index, update));
			if (workerUpdates && botReactionOf(item)) return [...piggybackedUpdates(item), ...(batched.under.get(item.id) ?? [])].some((update) => needsYouNow(index, update));
			return item.kind !== "message" || !isOrchestratorGreetingNote(item);
		}
		if (item.kind === "message") return item.text.trim() !== "";
		const worker = spawnedWorker(item);
		if (worker) return !isRoutineWorker(worker);
		if (isModelReroute(item) || isSilentProviderSwitch(item)) return false;
		return item.activityKind === "user_input" || isNoticeItem(item, LIVE_BUBBLES) || isSubagentLaunch(item);
	};
}

/** Whether a turn leaves anything on screen in a bubbles chat. One still to start or end always counts. */
function groupDrawsBubbles(group: TimelineGroup, draws: BubbleDrawing): boolean {
	if (group.live || group.folded || group.responseSwitch || group.switchPending || (group.turnId && !group.outcome) || endsOnOutcome(group)) return true;
	return turnFlowItems(group).some(draws) || (group.outcome !== undefined && spawnedSessionIds(group.items).length > 0);
}

/** Who says an item, as a bubbles chat draws it; steps and notes it does not draw say nothing. */
function bubbleSide(item: ConversationItem): "user" | "bot" | undefined {
	if (item.kind === "message") return item.role === "user" ? (item.origin === "human" ? "user" : undefined) : "bot";
	if (item.kind === "activity") {
		if (isSteer(item)) return "user";
		if (item.activityKind === "user_input" || item.detail?.event === "orchestrator_message" || isPosted(item) || spawnedWorker(item) || isSubagentLaunch(item)) return "bot";
	}
	return undefined;
}

/** Whether a turn ends with the bot's outcome bubble, such as a failure with no reply. */
function endsOnOutcome(group: TimelineGroup) {
	const outcome = group.outcome;
	if (!outcome || outcome.state === "completed" || outcome.sentAgain || group.switchReplacesOutcome) return false;
	return outcome.state !== "interrupted" || Boolean(outcome.sessionEnded || outcome.stoppedBy || outcome.error);
}

/** A message the time stamps count: one the bubbles chat draws, less one an outside tool relayed (it draws as a relay row). */
function stampable(item: ConversationItem): boolean {
	return drawnAsMessage(item) && (item.kind !== "message" || !relayedVia(item));
}

/**
 * The space above a turn in a bubbles chat: one side's run reads as one group, unless a
 * time stamp (a quiet spell, a new day) opens the turn. The corners follow it (bubbleColumnRef).
 */
function bubbleRowGapAbove(above: TimelineGroup | undefined, group: TimelineGroup, aboveBubbles: boolean, bubbles: boolean, timeStamped: ReadonlySet<string>, draws: BubbleDrawing): number {
	if (!above) return 0;
	if (!aboveBubbles || !bubbles) return CHAT_TURN_GAP;
	const last = endsOnOutcome(above) ? "bot" : above.items.filter(draws).map(bubbleSide).findLast(Boolean);
	const first = group.items.filter(draws).map(bubbleSide).find(Boolean) ?? (group.live || endsOnOutcome(group) ? "bot" : undefined);
	const firstMessage = group.items.find(stampable);
	if (!last || !first || (firstMessage && timeStamped.has(firstMessage.id))) return CHAT_TURN_GAP;
	return first === last && (first === "user" || !groupHasHumanPrompt(group)) ? 4 : 12;
}

function groupHasHumanPrompt(group: TimelineGroup): boolean {
	return group.items.some(
		(item) => item.kind === "message" && item.role === "user" && item.origin === "human",
	);
}

function settledTurnDuration(turn: ConversationTurn): number | undefined {
	if (!turn.completedAt) return undefined;
	const startedAt = Date.parse(turn.startedAt ?? turn.requestedAt);
	const completedAt = Date.parse(turn.completedAt);
	if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) return undefined;
	// Match the live label's start fallback and whole-second minimum so completion
	// cannot make a visible timer disappear or jump backward.
	return Math.max(1_000, completedAt - startedAt);
}

/** The failed turns a retry can still pick up, by id. */
function retryableFailedTurns(snapshot: ConversationSnapshot, consumed: ReadonlySet<string>): Map<string, ConversationTurn> {
	// A steer can split one logical turn into several visual groups. Its prompt
	// still makes the final failed group retryable, even when it is in an earlier one.
	// A usage limit and a refused login are offered on their own (the limit's notice,
	// the login band), so the daemon's word that the turn has a prompt is enough
	// for them, even when history paging left that prompt out. So is a turn an event
	// started (a review comment, a CI failure) that failed for another reason, such
	// as a timeout: such a turn often runs long enough to page its prompt out, and
	// the daemon sends the event again as it was.
	const humanPromptTurnIds = new Set(snapshot.items.flatMap((item) =>
		item.kind === "message" && item.role === "user" && item.origin === "human" && item.turnId
			? [item.turnId]
			: [],
	));
	return new Map(
		snapshot.turns
			.filter(
				(turn) =>
					turn.state === "failed" &&
					Boolean(turn.providerTurnId) &&
					!consumed.has(turn.id) &&
					(humanPromptTurnIds.has(turn.id) ||
						Boolean((turn.usageLimit || turn.failureCode === "auth_required") && turn.hasHumanPrompt) ||
						Boolean(!turn.usageLimit && turn.hasEventPrompt)),
			)
			.map((turn) => [turn.id, turn]),
	);
}

/**
 * A refused login, for the whole chat: the band on the chat box, the line under
 * each refused message, and sending the latest one again once the login takes.
 *
 * Only the latest refused message is offered. A message sent while signed out is
 * refused the same way and becomes the latest, so it is the one sent again after
 * the login: that is how it queues.
 */
function useChatLogin({ snapshot, retryable, retryControl, hostId, cloud, newWorkDisabled }: {
	snapshot: ConversationSnapshot;
	/** The snapshot's failed turns a retry can pick up. */
	retryable: ReadonlyMap<string, ConversationTurn>;
	retryControl?: ChatRetryControl;
	hostId?: string;
	cloud: boolean;
	newWorkDisabled: boolean;
}): { band?: ChatLoginBandProps; lines: ReadonlyMap<string, TurnOutcomeLogin>; locked: boolean; logIn: () => void } {
	const workedTurnIds = useMemo(() => turnsThatDidWork(snapshot), [snapshot]);
	const latest = snapshot.turns.findLast((entry) => !entry.rolledBack && entry.state !== "queued" && entry.state !== "cancelled");
	// Switching the chat to another agent leaves this agent's login behind: a switch
	// after the latest turn's last item.
	const switchedAway = useMemo(() => {
		if (!latest) return false;
		let lastSwitch = -Infinity;
		let latestEnd = -Infinity;
		for (const item of snapshot.items) {
			if (item.kind === "activity" && (item.detail?.event === "provider_switch" || item.detail?.event === "context_reset")) lastSwitch = Math.max(lastSwitch, item.sequence);
			if (item.turnId === latest.id) latestEnd = Math.max(latestEnd, item.sequence);
		}
		return lastSwitch > latestEnd;
	}, [latest, snapshot.items]);
	const refused = latest?.state === "failed" && latest.failureCode === "auth_required" && !switchedAway &&
		!snapshot.turns.some((entry) => entry.retryOfTurnId === latest.id)
		? latest
		: undefined;
	const refusedId = refused?.id;
	const resendable = Boolean(refusedId && retryControl && retryable.has(refusedId));
	// A message that ran no tool and changed nothing can be sent again on its own
	// once the login takes: there is nothing it could do twice. Any other, and every
	// cloud one (the cloud connection's login is not watched from here), is the
	// user's to send again. So is one whose start paging left out: its work may not
	// be loaded.
	const historyLoaded = !snapshot.hasMoreBefore || snapshot.items.some((item) =>
		item.kind === "message" && item.role === "user" && item.turnId === refusedId);
	const queued = resendable && !cloud && historyLoaded && !workedTurnIds.has(refusedId!);
	// The daemon found this session's login working again after the refusal, however
	// it came back (a login in a terminal, a token that refreshed): the user is in.
	const account = snapshot.account;
	const loginConfirmed = Boolean(refused?.completedAt && account?.authenticationState === "authenticated" &&
		account.authVerifiedAt && Date.parse(account.authVerifiedAt) >= Date.parse(refused.completedAt));
	// Only a login for the account this session runs on fixes it.
	const provider = agentAccountProviderFor(snapshot.harness);
	const stored = useUiStore((state) => state.loginReturn);
	const readsAccount = Boolean(provider && !hostId && !cloud && (refused || needsReauth(snapshot)));
	const binding = useSessionAgentAccounts(readsAccount ? snapshot.sessionId : undefined);
	const accountPending = readsAccount && (binding.isPending || binding.fetchStatus !== "idle");
	const known = readsAccount && !accountPending && binding.isSuccess ? binding.data : undefined;
	const accountId = provider ? known?.[provider] : undefined;
	const own = stored?.sessionId === snapshot.sessionId && stored.agentId === snapshot.harness &&
		Boolean(stored.cloud) === cloud && stored.hostId === hostId ? stored : undefined;
	const changedAccount = Boolean(own?.accountId && known && own.accountId !== accountId);
	// A login seen for one refused message does not cover another: the agent refused
	// the message sent again (a chat that never saw it running sees only that), so
	// the user is signed out once more.
	const loginSpent = changedAccount || Boolean(refusedId && own?.settled && own.turnId !== refusedId);
	const loginReturn = loginSpent ? undefined : own;
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const forRefused = (turnId?: string) => !turnId || turnId === refusedId;
	// Sending it again was refused (the daemon or the network), also from the
	// signed-out band before any login: the band says what failed and offers it once more.
	const sendError = refusedId && forRefused(retryControl?.turnId) ? retryControl?.error : undefined;
	const loggedInAt = accountPending || (readsAccount && loginReturn?.accountId && binding.isError) ? undefined : loginReturn?.loggedInAt;
	const loggedIn = loggedInAt !== undefined || loginConfirmed;
	// The message this chat sends again on its own, from the moment it starts until
	// that send settles: the retry's own pending state shows a render later, and the
	// band must not offer Send again for a message already on its way.
	const [autoSending, setAutoSending] = useState<string>();
	const sending = Boolean(refusedId && (
		(retryControl?.pending && forRefused(retryControl.turnId)) || (autoSending === refusedId && !sendError)));
	const state: ChatLoginBandProps["state"] = sending
		? "sending"
		: sendError
			? "failed"
			: loggedInAt !== undefined
				? loginReturn?.settled ? "loggedIn" : "sending"
				: loginConfirmed ? "loggedIn"
					: loginReturn ? "waiting" : "signedOut";
	const retryTurn = useStableCallback(retryControl?.retry);
	const sendAgain = useStableCallback(() => {
		if (refusedId && !newWorkDisabled) void Promise.resolve(retryTurn(refusedId)).catch(() => undefined);
	});
	const logIn = useStableCallback(() => {
		const ui = useUiStore.getState();
		const sessionId = snapshot.sessionId;
		const retryBinding = readsAccount && binding.isError && !accountPending;
		if (retryBinding) void binding.refetch();
		const pending = accountPending || retryBinding;
		ui.startLoginReturn({
			sessionId,
			agentId: snapshot.harness,
			...(hostId ? { hostId } : {}),
			...(accountId ? { accountId } : {}),
			...(cloud ? { cloud: true } : {}),
			...(pending ? { accountPending: true } : {}),
		});
		ui.openGlobalSettings("harness", {
			focusAgentId: snapshot.harness,
			...(hostId ? { hostId } : {}),
			harnessView: cloud ? "cloud" : "local",
			...(accountId ? { loginAccountId: accountId } : { startLogin: !cloud && !pending }),
			preserveProject: true,
		});
	});
	useEffect(() => {
		const ui = useUiStore.getState();
		if (loginReturn?.accountPending) {
			if (!readsAccount) ui.clearLoginReturn(snapshot.sessionId);
			else if (!accountPending) ui.setLoginReturnAccount(snapshot.sessionId, accountId);
			return;
		}
		if (loginSpent) {
			ui.clearLoginReturn(snapshot.sessionId);
			return;
		}
		if (!loginReturn) return;
		// No refused message to send (it was sent again, the chat moved past it, or the
		// login was started from the banner): the login still brings the user back,
		// and then nothing more waits on it. Settings closed without a login drops it
		// too, so a later refusal starts signed out rather than waiting.
		if (!refusedId) {
			if (loginReturn.loggedInAt !== undefined || !settingsOpen) ui.clearLoginReturn(snapshot.sessionId);
			return;
		}
		if (loggedInAt === undefined || loginReturn.settled) return;
		// A login that took long ago, or a chat busy with something else, leaves the
		// message for the user to send again.
		if (!queued || Date.now() - loggedInAt > LOGIN_RETRY_WINDOW_MS || activeTurn(snapshot) || retryControl?.pending || newWorkDisabled) {
			ui.settleLoginReturn(snapshot.sessionId, refusedId);
			return;
		}
		// Settled, not cleared, so a send that fails still knows the user is in. The
		// band says it is sending from now on, not only once the retry reports pending.
		ui.settleLoginReturn(snapshot.sessionId, refusedId);
		setAutoSending(refusedId);
		void Promise.resolve(retryTurn(refusedId)).catch(() => undefined).finally(() => {
			setAutoSending((current) => current === refusedId ? undefined : current);
		});
	}, [accountId, accountPending, loggedInAt, loginReturn, loginSpent, newWorkDisabled, queued, readsAccount, refusedId, retryControl?.pending, retryTurn, settingsOpen, snapshot]);
	const lines = useMemo(() => {
		const map = new Map<string, TurnOutcomeLogin>();
		for (const turn of snapshot.turns) {
			if (turn.state !== "failed" || turn.failureCode !== "auth_required" || turn.rolledBack) continue;
			const status: TurnOutcomeLogin["status"] = turn.id !== refusedId
				? "stopped"
				: state === "sending" ? "sending"
					: !queued ? "resend"
						: state === "waiting" ? "waiting"
							: state === "signedOut" ? "queued"
								// In, but it was not sent: the band offers Send again.
								: "stopped";
			map.set(turn.id, {
				status,
				align: workedTurnIds.has(turn.id) ? "start" : "end",
				// The band offers only the latest refusal; an earlier one keeps its own Retry.
				...(turn.id !== refusedId ? { ownRetry: true } : {}),
			});
		}
		return map;
	}, [queued, refusedId, snapshot.turns, state, workedTurnIds]);
	return {
		lines,
		logIn,
		// Until the login takes, the daemon finds it working again, or the chat moves to
		// another agent, nothing new can be sent: the agent would refuse it the same way.
		// Only when the message can be sent again: the waiting band offers that, so a
		// login finished where this chat does not look always has a way on. A cloud
		// chat reads as refused only while its agent's Cloud connection is missing or
		// invalid (the Cloud surface marks it), so it stays shut until that works.
		locked: Boolean(refused) && (cloud || (resendable &&
			(state === "signedOut" || state === "waiting" || (state === "failed" && !loggedIn)))),
		...(refused ? {
			band: {
				harness: snapshot.harness,
				agent: agentLabel(snapshot.harness),
				...(hostId ? { host: labelForHost(hostId) ?? hostId } : {}),
				state,
				queued,
				onLogin: logIn,
				// Offered from signed out on, also for a message that did work: sending it
				// again is the user's click, never automatic.
				...(resendable && !newWorkDisabled ? { onSendAgain: sendAgain } : {}),
				signedOut: !loggedIn,
				...(sendError ? { error: sendError } : {}),
			},
		} : {}),
	};
}

// Retry correlation is daemon-owned rather than inferred from repeated text.
// Match it against turn ids in this snapshot before consuming an affordance.
function retrySourceTurnIds(snapshot: ConversationSnapshot): Set<string> {
	const turnIds = new Set(snapshot.turns.map((turn) => turn.id));
	const sources = new Set<string>();
	for (const turn of snapshot.turns) {
		if (turn.hasRetryAttempt) sources.add(turn.id);
		const source = turn.retryOfTurnId;
		if (source && turnIds.has(source)) sources.add(source);
	}
	return sources;
}

/** How tall the trailing spacer must be to park `anchorOffset` near the top when scrolled to the end. */
/**
 * How far to scroll so a revealed tool or command match is readable.
 *
 * A matched word (hasRange) is centred when it is not already well inside the
 * view. Without one, only the row is known, and its body is still animating
 * open below its header: measured now, a header at the bottom edge looks
 * visible while the output then opens out of sight. So the header goes to the
 * upper quarter of the view, leaving the output room below it.
 */
export function activityRevealScrollDelta(
	rect: { top: number; bottom: number; height: number },
	view: { top: number; bottom: number; height: number },
	hasRange: boolean,
): number {
	const padding = 12;
	if (hasRange) {
		if (rect.top >= view.top + padding && rect.bottom <= view.bottom - padding) return 0;
		return rect.top + rect.height / 2 - (view.top + view.height / 2);
	}
	if (rect.top >= view.top + padding && rect.top <= view.top + view.height / 2) return 0;
	return rect.top - (view.top + view.height / 4);
}

export function promptSpacerHeight({
	viewportHeight,
	contentHeightWithoutSpacer,
	anchorOffset,
	topInset = 12,
}: {
	viewportHeight: number;
	contentHeightWithoutSpacer: number;
	anchorOffset: number;
	topInset?: number;
}): number {
	const afterAnchor = Math.max(0, contentHeightWithoutSpacer - anchorOffset);
	return Math.max(0, Math.round(viewportHeight - topInset - afterAnchor));
}

/**
 * Leave a band of prior chat above the latest prompt (Cursor-style), not flush to
 * the top edge. Scales with the timeline viewport, with a floor so short panes
 * still keep a peek of history.
 */
export function promptTopInset(viewportHeight: number): number {
	return Math.max(80, Math.round(viewportHeight * 0.2));
}

/**
 * The minimap tick for the turn being read: the last turn whose top has reached
 * the reading line, the first turn before any has, the last turn at the end.
 * Exactly one tick, at every scroll position, so reading between two prompts
 * (a long reply, tool calls, rows that are not turns) still shows where you are.
 * The line sits at the prompt inset, where a tick click parks its prompt, so the
 * clicked tick is the one that lights, however short its turn.
 * `tops` are content offsets in document order.
 */
export function currentScrollMarker(
	tops: readonly number[],
	{ scrollTop, viewportHeight, atEnd }: { scrollTop: number; viewportHeight: number; atEnd: boolean },
): number {
	if (tops.length === 0) return -1;
	if (atEnd) return tops.length - 1;
	// One pixel past the inset: a parked prompt sits exactly on it, give or take rounding.
	const readingLine = scrollTop + promptTopInset(viewportHeight) + 1;
	let low = 0;
	let high = tops.length - 1;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (tops[middle]! <= readingLine) low = middle;
		else high = middle - 1;
	}
	return low;
}

function previewText(value: string, limit: number): string {
	const plain = value
		.replace(/```[\s\S]*?```/g, " code sample ")
		.replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
		.replace(/[*_`#>~]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return plain.length > limit ? `${plain.slice(0, limit - 1).trimEnd()}…` : plain;
}

/** The first turn has an outcome, so the opening brief no longer reads as pending. */
function firstTurnSettled(snapshot: ConversationSnapshot): boolean {
	const first = snapshot.turns[0];
	return Boolean(first && first.state !== "queued" && first.state !== "running");
}

/**
 * Whether the opening brief has stopped reading as working. A running first turn
 * under a really stopped controller is settled too (#6064): its group shows the
 * unknown outcome, so the opening must not dress it as live again. Only a running
 * one: a queued first turn under a stopped controller can still be a chat that is
 * provisioning, whose brief rightly reads as setting up.
 */
function openingTurnSettled(snapshot: ConversationSnapshot, controllerStopped: boolean): boolean {
	return firstTurnSettled(snapshot) || (controllerStopped && snapshot.turns[0]?.state === "running");
}

/**
 * In Developer Mode, queued turns that hold only one PR's review comments or
 * failing CI, back to back, as one group. The daemon queues each comment that
 * arrives while the agent works as its own turn, so a review round stacked one
 * row per comment under the working row; as one group its messages draw as one
 * line, and the count grows in place as more arrive. The group keeps the first
 * turn's key and id, so the line stays where it is.
 */
function mergeQueuedPullRequestFeedback(groups: TimelineGroup[], queued: ReadonlySet<string>): TimelineGroup[] {
	// The PR every item of the group is feedback for; none when any is not, or
	// is for another PR (the same number in another repository is another PR).
	const pullRequestOf = (group: TimelineGroup) => {
		if (!group.turnId || !queued.has(group.turnId) || group.items.length === 0) return undefined;
		const prs = group.items.map((item) => pullRequestFeedbackOf(item));
		const [first] = prs;
		return first && prs.every((pr) => pr && samePullRequest(pr, first)) ? first : undefined;
	};
	const merged: TimelineGroup[] = [];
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

const drawsLiveRow = (group: TimelineGroup, quietWork: boolean) =>
	Boolean(group.live && !group.folded && (!quietWork || group.awaited || group.liveProviderFailure));

/** Turns running at once share one working row: the last one's, or the last with rows when that one has none yet. */
function withOneLiveRow(groups: TimelineGroup[], quietWork: boolean): TimelineGroup[] {
	const draws = (group: TimelineGroup) => drawsLiveRow(group, quietWork);
	if (groups.filter(draws).length < 2) return groups;
	const withRows = groups.findLastIndex((group) => draws(group) && group.items.length > 0);
	const keeps = withRows < 0 ? groups.findLastIndex(draws) : withRows;
	const displaced = new Set(groups.filter((group, index) => index !== keeps && draws(group)).map((group) => group.key));
	return groups.flatMap((group, index) => {
		if (index === keeps) return [group];
		const held = group.turnCompactions?.liveRowGroup;
		const freed = held && displaced.has(held)
			? { ...group, turnCompactions: { items: group.turnCompactions!.items } }
			: group;
		if (!draws(group)) return [freed];
		return group.items.length > 0 || group.plan ? [{ ...freed, liveRowElsewhere: true as const }] : [];
	});
}

/** A live turn's working row goes under what arrived after the turn, but above a switch line: that turn began before it. */
function withLiveRowLast(groups: TimelineGroup[], quietWork: boolean): TimelineGroup[] {
	const at = groups.findLastIndex((group) => !group.liveRowElsewhere && drawsLiveRow(group, quietWork));
	const turn = groups[at];
	if (!turn || turn.items.length === 0 || turn.liveStartupLabel) return groups;
	const line = groups.findIndex((group, index) => index > at && group.items.some(orchestratorModeMarker));
	const end = line < 0 ? groups.length : line;
	if (!groups.slice(at + 1, end).some((group) => group.items.length > 0)) return groups;
	const above: TimelineGroup = { ...turn, liveRowBelow: true };
	const row: TimelineGroup = {
		key: `${turn.key}:live-row`,
		turnId: turn.turnId,
		anchor: groups[end - 1]!.anchor + 0.0005,
		items: [],
		live: true,
		liveStartedAt: turn.liveStartedAt,
		awaited: turn.awaited,
		liveRowOf: above,
	};
	return [...groups.slice(0, at), above, ...groups.slice(at + 1, end), row, ...groups.slice(end)];
}

function collapseEmptyModeSwitches(groups: TimelineGroup[]) {
	const modeOf = (group?: TimelineGroup) => group?.items[0] && orchestratorModeMarker(group.items[0]);
	if (!groups.some(modeOf)) return { visibleGroups: groups, tailBot: undefined };

	let mode: "v1" | "v2" | undefined;
	const visibleGroups = groups.flatMap((group, index) => {
		const target = modeOf(group);
		if (!target) return [group];
		mode ??= target === "v1" ? "v2" : "v1";
		if (group.items.length === 1 && modeOf(groups[index + 1])) return [];
		if (target === mode) return group.items.length === 1 ? [] : [{ ...group, items: group.items.slice(1) }];
		mode = target;
		return [group];
	});
	return { visibleGroups, tailBot: mode === "v2" };
}

const sentEcho = (item: ConversationItem) =>
	item.kind === "message" && (item.delivery === "sending" || item.delivery === "accepted" || item.delivery === "held");

/**
 * Group items by the turn that produced them, so a completed turn can be closed
 * off with its outcome.
 *
 * A turn is one block, even when its items are not contiguous in sequence. That
 * matters because of the send queue: a message typed mid-turn is recorded
 * immediately, so its sequence lands before the answers to everything ahead of
 * it. Reading strictly by sequence would stack every queued question at the top
 * and every answer below, separating each question from its own reply.
 *
 * Sequence still decides order — a turn takes the position of its first item, and
 * items inside a turn stay in sequence order. Nothing is re-derived: this is the
 * daemon's ordering, grouped.
 *
 * Items with no turn (an automation relay that arrived between turns) form their
 * own group and keep their sequence position.
 *
 * With the controller really stopped, a turn the daemon still holds as running is
 * not live: nothing is working on it. It settles with an unknown outcome instead
 * of a Working row that never ends (#6064). It offers no rollback, since the
 * daemon refuses to roll back a turn it still holds open; the stopped banner's
 * Resume and Open shell are the way on.
 */
function groupByTurn(snapshot: ConversationSnapshot, { controllerStopped = false, movedReports, undrawnTurns }: { controllerStopped?: boolean; movedReports?: ReadonlySet<string>; undrawnTurns?: ReadonlySet<string> } = {}): TimelineGroup[] {
	const byTurn = new Map(snapshot.turns.map((turn) => [turn.id, turn]));
	const groups: TimelineGroup[] = [];
	const groupForTurn = new Map<string, TimelineGroup>();

	const askedIn = turnsQuestionsWereAskedIn(snapshot, undrawnTurns);
	let previousTurnId: string | undefined;
	for (const item of snapshot.items) {
		const ownTurnId = carriedInto.get(item) ?? item.turnId ?? askedIn.get(item.id);
		const turnId = ownTurnId ?? (previousTurnId && !undrawnTurns?.has(previousTurnId) && landedInTurn(item, byTurn.get(previousTurnId)) ? previousTurnId : undefined);
		previousTurnId = turnId;
		if (turnId === undefined) {
			// Consecutive turn-less items share one group rather than getting one each.
			// A provider can run a turn AO never dispatched — a compaction, or a turn
			// resumed inside the provider's own history — and every item it emits then
			// correlates to no AO turn. One group per item made `runsOf` see no two
			// adjacent activities, so a wall of tool calls stopped collapsing and the
			// conversation turned back into a log. Grouping must not depend on
			// correlation succeeding.
			// A switch line starts a group of its own, so the rows before it keep their look.
			const last = groups.at(-1);
			if (last && last.turnId === undefined && !orchestratorModeMarker(item)) {
				last.items.push(item);
				continue;
			}
			groups.push({
				// A "Switched" line keeps its key from echo to the daemon's row, as its position changes.
				key: item.id.startsWith("local-switch:") ? item.id : `loose-${item.sequence}`,
				anchor: item.sequence,
				items: [item],
			});
			continue;
		}
		const existing = groupForTurn.get(turnId);
		if (existing) {
			existing.items.push(item);
			continue;
		}
		const group: TimelineGroup = {
			// A turn opened by a keyed human message keeps the key its echo had.
			key: itemKey(item) === item.id ? byTurn.get(turnId)?.groupKey ?? `${turnId}-${item.sequence}` : itemKey(item),
			turnId,
			// A turn that began above the loaded history sorts where it began.
			anchor: byTurn.get(turnId)?.anchorSequence ?? item.sequence,
			items: [item],
		};
		groupForTurn.set(turnId, group);
		groups.push(group);
	}

	// A turn held at a usage limit closes on its outcome even when a view hides all it holds.
	const lastSequence = snapshot.items.at(-1)?.sequence ?? 0;
	for (const [index, turn] of snapshot.turns.entries()) {
		if (turn.state !== "failed" || !turn.usageLimit || turn.rolledBack || turn.hasRetryAttempt || groupForTurn.has(turn.id)) continue;
		if (snapshot.turns.some((entry) => entry.retryOfTurnId === turn.id)) continue;
		const next = snapshot.turns.slice(index + 1).map((entry) => groupForTurn.get(entry.id)).find(Boolean);
		const sequence = turn.anchorSequence ?? (next ? next.anchor - 0.5 : lastSequence + 0.5);
		const group: TimelineGroup = {
			key: turn.groupKey ?? `${turn.id}-limit`,
			turnId: turn.id,
			anchor: sequence,
			items: [{
				kind: "message", id: `usage-limit:${turn.id}`, turnId: turn.id, sequence, revision: 0,
				role: "assistant", origin: "daemon", text: "", streaming: false,
				createdAt: turn.completedAt ?? turn.requestedAt,
			}],
		};
		groupForTurn.set(turn.id, group);
		groups.push(group);
	}

	groups.sort((a, b) => a.anchor - b.anchor);

	// The last turn that carries a copy of a list that spans turns. A superseded copy
	// in an earlier turn still shows: it is what that turn planned and did. One
	// superseded by work after the last such turn (a run no turn holds) does not,
	// since that run's row shows the same list at its newer state.
	let lastSpanningTurn = -1;
	groups.forEach((group, index) => {
		const plan = group.turnId ? byTurn.get(group.turnId)?.plan : undefined;
		if (plan?.spansTurns && plan.steps.length) lastSpanningTurn = index;
	});
	let previousSpanning: ConversationPlan | undefined;

	for (const [index, group] of groups.entries()) {
		if (!group.turnId) {
			// Work after a turn ended carries the same list in a row of its own. Subtract
			// what came before it here too, or it repeats every earlier turn's steps.
			group.items = group.items.flatMap((item) => {
				const plan = item.kind === "activity" && item.activityKind === "plan" && item.detail?.spansTurns ? activityPlan(item) : undefined;
				if (!plan || item.kind !== "activity") return [item];
				const own = turnOwnPlan(plan, previousSpanning);
				previousSpanning = plan;
				return own ? [ownPlanRow(item, own)] : [];
			});
			continue;
		}
		const turn = byTurn.get(group.turnId);
		if (!turn) continue;
		// The diff and the plan are attached whether or not the turn has finished: a
		// running turn's changed-file list growing, and its checklist ticking itself
		// off, are the useful parts.
		group.diff = turn.diff;
		group.artifacts = turn.artifacts;
		group.plan = undefined;
		if (turn.plan?.steps.length) {
			if (!turn.plan.spansTurns) {
				group.plan = turn.plan;
			} else {
				// With older history not loaded, the copy this one carried on from may not be
				// here to subtract, and every Claude list spans turns, so there is no telling.
				// The list shows in full until that page loads rather than hiding a plan
				// that may well be the first one.
				const current = !turn.plan.superseded || index < lastSpanningTurn;
				if (current) group.plan = turnOwnPlan(turn.plan, previousSpanning);
				// A copy a later run superseded is not shown, so that run's row shows the
				// whole list rather than subtracting a copy the reader never saw.
				if (current) previousSpanning = turn.plan;
			}
			if (turn.plan.earlier) {
				// An earlier attempt's plan is drawn by its own row, where that attempt ended.
				const own = group.plan;
				group.plan = undefined;
				group.items = group.items.flatMap((item) => (item.kind !== "activity" || !item.detail?.earlier ? [item] : own ? [ownPlanRow(item, own)] : []));
			}
		}
		const orphaned = controllerStopped && turn.state === "running";
		group.live = turn.state === "running" && !orphaned;
		group.liveStartedAt = turn.startedAt ?? turn.requestedAt;
		group.blocked = group.items.some(
			(item) =>
				item.kind === "activity" &&
				(item.activityKind === "approval" || (item.activityKind === "user_input" && !outlivesTurn(item))) &&
				item.status === "pending",
		);
		group.liveProviderFailure = [...group.items]
			.reverse()
			.find(
				(item): item is ConversationActivity =>
					item.kind === "activity" &&
					item.status === "running" &&
					item.detail?.event === "provider.failure",
			);
		if (orphaned) {
			group.liveProviderFailure = undefined;
			group.outcome = { state: "unknown" };
			continue;
		}
		if (turn.state === "running" || turn.state === "queued" || turn.state === "cancelled") continue;
		const stoppedBeforeStart = turn.state === "interrupted" && !turn.startedAt;
		if (stoppedBeforeStart && !turn.notRun && !turn.sessionEnded && !turn.stoppedBy && !turn.errorMessage &&
			group.items.every((item) => item.kind === "message" && item.role === "user" &&
				item.origin === "automation" && !item.continuation && !isUserQueuePrompt(item))) continue;
		group.rollbackable = Boolean(turn.providerTurnId);
		group.switchReplacesOutcome = group.items.some((item) => item.kind === "activity" && item.detail?.event === "account.switched");
		group.outcome = {
			state: turn.notRun ? "not_run" : turn.state,
			sentAgain: turn.state === "interrupted" && snapshot.turns.some((entry) => entry.retryOfTurnId === turn.id) || undefined,
			sessionEnded: turn.state === "interrupted" ? turn.sessionEnded : undefined,
			stoppedBy: turn.state === "interrupted" ? turn.stoppedBy : undefined,
			usageLimit: turn.usageLimit,
			// A turn that never started did no work to time: one refused, or a
			// queued one a Stop or a switch ended before it was sent.
			durationMs: turn.notRun || stoppedBeforeStart ? undefined : settledTurnDuration(turn),
			error: turn.errorMessage || (turn.state === "failed"
				? [...group.items].reverse().find(
					(item): item is ConversationActivity => item.kind === "activity" && item.activityKind === "error",
				)?.summary
				: undefined),
			failureCode: turn.failureCode,
			completedAt: turn.completedAt,
		};
	}

	// A run whose only row was a plan with nothing of its own left has nothing to
	// draw, and every later step reads a group's last item.
	for (let index = groups.length - 1; index >= 0; index -= 1) {
		if (!groups[index]!.turnId && groups[index]!.items.length === 0) groups.splice(index, 1);
	}

	const conversation = subagentsOfConversation(snapshot.items, groups, controllerStopped);
	const { placed, hosts, waiting } = reportsWhereTheyArrived(groups, byTurn, movedReports);
	const beside = turnsBeside(placed, byTurn);
	for (const [host, reports] of hosts) beside.set(host, [...(beside.get(host) ?? []), ...reports].sort((a, b) => a.anchor - b.anchor));
	const split = [...placed.flatMap((group) => splitTurn(group, beside.get(group) ?? [], conversation?.stepIds)), ...waiting];
	if (!conversation) return inDrawOrder(split, placed, byTurn);
	const segments = split.map((segment) => withSubagentSteps(segment, conversation));
	const childChanges = childTurnChanges(segments, conversation);
	const parts = segments.flatMap((segment): TimelineGroup[] => {
		const own = segment.items.some((item) => !conversation.stepIds.has(item.id));
		// A subagent's own turn: its progress and outcome are the child's, and its row
		// under the launch already shows them. A row the driver could not file under the
		// launch, such as an approval the child asked for, still shows, on its own.
		if (segment.items.some(isChildTurnStep)) {
			if (!own) return [];
			return [{
				...segment,
				live: false,
				blocked: false,
				liveProviderFailure: undefined,
				outcome: undefined,
				diff: undefined,
				artifacts: undefined,
				plan: undefined,
				rollbackable: false,
			}];
		}
		const changes = segment.items.flatMap((item) => childChanges.get(item.id) ?? []);
		const merged = changes.length > 0 ? withChildChanges(segment, changes) : segment;
		// A part made only of steps that moved under a launch elsewhere has nothing
		// left to draw. A live one keeps its Working row, and one whose turn did not
		// simply complete keeps how it ended: a failure must not vanish with its steps.
		return own || merged.live || (merged.outcome !== undefined && merged.outcome.state !== "completed") ? [merged] : [];
	});
	return inDrawOrder(parts, placed, byTurn);
}

/** A report drawn where it arrived, or the rest of the turn it cut: a row of that turn, so a row's gap above it rather than a turn's. */
function continuesTurnAbove(groups: readonly TimelineGroup[], index: number): boolean {
	const group = groups[index];
	if (!group || index === 0) return false;
	if (group.arrivedMidTurn) return true;
	let above = index - 1;
	if (!groups[above]!.arrivedMidTurn) return false;
	while (above > 0 && groups[above]!.arrivedMidTurn) above -= 1;
	const cut = groups[above]!;
	return !cut.arrivedMidTurn && cut.turnId !== undefined && cut.turnId === group.turnId;
}

/**
 * In a bubbles chat, each worker's spawn record in the part of its split turn that ran
 * `ao spawn`: a message sent while the command ran cuts the turn before the record lands.
 */
function withSpawnsAtCommand(groups: TimelineGroup[], bubbles: readonly boolean[]): TimelineGroup[] {
	const out = [...groups];
	groups.forEach((group, index) => {
		if (!bubbles[index] || !group.turnId) return;
		for (const record of group.items) {
			const started = spawnedBy(record);
			if (!started) continue;
			const parts = out.slice(0, index + 1).filter((part, at) => bubbles[at] && part.turnId === group.turnId);
			const command = spawnCommandOf(started, parts.flatMap((part) => part.items).filter((item) => item.sequence < record.sequence));
			const target = command ? out.findIndex((part) => part.items.includes(command)) : -1;
			if (target < 0 || target === index) continue;
			const items = [...out[target]!.items];
			let at = items.indexOf(command!) + 1;
			while (items[at] && spawnedBy(items[at]!)) at += 1;
			items.splice(at, 0, record);
			out[target] = { ...out[target]!, items };
			out[index] = { ...out[index]!, items: out[index]!.items.filter((item) => item !== record) };
		}
	});
	return out.filter((group, index) => group === groups[index] || stillDraws(group));
}

/** A group with rows left, still running, or ending other than completed, so a failure never vanishes with its rows. */
function stillDraws(group: TimelineGroup): boolean {
	return Boolean(group.live) || group.items.length > 0 || (group.outcome !== undefined && group.outcome.state !== "completed");
}

/** A report queued during another turn cuts that turn where it arrived; the reply to it stays where it happened. */
function reportsWhereTheyArrived(groups: readonly TimelineGroup[], byTurn: ReadonlyMap<string, ConversationTurn>, movedReports?: ReadonlySet<string>): { placed: TimelineGroup[]; hosts: Map<TimelineGroup, TimelineGroup[]>; waiting: TimelineGroup[] } {
	const isReport = (item: ConversationItem) => item.kind === "message" && item.role === "user" && workerUpdatesOf(item).some((update) => update.state !== undefined);
	const hosts = new Map<TimelineGroup, TimelineGroup[]>();
	const waiting: TimelineGroup[] = [];
	const drawnElsewhere = (group: TimelineGroup) => Boolean(group.turnId && movedReports?.has(group.turnId));
	const reportTurns = new Set(groups.filter((group) => group.turnId && !drawnElsewhere(group) && group.items[0] && isReport(group.items[0])));
	if (reportTurns.size === 0) return { placed: [...groups], hosts, waiting };
	const candidates = groups.filter((group) => group.turnId && !drawnElsewhere(group) && !reportTurns.has(group));
	const ranAt = (group: TimelineGroup, when: number) => {
		const turn = byTurn.get(group.turnId!);
		return Date.parse(turn?.startedAt ?? "") <= when && (group.live || Date.parse(turn?.completedAt ?? "") > when);
	};
	const placed = groups.flatMap((group): TimelineGroup[] => {
		if (!reportTurns.has(group)) return [group];
		const moved = group.items.flatMap((item) => {
			const arrived = carriedFromSequence.get(item) ?? item.sequence;
			const host = isReport(item) ? candidates.findLast((other) => other.turnId !== group.turnId && ranAt(other, Date.parse(item.createdAt))) : undefined;
			return host ? [{ item, host, arrived }] : [];
		});
		if (moved.length === 0) return [group];
		const settled = !group.outcome || group.outcome.state === "completed";
		const alone = moved.length === 1 && group.items.length === 1 && !group.live && settled;
		const reports = moved.map(({ item, host, arrived }, index): TimelineGroup => {
			const report: TimelineGroup = alone
				? { ...group, liveStartedAt: item.createdAt, arrivedMidTurn: true }
				: { key: index === 0 && item === group.items[0] ? group.key : `${group.key}:${item.id}`, turnId: group.turnId, anchor: item === group.items[0] ? group.anchor : arrived, items: [item], liveStartedAt: item.createdAt, arrivedMidTurn: true };
			hosts.set(host, [...(hosts.get(host) ?? []), report]);
			return report;
		});
		if (alone) return reports;
		const movedItems = new Set(moved.map(({ item }) => item));
		const rest = group.items.filter((item) => !movedItems.has(item));
		const reply = { ...group, key: `${group.key}:reply`, anchor: rest[0]?.sequence ?? moved.at(-1)!.item.sequence, items: rest };
		if (rest.length > 0) return [...reports, reply];
		if (group.live || !settled) waiting.push(reply);
		return reports;
	});
	return { placed, hosts, waiting };
}

/** A plan row showing only its own steps; the same object while those do not change, so the row keeps its identity. */
const ownPlanRows = new WeakMap<ConversationActivity, ConversationActivity>();
function ownPlanRow(item: ConversationActivity, own: ConversationPlan): ConversationActivity {
	if (own.steps === item.detail?.steps) return item;
	const cached = ownPlanRows.get(item);
	if (cached && sameContent(cached.detail?.steps, own.steps)) return cached;
	const row = { ...item, detail: { ...item.detail, steps: own.steps } };
	ownPlanRows.set(item, row);
	return row;
}

function isChildTurnStep(item: ConversationItem): boolean {
	return item.kind === "activity" && item.detail?.childTurn === true;
}

type TurnChanges = Pick<TimelineGroup, "diff" | "artifacts">;

/**
 * What each subagent's own turns changed, by the launch they belong to.
 *
 * Codex tracks a turn's diff per thread, so a child's edits land on the child's turn
 * and not in the parent's. That turn is left out of the timeline, so its changes are
 * counted on the turn that holds the launch instead, the way Claude's child edits
 * already count in the parent's.
 */
function childTurnChanges(segments: readonly TimelineGroup[], conversation: ConversationSubagents): Map<string, TurnChanges[]> {
	const launchOfStep = new Map<string, string>();
	for (const [launchId, steps] of conversation.steps) for (const step of steps) launchOfStep.set(step.id, launchId);
	const out = new Map<string, TurnChanges[]>();
	for (const segment of segments) {
		if (!segment.diff?.files.length && !segment.artifacts?.length) continue;
		const step = segment.items.find((item) => isChildTurnStep(item) && launchOfStep.has(item.id));
		const launchId = step && launchOfStep.get(step.id);
		if (!launchId) continue;
		const changes = out.get(launchId);
		const entry = { diff: segment.diff, artifacts: segment.artifacts };
		if (changes) changes.push(entry);
		else out.set(launchId, [entry]);
	}
	return out;
}

/** A segment's own changes with its subagents' added: a file both touched counts both. */
function withChildChanges(segment: TimelineGroup, changes: readonly TurnChanges[]): TimelineGroup {
	const files = new Map<string, DiffFile>();
	let truncated = segment.diff?.truncated === true;
	for (const diff of [segment.diff, ...changes.map((change) => change.diff)]) {
		if (!diff) continue;
		truncated ||= diff.truncated === true;
		for (const file of diff.files) {
			const seen = files.get(file.path);
			files.set(file.path, seen
				? { ...seen, additions: seen.additions + file.additions, deletions: seen.deletions + file.deletions }
				: file);
		}
	}
	const artifacts = new Map<string, TurnArtifactChange>();
	for (const list of [segment.artifacts, ...changes.map((change) => change.artifacts)]) {
		for (const artifact of list ?? []) if (!artifacts.has(artifact.path)) artifacts.set(artifact.path, artifact);
	}
	return {
		...segment,
		diff: files.size > 0 ? { files: [...files.values()], ...(truncated ? { truncated } : {}) } : segment.diff,
		artifacts: artifacts.size > 0 ? [...artifacts.values()] : segment.artifacts,
	};
}

/**
 * The turns that started inside each turn with no message of their own, such as the
 * turns of a Codex agent's subagents. Turns that run beside each other inside one belong
 * to it alone, so each of them stays whole.
 */
function turnsBeside(groups: readonly TimelineGroup[], byTurn: ReadonlyMap<string, ConversationTurn>): Map<TimelineGroup, TimelineGroup[]> {
	const beside = new Map<TimelineGroup, TimelineGroup[]>();
	const runs = groups
		.flatMap((group) => {
			const turn = group.turnId ? byTurn.get(group.turnId) : undefined;
			const startedAt = Date.parse(turn?.startedAt ?? "");
			const endedAt = turn?.state === "running" ? Infinity : Date.parse(turn?.completedAt ?? "");
			return Number.isFinite(startedAt) ? [{ group, startedAt, endedAt }] : [];
		})
		.sort((a, b) => a.startedAt - b.startedAt);
	let outer: (typeof runs)[number] | undefined;
	for (const run of runs) {
		// A subagent's own turn (Codex) shows on its subagent, not in the timeline, so
		// it neither cuts the parent it ran beside nor starts a run of its own.
		if (run.group.items.some(isChildTurnStep)) continue;
		const prompted = run.group.items.some((item) => item.kind === "message" && item.role === "user");
		if (outer && !prompted && run.startedAt > outer.startedAt && run.startedAt < outer.endedAt) {
			beside.set(outer.group, [...(beside.get(outer.group) ?? []), run.group]);
		} else outer = run;
	}
	for (const inner of beside.values()) inner.sort((a, b) => a.anchor - b.anchor);
	return beside;
}

/**
 * The parts of every turn in the order they happened. A part sorts by its first row. A
 * queued prompt is recorded when it is sent but runs later, so a turn also sorts no
 * earlier than the last row of every turn that ended before it started.
 */
function inDrawOrder(parts: TimelineGroup[], turns: readonly TimelineGroup[], byTurn: ReadonlyMap<string, ConversationTurn>): TimelineGroup[] {
	const time = (turnId: string | undefined, field: "startedAt" | "completedAt") =>
		Date.parse((turnId && byTurn.get(turnId)?.[field]) || "");
	const ended = turns
		.map((turn) => {
			const last = turn.items.at(-1)!.sequence;
			return { at: time(turn.turnId, "completedAt"), startedAt: time(turn.turnId, "startedAt"), last, lastSoFar: last };
		})
		.filter(({ at, startedAt }) => Number.isFinite(at) && !(startedAt > at))
		.sort((a, b) => a.at - b.at);
	for (let index = 1; index < ended.length; index += 1) ended[index]!.lastSoFar = Math.max(ended[index]!.last, ended[index - 1]!.lastSoFar);
	const position = (part: TimelineGroup) => {
		if (part.arrivedMidTurn) return part.anchor;
		const startedAt = time(part.turnId, "startedAt");
		let low = 0;
		let high = ended.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (ended[middle]!.at < startedAt) low = middle + 1;
			else high = middle;
		}
		let before = ended[low - 1]?.lastSoFar ?? -Infinity;
		// Timestamps parse to the millisecond, so a turn that ended as this one started
		// still ran first if it started earlier. That also leaves this turn out.
		for (let index = low; ended[index]?.at === startedAt; index += 1) {
			if (ended[index]!.startedAt < startedAt) before = Math.max(before, ended[index]!.last);
		}
		return before > part.anchor ? before + 0.001 : part.anchor;
	};
	return parts
		.map((part) => ({ part, at: position(part) }))
		.sort((a, b) => a.at - b.at)
		.map(({ part }) => part);
}

type ConversationSubagents = {
	steps: ReadonlyMap<string, ConversationActivity[]>;
	stepIds: ReadonlySet<string>;
	live: ReadonlySet<string>;
	stopped: boolean;
};

/**
 * Every launch's steps, read from the whole conversation before any turn is split.
 *
 * A child's records do not always land in its launch's AO turn. It keeps working while
 * the user steers, so its later steps and its hand-back land after the steer; and a
 * child that outlives its turn, or that the parent picks up again later, records into
 * a later turn or into none. Read one turn or one segment at a time, the team would
 * never get its report and the child's steps would read as loose parent work.
 *
 * `items` is the whole conversation in sequence order, so each child's steps keep the
 * order they happened in even when they span turns.
 *
 * A child can still be working while any AO turn holding its launch or one of its
 * steps runs. That is the real turn's state, so a launch before a steer, or a child
 * that has not recorded a step yet, does not read as finished with no report.
 */
function subagentsOfConversation(items: ConversationItem[], groups: readonly TimelineGroup[], stopped: boolean): ConversationSubagents | undefined {
	const launches = items.filter(isSubagentLaunch);
	if (launches.length === 0) return undefined;
	const { steps } = partitionSubagentSteps(items);
	const stepIds = new Set([...steps.values()].flat().map((step) => step.id));
	const liveItems = new Set(groups.flatMap((group) => (group.live ? group.items.map((item) => item.id) : [])));
	const live = new Set(
		launches
			.filter((launch) => liveItems.has(launch.id) || steps.get(launch.id)?.some((step) => liveItems.has(step.id)))
			.map((launch) => launch.id),
	);
	return { steps, stepIds, live, stopped };
}

/** Give one segment its own launches' steps and live state, and mark the steps it holds. */
function withSubagentSteps(segment: TimelineGroup, conversation: ConversationSubagents): TimelineGroup {
	const steps = new Map<string, ConversationActivity[]>();
	const stepIds = new Set<string>();
	const live = new Set<string>();
	for (const item of segment.items) {
		if (conversation.stepIds.has(item.id)) stepIds.add(item.id);
		else if (isSubagentLaunch(item)) {
			steps.set(item.id, conversation.steps.get(item.id) ?? []);
			if (conversation.live.has(item.id)) live.add(item.id);
		}
	}
	if (steps.size === 0 && stepIds.size === 0) return segment;
	return { ...segment, subagents: { steps, stepIds, live, stopped: conversation.stopped } };
}

type UserMessageCluster = {
	joinedAbove?: boolean;
	compactGapAbove?: boolean;
	joinedBelow?: boolean;
};

function isClubbableHumanMessage(item: ConversationItem | undefined, direction: "above" | "below"): item is ConversationMessage {
	if (!item || item.kind !== "message" || item.role !== "user" || item.origin !== "human") return false;
	if (item.continuation || item.fromAside || item.asideId) return false;
	if (relayedVia(item) || isOpeningBrief(item)) return false;
	if (item.delivery && item.delivery !== "accepted" && item.delivery !== "sending") return false;
	const { showBubble, hasLeadMedia } = humanMessageClusterShape(item);
	return showBubble && (direction === "below" || !hasLeadMedia);
}

function isClubbableHumanSteerAbove(item: ConversationItem | undefined): item is ConversationActivity {
	if (!item || item.kind !== "activity" || !isSteer(item)) return false;
	if (item.detail?.senderSessionId?.trim()) return false;
	if ((item.detail?.origin ?? "human") !== "human" || relayedVia(item)) return false;
	if (item.detail?.asideId || item.detail?.deliveredBeforeDelete) return false;
	if (item.detail?.pullRequestEvent || steeredBrowserFeedback(item)) return false;
	const { showBubble, hasLeadMedia } = steerActivityClusterShape(item);
	return showBubble && !hasLeadMedia;
}

function isClubbableHumanSteer(item: ConversationItem | undefined): item is ConversationActivity {
	if (!item || item.kind !== "activity" || !isSteer(item)) return false;
	if (item.detail?.senderSessionId?.trim()) return false;
	if ((item.detail?.origin ?? "human") !== "human" || relayedVia(item)) return false;
	if (item.detail?.asideId || item.detail?.pending || item.detail?.deliveredBeforeDelete) return false;
	if (item.detail?.pullRequestEvent || steeredBrowserFeedback(item)) return false;
	return steerActivityClusterShape(item).showBubble;
}

function userClusterAuthor(item: ConversationItem): string | undefined {
	if (item.kind === "message") return item.authorName?.trim() || undefined;
	if (item.kind === "activity") return item.detail?.authorName?.trim() || undefined;
	return undefined;
}

const placeInSlack = (item: ConversationItem) => slackPlaceOf(item.kind === "message" ? item : item.detail ?? {});

function canClubUserPair(upper: ConversationItem, lower: ConversationItem): boolean {
	if (userClusterAuthor(upper) !== userClusterAuthor(lower)) return false;
	if (placeInSlack(upper) !== placeInSlack(lower)) return false;
	if (isSteer(upper) && (lower.kind !== "activity" || !isSteer(lower) || Boolean(lower.detail?.pending))) return false;
	return true;
}

function isEmptyAssistantPlaceholder(item: ConversationItem | undefined): boolean {
	return item?.kind === "message" && item.role === "assistant" && item.text.trim() === "";
}

function hasVisibleWorkItem(item: ConversationItem, hiddenStepIds?: ReadonlySet<string>): boolean {
	if (hiddenStepIds?.has(item.id)) return false;
	if (isHumanRun(item)) return false;
	if (isEmptyAssistantPlaceholder(item)) return false;
	return true;
}

/**
 * A steer is the user speaking, so it opens a new visual turn even though the
 * provider keeps running the same one: everything before it settles into its own
 * "Worked for" row, and the steer starts a fresh Working row and reply. Back-to-back
 * steers with no agent work in between stay clubbed in one segment. A turn that
 * starts beside this one cuts it the same way, so this turn's later rows draw below it,
 * and so does a live turn's Working row before it has any. Only the last segment carries
 * the live state, outcome, diff and plan of the real turn.
 */
function splitTurn(
	group: TimelineGroup,
	beside: readonly TimelineGroup[],
	hiddenStepIds?: ReadonlySet<string>,
): TimelineGroup[] {
	const startedBetween = (from: number, to: number) => beside.findLast((turn) => turn.anchor > from && turn.anchor < to);
	const cutAt = (index: number, turn: TimelineGroup) =>
		({ index, key: `beside:${turn.arrivedMidTurn ? turn.key : turn.turnId}`, startedAt: turn.liveStartedAt ?? "", anchor: turn.anchor + 0.0005 });
	const cuts: Array<{ index: number; key: string; startedAt: string; anchor: number }> = [];
	let segmentHasWork = false;
	for (let index = 0; index < group.items.length; index += 1) {
		const item = group.items[index]!;
		if (index > 0) {
			if (item.kind === "activity" && isSteer(item) && !item.detail?.senderSessionId && segmentHasWork) {
				cuts.push({ index, key: `steer:${item.id}`, startedAt: item.createdAt, anchor: item.sequence });
				segmentHasWork = false;
				continue;
			}
			const turn = startedBetween(group.items[index - 1]!.sequence, item.sequence);
			if (turn) {
				cuts.push({ ...cutAt(index, turn), anchor: item.sequence });
				segmentHasWork = false;
			}
		}
		if (hasVisibleWorkItem(item, hiddenStepIds)) segmentHasWork = true;
	}
	const waitingOn = group.live ? startedBetween(group.items.at(-1)!.sequence, Infinity) : undefined;
	if (waitingOn) cuts.push(cutAt(group.items.length, waitingOn));
	if (cuts.length === 0) return [group];
	const bounds = [0, ...cuts.map((cut) => cut.index), group.items.length];
	const segmentStarts = [group.liveStartedAt ?? "", ...cuts.map((cut) => cut.startedAt)].map((time) => Date.parse(time));
	const lastIndex = cuts.length;
	return segmentStarts.map((_start, index) => {
		const items = group.items.slice(bounds[index], bounds[index + 1]);
		const cut = cuts[index - 1];
		const key = cut ? `${group.key}:${cut.key}` : group.key;
		// The first part keeps where the turn began, which may be above the loaded history.
		const anchor = cut ? cut.anchor : group.anchor;
		const startedAt = segmentStarts[index]!;
		if (index === lastIndex) {
			const priorMs = Number.isFinite(startedAt) ? startedAt - segmentStarts[0]! : 0;
			return {
				...group,
				key,
				anchor,
				items,
				liveStartedAt: Number.isFinite(startedAt) ? new Date(startedAt).toISOString() : group.liveStartedAt,
				outcome: group.outcome
					? {
						...group.outcome,
						durationMs:
							group.outcome.durationMs === undefined || !Number.isFinite(priorMs)
								? group.outcome.durationMs
								: Math.max(1_000, group.outcome.durationMs - priorMs),
					}
					: undefined,
			};
		}
		const endedAt = segmentStarts[index + 1]!;
		const splitBySteer = cuts[index]?.key.startsWith("steer:") ?? false;
		return {
			key,
			turnId: group.turnId,
			earlierSegment: true as const,
			anchor,
			items,
			...(splitBySteer ? { splitBySteer: true } : {}),
			outcome: {
				state: "completed" as const,
				durationMs:
					Number.isFinite(startedAt) && Number.isFinite(endedAt)
						? Math.max(1_000, endedAt - startedAt)
						: undefined,
			},
		};
	});
}

function isTurnlessClaim(item: ConversationItem | undefined): boolean {
	return item?.kind === "activity" && item.activityKind === "ao_action" && !item.turnId && aoActionName(item) === "pull_request.claimed";
}

/** A claim the daemon recorded itself names no turn: it is a step of the turn it landed in. */
function landedInTurn(item: ConversationItem, turn: Pick<ConversationTurn, "state" | "startedAt" | "completedAt"> | undefined): boolean {
	if (!turn || !isTurnlessClaim(item) || outlived.has(item)) return false;
	const at = Date.parse(item.createdAt);
	if (!turn.startedAt || !(at >= Date.parse(turn.startedAt))) return false;
	return turn.state === "running" || (turn.completedAt !== undefined && at <= Date.parse(turn.completedAt));
}

const NO_QUESTION_TURNS: ReadonlyMap<string, string> = new Map();

/**
 * A question asked without waiting belongs to the session, so the daemon stores it
 * with no turn even while one runs. It is drawn in the turn that was under way when
 * it was asked: by time, or by where the turn's rows are when a turn has no times.
 * Between overlapping turns, the one whose row it follows wins, else the latest.
 */
function turnsQuestionsWereAskedIn(snapshot: ConversationSnapshot, undrawn?: ReadonlySet<string>): ReadonlyMap<string, string> {
	const questions = snapshot.items.filter((item) => item.kind === "activity" && item.activityKind === "user_input" && !item.turnId && !carriedInto.has(item));
	if (questions.length === 0) return NO_QUESTION_TURNS;
	const rows = new Map<string, { first: number; last: number }>();
	for (const item of snapshot.items) {
		const turnId = carriedInto.get(item) ?? item.turnId;
		if (!turnId) continue;
		const seen = rows.get(turnId);
		rows.set(turnId, { first: Math.min(seen?.first ?? item.sequence, item.sequence), last: Math.max(seen?.last ?? item.sequence, item.sequence) });
	}
	const asked = new Map<string, string>();
	for (const question of questions) {
		const at = Date.parse(question.createdAt);
		const before = snapshot.items.findLast((item) => item.sequence < question.sequence && (carriedInto.get(item) ?? item.turnId));
		const runningThen = snapshot.turns.filter((turn) => {
			const span = rows.get(turn.id);
			if (!span || turn.rolledBack || undrawn?.has(turn.id)) return false;
			const started = turn.startedAt ? Date.parse(turn.startedAt) : Number.NaN;
			const completed = turn.completedAt ? Date.parse(turn.completedAt) : Number.NaN;
			const spans = span.first <= question.sequence && (turn.state === "running" || span.last > question.sequence);
			if (!Number.isFinite(at) || !Number.isFinite(started)) return spans;
			return at >= started && (turn.state === "running" || (Number.isFinite(completed) ? at <= completed : spans));
		});
		const beside = before && (carriedInto.get(before) ?? before.turnId);
		const turn = runningThen.find((entry) => entry.id === beside) ?? runningThen.at(-1);
		if (turn) asked.set(question.id, turn.id);
	}
	return asked;
}

function isHumanRun(item: ConversationItem | undefined): boolean {
	return (item?.kind === "message" && item.role === "user") || (item?.kind === "activity" && isSteer(item));
}

/** Conversation records that stay readable outside a settled turn's folded work. */
function readsBelowReply(run: TimelineRun): boolean {
	const item = run.items[0];
	return item?.kind === "activity" && (item.detail?.event === "bot_reply" || item.detail?.event === SLACK_NEEDED_EVENT);
}

/** A run of the agent's own words: what a bubbles chat keeps of a turn's work. */
function isReplyRun(run: TimelineRun): boolean {
	const item = run.items[0];
	return run.kind === "single" && item?.kind === "message" && item.role === "assistant";
}

/** `noFold`: no "Worked for" is drawn. `carded`: the artifacts the card under the reply shows. */
type FoldRules = { bubbles: boolean; noFold: boolean; noReply: boolean; carded?: readonly TurnArtifactChange[] };
const LIVE_BUBBLES: FoldRules = { bubbles: true, noFold: true, noReply: false };

function isNoticeRun(run: TimelineRun, rules: FoldRules): boolean {
	return run.items.some((item) => isNoticeItem(item, rules));
}

function isNoticeItem(item: ConversationItem | undefined, { bubbles, noFold, noReply, carded }: FoldRules): boolean {
	if (item?.kind !== "activity") return false;
	if (item.activityKind === "error") return true;
	// With no reply to say what went wrong, a failed call is all that tells the reader.
	if (noReply && !bubbles && isOrdinaryActivity(item) && isFailedCall(item) && !isFailedSpawn(item)) return true;
	if (item.activityKind === "user_input") return item.status !== "pending";
	// An artifact's line folds only when the card under the reply shows that artifact.
	if (item.detail?.event === "artifact") return noFold || !carded?.some((artifact) => artifact.path === item.detail?.artifact?.path);
	// A claim that joined this turn has no other place to be drawn.
	if (isTurnlessClaim(item)) return noFold;
	// A compaction stays too: it is where the agent's earlier history was summarized.
	return item.detail?.event !== undefined && !isSteer(item) && item.activityKind !== "plan";
}

const NO_BATCHED_REPORTS: BatchedReports = { under: new Map(), moved: new Set() };
const EMPTY_DISCLOSURE_OVERRIDES: Readonly<Record<string, boolean>> = Object.freeze({});

/**
 * What a turn reads of the timeline-wide flags, so a send or steer redraws only
 * the turns it changes. A turn uses `editBusy` only in the message being edited,
 * and `busy` only on an approval card; other turns get the same value every time
 * and keep their memoized render.
 */
function turnEditing(group: TimelineGroup, edit: MessageEditDraft | undefined): boolean {
	return Boolean(edit && group.items.some((item) => item.kind === "message" && item.turnId === edit.turnId));
}
function turnShowsApproval(group: TimelineGroup): boolean {
	return group.items.some((item) => item.kind === "activity" && item.activityKind === "approval");
}

const detachedActions = new WeakMap<ConversationItem, ConversationItem>();
const outlived = new WeakSet<ConversationItem>();

/** An AO action filed under a turn the timeline drops, as a turn-less row; anything else unchanged. */
function outlivingAction(item: ConversationItem, dropped: ReadonlySet<string>): ConversationItem {
	if (item.kind !== "activity" || (item.activityKind !== "ao_action" && item.detail?.event !== "bot_reply" && !isSlackRecord(item)) || !item.turnId || !dropped.has(item.turnId)) return item;
	let detached = detachedActions.get(item);
	if (!detached) {
		detached = { ...item, turnId: undefined };
		detachedActions.set(item, detached);
		outlived.add(detached);
	}
	return detached;
}

// Forgotten by pruning, kept while the app runs so Undo can restore its notes or a late arrival settle them.
const forgottenCarried = new Map<string, { entry: CarriedByMessage; notes: ReadonlyMap<string, string>; restored?: true }>();

const carriedRows = new WeakMap<ConversationItem, ConversationItem>();
const carriedInto = new WeakMap<ConversationItem, string>();
const carriedFromSequence = new WeakMap<ConversationItem, number>();

/** The items with each answer back where it was sent. */
function withAnswers(items: readonly ConversationItem[], answers: readonly ConversationItem[]): ConversationItem[] {
	const list = [...items];
	for (const answer of answers) {
		const next = list.findIndex((item) => item.sequence > answer.sequence);
		list.splice(next < 0 ? list.length : next, 0, answer);
	}
	return list;
}

function atCarrier(items: ConversationItem[], deliveries: readonly BatchedDelivery[], moved: ReadonlySet<string>): ConversationItem[] {
	if (deliveries.length === 0) return items;
	const steers = new Map(items.flatMap((item) => (item.kind === "activity" && item.turnId && isSteer(item) ? [[item.id, item] as const] : [])));
	const leaders = new Map<string, ConversationItem>();
	for (const item of items) {
		if (item.kind === "message" && item.role === "user" && item.turnId && !leaders.has(item.turnId)) leaders.set(item.turnId, item);
	}
	const carriers = new Map(deliveries.flatMap((delivery) => {
		const carrier = delivery.steerActivityId ? steers.get(delivery.steerActivityId) : leaders.get(delivery.deliveredWithTurnId);
		return carrier && !moved.has(delivery.turnId) ? [[delivery.turnId, carrier] as const] : [];
	}));
	if (carriers.size === 0) return items;
	const sentAt = (turnId: string) => {
		const carrier = carriers.get(turnId);
		const index = carrier?.kind === "activity" ? carrier.detail?.providerInputSourceTurnIds?.indexOf(turnId) ?? -1 : -1;
		return index < 0 ? Number.MAX_SAFE_INTEGER : index;
	};
	const carried = items.filter((item) => item.turnId && carriers.has(item.turnId));
	const blocks = new Map<ConversationItem, ConversationItem[]>();
	for (const item of carried.sort((a, b) => sentAt(a.turnId!) - sentAt(b.turnId!) || a.sequence - b.sequence)) {
		const carrier = carriers.get(item.turnId!)!;
		const block = blocks.get(carrier);
		if (block) block.push(item);
		else blocks.set(carrier, [item]);
	}
	const isCarried = new Set(carried);
	const place = new Map([...blocks].flatMap(([carrier, block]) => {
		const next = items.reduce((min, item) => (!isCarried.has(item) && item.sequence > carrier.sequence && item.sequence < min ? item.sequence : min), carrier.sequence + 1);
		return block.map((item, index) => [item, carrier.sequence + ((next - carrier.sequence) * (index + 1)) / (block.length + 1)] as const);
	}));
	return items
		.map((item) => {
			const carrier = item.turnId ? carriers.get(item.turnId) : undefined;
			const sequence = place.get(item);
			if (!carrier || sequence === undefined) return item;
			const cached = carriedRows.get(item);
			if (cached && carriedInto.get(cached) === carrier.turnId && cached.sequence === sequence) return cached;
			const row = { ...item, sequence };
			carriedRows.set(item, row);
			carriedInto.set(row, carrier.turnId!);
			carriedFromSequence.set(row, item.sequence);
			return row;
		})
		.sort((a, b) => a.sequence - b.sequence);
}

/** A question still waiting for an answer in the conversation: a review offer always, any other only in a bubbles chat. */
function isPendingQuestionRun(run: TimelineRun, bubbleReplies: boolean): boolean {
	const item = run.items[0];
	return run.kind === "single" && item?.kind === "activity" && item.activityKind === "user_input" && item.status === "pending" && (bubbleReplies || Boolean(reviewOffer(item)));
}

/** Mirrors the items `TimelineItem` draws nothing for, so they cannot fill an empty accordion. */
function rendersNothing(run: TimelineRun): boolean {
	const item = run.items[0];
	if (run.kind !== "single" || !item) return false;
	if (item.kind === "message") return item.role === "assistant" && item.text.trim() === "";
	return (item.activityKind === "user_input" || item.activityKind === "approval") && item.status === "pending";
}

export const CHAT_WELCOME_HEADINGS = [
	"chat.welcome.heading",
	"chat.welcome.heading.2",
	"chat.welcome.heading.3",
	"chat.welcome.heading.4",
	"chat.welcome.heading.5",
	"chat.welcome.heading.6",
	"chat.welcome.heading.7",
	"chat.welcome.heading.8",
	"chat.welcome.heading.9",
	"chat.welcome.heading.10",
	"chat.welcome.heading.11",
	"chat.welcome.heading.12",
	"chat.welcome.heading.13",
	"chat.welcome.heading.14",
	"chat.welcome.heading.15",
] as const;

export const ORCHESTRATOR_WELCOME_HEADINGS = [
	"chat.welcome.orchestratorHeading",
	"chat.welcome.orchestratorHeading.2",
	"chat.welcome.orchestratorHeading.3",
	"chat.welcome.orchestratorHeading.4",
	"chat.welcome.orchestratorHeading.5",
	"chat.welcome.orchestratorHeading.6",
	"chat.welcome.orchestratorHeading.7",
	"chat.welcome.orchestratorHeading.8",
	"chat.welcome.orchestratorHeading.9",
	"chat.welcome.orchestratorHeading.10",
	"chat.welcome.orchestratorHeading.11",
	"chat.welcome.orchestratorHeading.12",
	"chat.welcome.orchestratorHeading.13",
	"chat.welcome.orchestratorHeading.14",
	"chat.welcome.orchestratorHeading.15",
] as const;

function pickWelcomeHeading<T extends readonly [string, ...string[]]>(headings: T, seed: number): T[number] {
	const raw = Math.floor(seed * headings.length);
	const index = Math.min(Math.max(raw, 0), headings.length - 1);
	return headings[index] ?? headings[0];
}

// Each chip names its request in a few words; picking it fills in the whole request.
const ARTIFACT_PROMPTS = [
	{ prompt: "chat.welcome.artifactPrompt.plan", chip: "chat.welcome.chip.plan", icon: ListTodo },
	{ prompt: "chat.welcome.artifactPrompt.compare", chip: "chat.welcome.chip.compare", icon: Columns2 },
	{ prompt: "chat.welcome.artifactPrompt.notes", chip: "chat.welcome.chip.notes", icon: NotebookPen },
	{ prompt: "chat.welcome.artifactPrompt.slides", chip: "chat.welcome.chip.slides", icon: Presentation },
] as const;

/** An orchestrator's: each one fans out into workers, so the first task shows what it does. */
const ORCHESTRATOR_PROMPTS = [
	{ prompt: "chat.welcome.orchestratorPrompt.refine", chip: "chat.welcome.chip.refine", icon: Wrench },
	{ prompt: "chat.welcome.orchestratorPrompt.bug", chip: "chat.welcome.chip.bug", icon: Bug },
	{ prompt: "chat.welcome.orchestratorPrompt.tests", chip: "chat.welcome.chip.tests", icon: FlaskConical },
	{ prompt: "chat.welcome.orchestratorPrompt.audit", chip: "chat.welcome.chip.audit", icon: ShieldCheck },
] as const;

// A plain chat has no sample requests.
const WELCOME_PROMPTS = {
	artifact: { label: "chat.welcome.artifactPrompts", prompts: ARTIFACT_PROMPTS },
	orchestrator: { label: "chat.welcome.orchestratorPrompts", prompts: ORCHESTRATOR_PROMPTS },
} as const;
type WelcomeKind = keyof typeof WELCOME_PROMPTS | "chat";

/** The heading settling into the space the sample prompts leave: a soft deceleration. */
const WELCOME_SETTLE = { duration: MOTION_S.panel, ease: EASE_DRAWER } as const;

/**
 * An empty chat's heading and sample requests, standing on the composer's top
 * edge. Picking a request fills the composer.
 *
 * The stack hangs from the composer instead of sharing its centered column, so the
 * composer never moves while the prompts come and go: typing fades them where they
 * stand and the heading glides down into their place. Every frame is a transform or
 * an opacity, so the animation that starts on the first keystroke never relays out
 * the page while the user types.
 */
function WelcomeStack({ heading, pageHeading, lead, showPrompts: promptsAllowed = true, promptsOpen: promptsWanted, kind, unavailable = false, onPick }: { heading: string; pageHeading: boolean; lead?: ReactNode; showPrompts?: boolean; promptsOpen: boolean; kind: WelcomeKind; unavailable?: boolean; onPick: (text: string) => void }) {
	const promptSet = kind === "chat" ? undefined : WELCOME_PROMPTS[kind];
	const showPrompts = promptsAllowed && promptSet !== undefined;
	const promptsOpen = showPrompts && promptsWanted;
	const hasLead = Boolean(lead);
	const { t } = useTranslation();
	// A side or reviewer chat beside the main one must not add a second level-one heading.
	const Heading = pageHeading ? motion.h1 : motion.h2;
	const reducedMotion = useReducedMotion();
	// The prompts sit out of the flow, pinned to the composer's top edge, and this
	// spacer holds their room. When they leave, the spacer closes at once and the
	// prompts travel down with the heading, tucking behind the composer's top edge
	// (the stack clips below it) as they fade; coming back, they rise out of it.
	//
	// Their height comes from an invisible copy that is always laid out, so the
	// stack's full room is known from the first frame even when a restored draft
	// keeps the prompts hidden, and it never changes as typing hides or shows them.
	// The composer keeps that room above it, so it stays put.
	const stackRef = useRef<HTMLDivElement>(null);
	const headingRef = useRef<HTMLHeadingElement>(null);
	const leadRef = useRef<HTMLDivElement>(null);
	const ghostRef = useRef<HTMLUListElement>(null);
	useLayoutEffect(() => {
		const heading = headingRef.current;
		const ghost = ghostRef.current;
		const leadBox = leadRef.current;
		const stack = stackRef.current;
		const dock = stack?.closest<HTMLElement>(".cursor-chat-composer-dock") ?? null;
		if (!heading) return;
		const measure = () => {
			const ghostHeight = ghost?.offsetHeight ?? 0;
			const room = (leadBox?.offsetHeight ?? 0) + heading.offsetHeight + (Number.parseFloat(getComputedStyle(heading).marginBottom) || 0) + ghostHeight;
			stack?.style.setProperty("--welcome-prompts-height", `${ghostHeight}px`);
			dock?.style.setProperty("--welcome-room", `${room}px`);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(heading);
		if (ghost) observer.observe(ghost);
		if (leadBox) observer.observe(leadBox);
		return () => {
			observer.disconnect();
			dock?.style.removeProperty("--welcome-room");
		};
	}, [hasLead, showPrompts]);
	const chips = (onClick?: (text: string) => void) => (promptSet?.prompts ?? []).map(({ prompt, chip, icon: Icon }) => (
		<li key={prompt}>
			<Button
				type="button"
				variant="quiet"
				shape="pill"
				title={onClick ? t(prompt) : undefined}
				tabIndex={onClick ? undefined : -1}
				className="welcome-prompt-suggestion border-border"
				disabled={unavailable}
				onClick={onClick ? () => onClick(t(prompt)) : undefined}
			>
				<Icon aria-hidden="true" className="size-icon-sm shrink-0" />
				<span className="whitespace-nowrap">{t(chip)}</span>
			</Button>
		</li>
	));
	return (
		<div ref={stackRef} className="pointer-events-none absolute inset-x-0 bottom-full flex flex-col items-center [clip-path:inset(-100vh_-100vw_0_-100vw)]">
			{lead ? <div ref={leadRef} className="pointer-events-auto mb-3 flex justify-center transition-opacity duration-normal ease-out motion-reduce:transition-none [[data-chat-composer-box][data-suggest-open]>*>&]:pointer-events-none [[data-chat-composer-box][data-suggest-open]>*>&]:opacity-0">{lead}</div> : null}
			<Heading
				ref={headingRef}
				layout={reducedMotion ? false : "position"}
				// Glide only when the prompts come or go. The first measurement fills the
				// spacer on mount, and a resize can change it; neither is a move to animate,
				// or every new chat would open with the heading rising into place.
				layoutDependency={promptsOpen}
				transition={{ layout: WELCOME_SETTLE }}
				// The `/` and `@` menus open where the heading stands, so it steps aside for them.
				// Anchored on the composer box alone: a group-has variant would restyle the app
				// on every DOM change (style-invalidation.test.ts).
				className="mb-5 text-center text-2xl font-normal tracking-tight text-foreground transition-opacity duration-normal ease-out motion-reduce:transition-none [[data-chat-composer-box][data-suggest-open]>*>&]:opacity-0 sm:text-3xl"
			>
				{heading}
			</Heading>
			<div aria-hidden="true" className="w-full shrink-0" style={{ height: promptsOpen ? "var(--welcome-prompts-height, 0px)" : 0 }} />
			{showPrompts ? (
				<ul ref={ghostRef} aria-hidden="true" className="invisible absolute inset-x-0 bottom-0 flex flex-wrap justify-center gap-2 pb-4">
					{chips()}
				</ul>
			) : null}
			<AnimatePresence initial={false}>
				{promptsOpen ? (
					<motion.div
						key="welcome-prompts"
						className="pointer-events-auto absolute inset-x-0 bottom-0"
						initial={{ opacity: 0, y: "100%" }}
						// Rise with the heading, on the heading's curve, fading in a little behind it.
						animate={{ opacity: 1, y: 0, transition: reducedMotion ? { duration: 0 } : { y: WELCOME_SETTLE, opacity: { duration: MOTION_S.slow, delay: 0.06, ease: EASE_OUT } } }}
						// Sink with the heading; the fade finishes before they reach the composer.
						exit={{ opacity: 0, y: "100%", transition: reducedMotion ? { duration: 0 } : { y: WELCOME_SETTLE, opacity: { duration: MOTION_S.moderate, ease: EASE_OUT } } }}
					>
						<ul aria-label={promptSet ? t(promptSet.label) : undefined} className="flex flex-wrap justify-center gap-2 pb-4">
							{chips(onPick)}
						</ul>
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}

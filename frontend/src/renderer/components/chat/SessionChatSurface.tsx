import { CloudSuggestionChatCard } from "../cloud-suggestions/CloudSuggestionCard";
import { apiErrorException } from "../../lib/api-error-exception";
import { markAgentSwitched } from "../../lib/agent-switch-coachmark";
import type { components } from "../../../api/schema";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { useNextAgentAccount, useSessionAccountSwitch } from "../SessionAccountSummary";
import { agentAccountProviderFor } from "../../hooks/useAgentAccounts";
import type { OpenFileAnnotation } from "../../../shared/chat-file-reference";
import { ForkSessionContext } from "../SessionForkControls";
import { useTranslation } from "react-i18next";
import { agentLabel } from "../../lib/agent-options";
import { useImportedAgentBlock } from "../../lib/session-import";
import { useQuietReveal } from "../../lib/quiet-reveal";
import { useIndependentSideChats } from "./IndependentSideChats";
import { sideMainSettings } from "./sideConversation";
import { useSideChatSurface } from "./sideChatSelection";
import { ChatImageSourceProvider } from "./chat-image-source";
import { type SideChatTabs, type SideChatsState, useSideChatsAvailable } from "../../lib/side-chats";
/**
 * The central surface for a chat-mode session.
 *
 * Mounted by SessionView when the session's persisted mode is `chat`. It owns the
 * conversation query and command wiring so ChatWorkspace stays a pure view of a
 * snapshot — which is what lets the same component render fixtures in the dev
 * preview and live data here.
 */

import { AlertTriangle, Loader2 } from "@/components/app-icons";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { hashKey, type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { canResumeAgent } from "../../hooks/useCanResumeAgent";
import { isDeliveredSteer } from "./background-turns";
import { useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { useSettings } from "../../hooks/useSettings";
import { useLoopbackReach } from "../../hooks/useHostLoopback";
import { useHostConnection } from "../../hooks/useHostConnection";
import { cachedRemoteOrchestrator, workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { cloudBotTarget, cloudMentionTooLong, sendToCloudBots } from "../../lib/cloud-bot-mentions";
import { relayToRemoteBots, remoteRelay, type RemoteBotTarget } from "../../lib/remote-bot-mentions";
import { useChatPermissionModes } from "../../hooks/useChatPermissionModes";
import { useChatMessageFocus, useChatNavigationRequest } from "../../hooks/useChatMessageFocus";
import { clearChatItemFocus, useChatItemFocus } from "../../lib/chat-item-focus";
import { useChatModelChoices } from "../../hooks/useChatModelChoices";
import { apiErrorCode, apiErrorMessage } from "../../lib/api-client";
import { forgetLaunchSettings, forgetOpeningStart, LaunchSettingsBar, launchSettingsFor, openingStartFor } from "./LaunchSettingsBar";
import { readChatSkills, rememberChatSettingsTemplate, rememberChatSkills } from "../../lib/chat-settings-template";
import {
	clearConversationProviderCatalogs,
	conversationQueryKey,
	invalidateConversationProviderCatalogs,
	isSeededConversationSnapshot,
	ProviderSwitchFailed,
	useConversation,
	useConversationCommands,
	useConversationConfigOptions,
	useConversationModels,
	useConversationSkills,
	useAttachmentLeases,
	useProviderSwitchCommand,
	useStageAttachments,
	useWorkspaceFilePaths,
} from "../../hooks/useConversation";
import { useConversationPromptSuggestion } from "../../hooks/useConversationPromptSuggestion";
import { useRememberProjectPermissions } from "../../hooks/useRememberProjectPermissions";
import { useLatestCallback } from "../../hooks/useStable";
import { useSessionBrowserLink } from "../../hooks/useSessionBrowserLink";
import { subscribeSessionSearchReveal, takeSessionSearchReveal, type SessionSearchReveal } from "../../lib/session-search-reveal";
import { sessionUiKey } from "../../lib/hosts";
import { useSidebarViewStore } from "../../stores/sidebar-view-store";
import { readChatLastModel, rememberChatLastModel } from "../../lib/chat-last-model";
import type { ChatDraftExcerptReference } from "../../lib/chat-drafts";
import { clientForSessionHost } from "../../lib/host-clients";
import type { ShellTerminal } from "../../hooks/useShellTerminals";
import { useSessionLinkNavigation } from "../../lib/use-session-link-navigation";
import { usePullRequestLinkOpen } from "../../lib/use-pr-link-open";
import type { Theme } from "../../stores/ui-store";
import { activeTurn, can, pendingApproval, pendingUserInput } from "../../types/conversation";
import type { ChatSkill, ConversationItem, ConversationSnapshot, McpServer, TurnSettings } from "../../types/conversation";

const NO_MCP_SERVERS: readonly McpServer[] = [];
type WorkspaceSend = NonNullable<ChatWorkspaceProps["onSend"]>;
const BTW_SKILL: ChatSkill = { name: "btw", displayName: "btw", description: "Open a new side chat", source: "AO" };
import type { TerminalTarget } from "../../types/terminal";
import { isOrchestratorSession, STANDALONE_WORKSPACE_ID, sessionIsActive, workerSessions, type WorkspaceSession, type WorkspaceSummary } from "../../types/workspace";
import { agentModelDisplayLabel } from "../../lib/agent-model-choices";
import { ComposerErrorNotice, PendingModelSwitchNotice, hasPendingEffortDiff, switchEffort, type PendingAgentSwitch } from "./AgentSwitchPicker";
import { AGENT_SWITCH_FAILED } from "../../lib/composer-send-failure";
import { uiUsage } from "../../lib/ui-usage-telemetry";
import { SessionBackgroundTasks } from "../BackgroundTasks";
import { HostReconnectingEmpty } from "../HostOfflineStatus";
import { useConnectorRestartStore, type ReadyConnector } from "../../stores/connector-restart-store";
import { ChatConnectorsMenu } from "./ChatConnectorsMenu";
import { ConnectorProposalDock, connectorAskIn } from "./ConnectorProposalDock";
import { SessionRestoreComposerRow, useSessionRestoreInFlight } from "../SessionRestoreComposerRow";
import type { BackgroundTask } from "../../hooks/useBackgroundTasks";
import { useUiStore } from "../../stores/ui-store";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { useTranscriptTiming } from "../../lib/performance-telemetry";
import { ReportChatSetUp, STALLED_SETUP_MS } from "./ChatTimelineItems";
import { CONTINUE_STOPPED_TURN_PROMPT, ChatWorkspace, SENT_OUTSIDE_TRANSCRIPT, continuableTurnId, type ChatFindRequest, type ChatWorkspaceProps } from "./ChatWorkspace";
import { HiddenWorkerReportsContext } from "./WorkerUpdates";
import { ChatGoalBar } from "./ChatGoalBar";
import { pendingAttachmentPath, stagedAttachmentParts, withAttachmentReferences } from "./messageAttachments";
import { useConversationGoal } from "../../hooks/useConversationGoal";
import { useShownConversation } from "../../hooks/useShownConversation";
import type { PreparedSend } from "../../lib/cloud-sent-messages";
import { rememberSentAttachments } from "../../lib/sent-attachment-previews";
import { startingConversationSnapshot } from "./OrchestratorStartingChat";
import { hasProviderPermissionMode, withUltracode } from "./TurnSettingsBar";
import { useComposerReferences } from "./useComposerReferences";
import { useComposerBots } from "./useComposerBots";
import type { SubagentTabsHost } from "./SubagentPanel";
import { isWindowsPlatform } from "../../lib/platform";
import { isWindowsFileSystemPlatform, isWindowsWorkspacePath } from "../../lib/workspace-file-path";

export interface ConversationWorkState {
	controllerBusy: boolean;
	hasRunningTurn: boolean;
	queuedTurnCount: number;
}

function wireExcerpts(excerpts: readonly ChatDraftExcerptReference[] | undefined) {
	return excerpts?.map((excerpt) => ({
		id: excerpt.id, order: excerpt.order, snapshot: excerpt.snapshot,
		conversationId: excerpt.conversationId,
		messageId: excerpt.messageId,
		revision: excerpt.revision,
		text: excerpt.text,
		comment: excerpt.comment,
	}));
}

/**
 * What Resume sends with the agent picked after a usage limit. The request that hit the limit
 * is not in this text: the daemon puts it in the switch's handoff note, under "Unfinished
 * request", for the turn the switch names (`resumeTurnId`).
 */
const RESUME_ON_PICKED_AGENT_PROMPT = "The previous agent hit its usage limit before it could answer. Carry on with the unfinished request from your handoff note.";

export const SessionChatSurface = memo(function SessionChatSurface({
	sideChatContainer,
	sideChatsHosted = true,
	onSideChatTabsChange,
	onSideChatsChange,
	connectorsContainer,
	subagentContainer,
	onRevealSubagents,
	subagentTabs,
	session,
	hostId,
	assetBaseUrl,
	reviewerTerminal,
	onOpenReviewerTerminal,
	reviewerChat,
	onOpenReviewerChat,
	reviewerChatSelected,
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
	onOpenShell,
	openingShell,
	shellError,
	onOpenFiles,
	onOpenFile,
	onOpenFileDefault,
	onOpenArtifact,
	onOpenFileAnnotation,
	onOpenLinkInBrowser,
	browserHandoff,
	pullRequestPanelSessions,
	headerActions,
	sessionTabAction,
	tabStripAction,
	workspaceTabs,
	workspaceTabActions,
	workspaceActiveTabKey,
	workspaceFileActive,
	auxiliaryTabOrder,
	onAuxiliaryTabOrderChange,
	controllerTransitioning,
	accountMoving,
	accountMoveQueues,
	agentResuming,
	controllerResumeError,
	controllerResumeOpenElsewhere,
	newWorkDisabled,
	arriving,
	arrival,
	movedAt,
	onConversationWorkChange,
	interfaceSwitch,
	itemFilter,
	welcomeHeading,
	welcomeLead,
	welcomePrompts,
	composerTray,
	timelineStart,
	timelineStartWithOlder,
	openDocked,
	hideComposer,
	hideHeader,
}: {
	/**
	 * Keeps only the timeline items this returns, such as a bot's chat hiding
	 * its workers' reports. Absent shows every item.
	 */
	itemFilter?: (items: ConversationItem[]) => ConversationItem[];
	/** The empty chat's heading, in place of the usual one (a bot's first page). */
	welcomeHeading?: string;
	/** Shown above the empty chat's heading, such as a bot's mascot. */
	welcomeLead?: ReactNode;
	/** Off to show no sample prompts in the empty chat. */
	welcomePrompts?: boolean;
	/**
	 * A chat shown beside the one in use, such as a split pane: no header or
	 * page heading, and the window's tab shortcuts stay with the main chat.
	 */
	hideHeader?: boolean;
	/** A tray tucked under the composer while the chat is empty, such as a bot's repos. */
	composerTray?: ReactNode;
	/** Shown before the first message, such as a bot's setup answers. */
	timelineStart?: ReactNode;
	/** Shows `timelineStart` even while older messages are still unread, such as a bot's open setup question. */
	timelineStartWithOlder?: boolean;
	/** Opens with the composer docked at the bottom even while the chat is empty, so no welcome page shows (a bot's chat). */
	openDocked?: boolean;
	/** Leaves the composer out, such as while a bot's setup questions are open. */
	hideComposer?: boolean;
	/** The switch to the terminal view, for states without the tab strip and its menu, and its error. */
	interfaceSwitch?: { control: ReactNode; errorNotice?: ReactNode };
	connectorsContainer?: HTMLDivElement | null;
	sideChatContainer?: HTMLDivElement | null;
	/** False where the chat is drawn with no Side chat tab to open, so /btw asks for the session's own page. */
	sideChatsHosted?: boolean;
	/** Whether this session has any side chat, and whether one is being created, once its list has loaded. */
	onSideChatTabsChange?: (tabs: SideChatTabs) => void;
	onSideChatsChange?: (state: SideChatsState) => void;
	/** The inspector's Subagents tab body while that tab shows; null otherwise. */
	subagentContainer?: HTMLDivElement | null;
	/** Brings the Subagents tab up the way the host switches any inspector tab, resizing it on the way. */
	onRevealSubagents?: () => void;
	/** Set where each subagent opens in a tab of its own (an orchestrator's page). */
	subagentTabs?: SubagentTabsHost;
	session: WorkspaceSession;
	/** Owning daemon for a remote session; omitted for the local daemon. */
	hostId?: string;
	assetBaseUrl?: string;
	reviewerTerminal?: { handleId: string; harness: string };
	onOpenReviewerTerminal?: (target: { handleId: string; harness: string }) => void;
	reviewerChat?: { reviewId: string; harness: string };
	onOpenReviewerChat?: (target: { reviewId: string; harness: string }) => void;
	reviewerChatSelected?: boolean;
	onSessionRenamed?: () => void | Promise<void>;
	reviewerTarget?: Extract<TerminalTarget, { kind: "reviewer" }>;
	onSelectChat?: () => void;
	/** This session's standalone shells, rendered as tabs in the chat header. */
	shellTerminals?: ShellTerminal[];
	/** The selected shell pane, if any. Mirrors reviewerTarget. */
	shellTarget?: Extract<TerminalTarget, { kind: "shell" }>;
	onSelectShellTerminal?: (handleId: string) => void;
	onCloseShellTerminal?: (handleId: string) => void;
	onRenameShellTerminal?: (handleId: string, title: string) => void;
	daemonReady?: boolean;
	theme?: Theme;
	onOpenShell?: () => void;
	openingShell?: boolean;
	shellError?: string;
	/** Opens the Files inspector from a turn's changed-files Review control. */
	onOpenFiles?: () => void;
	/** Opens the Files inspector focused on one changed path. */
	onOpenFile?: (path: string, line?: number) => void;
	/** Opens a chat file path in the OS default app on local desktop (e.g. Cmd/Ctrl-click). */
	onOpenFileDefault?: (path: string) => void | Promise<void>;
	/** Opens one of the session's artifacts in the inspector's Artifacts tab, by its artifact path. */
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void;
	onOpenFileAnnotation?: OpenFileAnnotation;
	/** Opens a chat link in the active blank tab or a new tab in this session's AO Browser. */
	onOpenLinkInBrowser?: (uri: string) => Promise<void>;
	/** The browser handoff tab, shown at the composer's top-right beside background work. */
	browserHandoff?: ReactNode;
	/** A bot's chat: the sessions whose PRs open in this chat's own right sidebar. */
	pullRequestPanelSessions?: readonly WorkspaceSession[];
	headerActions?: ReactNode;
	sessionTabAction?: ReactNode;
	tabStripAction?: ReactNode;
	workspaceTabs?: Array<{ key: string; content: ReactNode; onSelect: () => void }>;
	workspaceTabActions?: ReactNode;
	workspaceActiveTabKey?: string;
	/** A file overlay hides the chat surface, so it must not offer a suggestion. */
	workspaceFileActive?: boolean;
	/** Session-owned order shared with the terminal UI surface. */
	auxiliaryTabOrder?: string[];
	onAuxiliaryTabOrderChange?: (keys: string[]) => void;
	/** The target controller is being installed by an interface handoff. */
	controllerTransitioning?: boolean;
	/** The handoff is an account move; see ChatWorkspace. */
	accountMoving?: boolean;
	accountMoveQueues?: boolean;
	/** A stopped agent is being resumed in the background after the chat opened. */
	agentResuming?: boolean;
	controllerResumeError?: string;
	/** controllerResumeError says another app still holds this chat. */
	controllerResumeOpenElsewhere?: boolean;
	/** An interface handoff fences new agent work while current-turn decisions remain available. */
	newWorkDisabled?: boolean;
	/** A switch from the terminal is under way and the conversation is not readable yet. */
	arriving?: boolean;
	/** The chat is still moving out of its terminal: what is sent waits for this and goes once it is here. */
	arrival?: () => Promise<void>;
	/** When this chat left its terminal: it shows only what came after. */
	movedAt?: string;
	/** Reports accepted Chat work that must inform an interface-switch policy choice. */
	onConversationWorkChange?: (state: ConversationWorkState) => void;
}) {
	const { t } = useTranslation();
	const uiSessionId = sessionUiKey(session.id, hostId);
	// The host is connecting or unreachable: the chat is its last saved copy, to read only.
	const hostUnreachable = Boolean(hostId) && !daemonReady;
	// Still connected but not answering its checks: a failed read waits out the grace calmly.
	const hostMissedCheck = useSyncExternalStore(subscribeSavedRemoteHosts, () => hostId ? savedRemoteHosts().find((host) => host.hostId === hostId)?.missedCheck : undefined);
	const hostSilent = hostUnreachable || hostMissedCheck === "silent";
	const restoreRunning = useSessionRestoreInFlight(session, hostId);
	const restoreInFlight = restoreRunning && !sessionIsActive(session);
	const {
		snapshot: queriedSnapshot,
		savedSnapshot: queriedSavedSnapshot,
		isLoading,
		unavailable,
		error,
		refreshError,
		hasOlder,
		isLoadingOlder,
		loadOlder,
	} = useConversation(session.id, hostId);
	// Route props can move to the destination before the old query observer drops
	// its data. Treat that snapshot as unknown everywhere, especially at the work
	// boundary that decides whether switching to Terminal needs user consent.
	const snapshot = queriedSnapshot?.sessionId === session.id ? queriedSnapshot : undefined;
	const savedSnapshot = queriedSavedSnapshot?.sessionId === session.id ? queriedSavedSnapshot : undefined;
	useTranscriptTiming(session.id, Boolean(snapshot), hostId);
	const currentTurn = snapshot ? activeTurn(snapshot) : undefined;
	const commands = useConversationCommands(session.id, hostId, !sessionIsActive(session), Boolean(currentTurn), currentTurn?.id);
	const importBlock = useImportedAgentBlock(session, hostId ?? session.hostId).block;
	// An orchestrator's empty chat asks for the project's first task, unless the
	// project list (read from the shell's cache, never fetched here) shows it
	// already has workers: a replaced orchestrator on a busy project gets the
	// usual heading. Until the list is known it stays on "first task", so a
	// project just added never switches heading as the list arrives.
	const { data: cachedProjects } = useQuery<WorkspaceSummary[]>({ queryKey: workspaceQueryKeyForHost(hostId), enabled: false });
	const orchestratorProject = session.kind === "orchestrator" ? cachedProjects?.find((project) => project.id === session.workspaceId) : undefined;
	// A remote standalone session has no project path, so use its daemon platform.
	const workspaceRootPath = cachedProjects?.find((project) => project.id === session.workspaceId)?.path;
	const remoteHostConnection = useHostConnection(hostId);
	const remotePlatform = useQuery({
		queryKey: ["remote-host-platform", hostId],
		enabled: Boolean(hostId && !session.cloud && remoteHostConnection.baseUrl),
		staleTime: Infinity,
		retry: false,
		queryFn: async () => {
			const response = await fetch(`${remoteHostConnection.baseUrl}/healthz`);
			if (!response.ok) return undefined;
			const body: unknown = await response.json();
			return typeof body === "object" && body !== null && "platform" in body && typeof body.platform === "string" ? body.platform : undefined;
		},
	});
	const caseInsensitiveFilePaths = !session.cloud && (hostId
		? isWindowsFileSystemPlatform(remotePlatform.data)
		: isWindowsWorkspacePath(workspaceRootPath) || isWindowsPlatform());
	const orchestratorHeading = session.kind === "orchestrator" && !(orchestratorProject && workerSessions(orchestratorProject.sessions).length > 0)
		? t("chat.welcome.orchestratorFirstHeading")
		: undefined;
	// Set only when this task was started from the new chat page.
	const queryClient = useQueryClient();
	const orchestratorMode = useOrchestratorMode(session.kind === "orchestrator");
	// Whether the project has a setup script, so a start lists that step only when it
	// runs something. Cloud projects are not read here and keep the step.
	const plansSetup = Boolean(session.provisionSteps?.some((step) => step.id === "setup"));
	const projectScripts = useQuery({
		queryKey: hostId ? ["project", hostId, session.workspaceId] : ["project", session.workspaceId],
		enabled: plansSetup && !session.cloud,
		staleTime: 30_000,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}", { params: { path: { id: session.workspaceId } } });
			if (error) throw apiErrorException(error);
			return data?.status === "ok" ? data.project : undefined;
		},
	});
	const projectConfig = projectScripts.data && "config" in projectScripts.data ? projectScripts.data.config : undefined;
	const showSetupStep = Boolean(session.cloud) || !projectScripts.isSuccess ||
		(projectConfig?.postCreate ?? []).some((command: string) => command.trim() !== "");
	const launchSettings = launchSettingsFor(queryClient, session.id, hostId);
	const openingStartedAt = openingStartFor(queryClient, session.id, hostId);
	const projectPermissions = useRememberProjectPermissions(session.workspaceId, snapshot?.harness, hostId, session.kind);
	const {
		acknowledgeAcceptedTurn,
		acknowledgeLocalEcho,
		localEchos = [],
		pendingAcceptedRequestId,
		pendingAcceptedTurnId,
	} = commands;
	const conversationWorkKnown = Boolean(snapshot);
	const acceptedLocalTurnObserved = Boolean(
		pendingAcceptedTurnId && (snapshot?.turns.some((turn) => turn.id === pendingAcceptedTurnId) ||
			// A message that joined the running turn has no turn of its own.
			(pendingAcceptedRequestId && snapshot?.items.some((item) => isDeliveredSteer(item) && item.detail?.clientMessageId === pendingAcceptedRequestId))),
	);
	const acceptedLocalWorkPending = Boolean(pendingAcceptedTurnId && !acceptedLocalTurnObserved);
	const controllerBusy =
		snapshot?.controller?.state === "busy" || commands.busy || acceptedLocalWorkPending;
	const runningTurn = snapshot?.controller?.state === "stopped"
		? undefined
		: snapshot?.turns.findLast((turn) => turn.state === "running");
	const hasRunningTurn = Boolean(snapshot?.turns.some((turn) => turn.state === "running"));
	const queuedTurnCount = snapshot?.turns.filter((turn) => turn.state === "queued").length ?? 0;
	const providerSwitch = useProviderSwitchCommand(session.id, hostId);
	const [chosenSwitch, setChosenSwitch] = useState<PendingAgentSwitch>();
	const reconciledSeqRef = useRef(0);
	const [sentSwitch, setSentSwitch] = useState<{
		sessionId: string; conversationId: string; sourceHarness: string; target: PendingAgentSwitch;
		state?: components["schemas"]["ProviderSwitchState"];
		readingBack?: boolean;
		// The daemon accepted the switch but no read has said where it landed yet.
		unconfirmed?: { attempts: number; read: () => Promise<components["schemas"]["ProviderSwitchState"] | undefined> };
	}>();
	// The chat is the tab in front: not a file, terminal or reviewer tab.
	const chatInFront = !workspaceFileActive && !workspaceActiveTabKey && !reviewerTarget && !reviewerChatSelected && !shellTarget;
	// Sending is the switch, so a pick is dropped once another tab comes forward: a message
	// typed on coming back could otherwise go to an agent no longer meant.
	useEffect(() => {
		if (!chatInFront && !queuedTurnCount) setChosenSwitch(undefined);
	}, [chatInFront, queuedTurnCount]);
	// After a daemon restart the daemon reattaches surviving Chats on its own, and
	// that reattach emits no change event. The session's recovery check settling
	// on "ready" is the signal to refresh the controller state this view shows.
	const statusReadiness = session.statusReadiness;
	const lastReadiness = useRef({ id: session.id, readiness: statusReadiness });
	useEffect(() => {
		const previous = lastReadiness.current;
		lastReadiness.current = { id: session.id, readiness: statusReadiness };
		if (hostId || previous.id !== session.id || statusReadiness !== "ready" ||
			!previous.readiness || previous.readiness === "ready") return;
		void queryClient.invalidateQueries({ queryKey: conversationQueryKey(session.id) });
	}, [hostId, queryClient, session.id, statusReadiness]);
	// A switch refused inside a send; the separate switch request keeps its own.
	const [sendSwitchError, setSendSwitchError] = useState<unknown>();
	const switchError = providerSwitch.error ?? sendSwitchError;
	const clearSwitchError = useCallback(() => { setSendSwitchError(undefined); providerSwitch.reset(); }, [providerSwitch.reset]);
	const currentHarness = snapshot?.harness;
	const firstRead = isLoading && !snapshot;
	const shownHarness = currentHarness ?? (firstRead ? savedSnapshot?.harness ?? session.provider : undefined);
	const pendingSwitch = currentHarness && chosenSwitch?.harness !== currentHarness ? chosenSwitch : undefined;
	const queueEndHarness = useMemo(
		() => snapshot?.turns.findLast((turn) => turn.state === "queued" && turn.switchTo)?.switchTo,
		[snapshot?.turns],
	);
	const providerSwitchMarker = useMemo(
		() => snapshot?.items.findLast((item) => item.kind === "activity" && item.detail?.event === "provider_switch"),
		[snapshot?.items],
	);
	const acknowledgedSwitch = sentSwitch?.state;
	const afterSequence = acknowledgedSwitch?.latestSequence ?? 0;
	// Another window can switch again before this one ever sees the acknowledged agent.
	const laterSwitch = acknowledgedSwitch && providerSwitchMarker?.kind === "activity" &&
		providerSwitchMarker.sequence > afterSequence && providerSwitchMarker.detail?.targetHarness === currentHarness;
	// A newer branch can page its switch record out of the snapshot.
	const switchOutsidePage = acknowledgedSwitch?.activeBranchId && snapshot?.activeBranchId &&
		snapshot.activeBranchId !== acknowledgedSwitch.activeBranchId && snapshot.oldestSequence > afterSequence;
	const snapshotPredatesSwitch = acknowledgedSwitch && snapshot && snapshot.latestSequence < afterSequence;
	const targetObserved = acknowledgedSwitch
		? currentHarness === acknowledgedSwitch.harness && !snapshotPredatesSwitch
		// Until a read gives an unconfirmed switch its position, any snapshot, even one naming
		// the picked agent, can predate it.
		: !sentSwitch?.unconfirmed && !sentSwitch?.readingBack && currentHarness !== sentSwitch?.sourceHarness;
	// The send can finish before the conversation refetch. Keep the sent choice on screen
	// until a snapshot reflects that send or a later switch, without sending the switch again.
	const switchAwaitingSnapshot = sentSwitch?.sessionId === uiSessionId && sentSwitch.conversationId === snapshot?.conversationId &&
		!targetObserved && !laterSwitch && !switchOutsidePage
		? sentSwitch.target : undefined;
	const displayedSwitch = switchAwaitingSnapshot ?? pendingSwitch;
	useEffect(() => {
		if (currentHarness && sentSwitch && !switchAwaitingSnapshot) setSentSwitch(undefined);
	}, [currentHarness, sentSwitch, switchAwaitingSnapshot]);
	// Until a read says where an accepted switch landed, the chat is read again, backing off.
	useEffect(() => {
		const unconfirmed = sentSwitch?.unconfirmed;
		if (!sentSwitch || !unconfirmed) return;
		const choice = sentSwitch;
		const timer = setTimeout(() => {
			void unconfirmed.read().then((fresh) => setSentSwitch((current) => {
				if (current !== choice) return current;
				if (!fresh) return { ...choice, unconfirmed: { ...unconfirmed, attempts: unconfirmed.attempts + 1 } };
				return fresh.conversationId === choice.conversationId ? { ...choice, state: fresh, unconfirmed: undefined } : undefined;
			}));
		}, Math.min(SWITCH_READ_RETRY_MAX_MS, SWITCH_READ_RETRY_MS * 2 ** unconfirmed.attempts));
		return () => clearTimeout(timer);
	}, [sentSwitch]);
	// Catalogs are cached by session; a switch made elsewhere (another window or device)
	// leaves the outgoing agent's, so they follow the agent the chat reports.
	useEffect(() => {
		if (!currentHarness) return;
		const key = ["conversation-catalog-harness", hostId ?? "", session.id];
		// Nothing observes this note, so on the cache's own schedule it is dropped minutes after the
		// chat opens, and a switch that lands later (a message queued for another agent) goes unseen.
		queryClient.setQueryDefaults(["conversation-catalog-harness"], { gcTime: Infinity });
		const seen = queryClient.getQueryData<string>(key);
		queryClient.setQueryData(key, currentHarness);
		if (seen && seen !== currentHarness) {
			clearConversationProviderCatalogs(queryClient, session.id, hostId);
			invalidateConversationProviderCatalogs(queryClient, session.id, hostId);
		}
	}, [currentHarness, hostId, queryClient, session.id]);
	const pendingHarness = pendingSwitch?.harness;
	// The daemon's first-start chat check can take a second; run it now so the send does not wait.
	useEffect(() => {
		if (!pendingHarness) return;
		void clientForSessionHost(hostId)
			.POST("/api/v1/agents/{agent}/chat/prewarm", { params: { path: { agent: pendingHarness } } })
			.catch(() => undefined);
	}, [hostId, pendingHarness]);
	// Ultracode is asked for in each message, so it is kept here, not on the agent.
	// A task started with it on, from the new chat page, keeps it on.
	const [ultracodeOn, setUltracodeOn] = useState(() => Boolean(launchSettings?.ultracode));
	const ultracode = useMemo(() => ({ on: ultracodeOn, onChange: setUltracodeOn }), [ultracodeOn]);
	// A pick whose agent the chat now runs is done, however the switch's answer went. A switch
	// that waited in the queue lands here, so the pick's Ultracode goes on to the next messages.
	useEffect(() => {
		if (!chosenSwitch || chosenSwitch.harness !== currentHarness) return;
		reconciledSeqRef.current += 1;
		setUltracodeOn(Boolean(chosenSwitch.ultracode));
		setChosenSwitch(undefined);
	}, [chosenSwitch, currentHarness]);
	const restoreDuplicateUltracode = useLatestCallback((owner: string, target: PendingAgentSwitch, state?: components["schemas"]["ProviderSwitchState"]) => {
		if (owner === uiSessionId && state?.harness === target.harness && state.conversationId === snapshot?.conversationId) {
			setUltracodeOn(Boolean(target.ultracode));
		}
	});
	const autoCompactWindow = snapshot?.settings.autoCompactWindow;
	const [applyingAutoCompact, setApplyingAutoCompact] = useState(false);
	// Claude Code reads this when it starts, so saving it restarts the agent.
	const saveAutoCompact = useLatestCallback((value: TurnSettings["autoCompactWindow"]) => {
		if (!snapshot) return;
		setApplyingAutoCompact(true);
		void commands.chooseStartSettings({ ...snapshot.settings, autoCompactWindow: value })
			.catch((error) => useUiStore.getState().showGlobalToast("Auto-compact change failed", apiErrorMessage(error), "error"))
			.finally(() => setApplyingAutoCompact(false));
	});
	const agentBusy = controllerBusy || hasRunningTurn || queuedTurnCount > 0;
	// The restart is only safe while the agent is not working.
	const autoCompact = useMemo(
		() => ({ value: autoCompactWindow, disabled: applyingAutoCompact || agentBusy, onChange: saveAutoCompact }),
		[agentBusy, applyingAutoCompact, autoCompactWindow, saveAutoCompact],
	);
	const readyConnector = useConnectorRestartStore((state) => state.ready[uiSessionId]);
	const readyConnectorLoaded = Boolean(readyConnector && snapshot?.mcpServers?.some((server) => server.name === readyConnector.key && server.status === "ready"));
	const offerConnectorRestart = useCallback((connector?: ReadyConnector) => useConnectorRestartStore.getState().offer(uiSessionId, connector), [uiSessionId]);
	const restartForConnector = useLatestCallback(async () => {
		const connector = readyConnector;
		await commands.restartAgent();
		offerConnectorRestart();
		if (!connector) return;
		await Promise.resolve(commands.send(`The ${connector.key} connector is ready. Continue.`))
			.catch((error) => useUiStore.getState().showGlobalToast(t("chat.connectorRestart.notSent"), apiErrorMessage(error), "error"));
	});
	const connectorRestart = useMemo(
		() => ({ ready: readyConnectorLoaded ? undefined : readyConnector?.name, busy: agentBusy, offer: offerConnectorRestart, restart: restartForConnector }),
		[agentBusy, offerConnectorRestart, readyConnector, readyConnectorLoaded, restartForConnector],
	);
	const connectorServersKey = JSON.stringify(snapshot?.mcpServers ?? NO_MCP_SERVERS);
	const connectorServers = useMemo(() => JSON.parse(connectorServersKey) as McpServer[], [connectorServersKey]);
	const connectorAsk = useMemo(() => connectorAskIn(snapshot?.items ?? []), [snapshot?.items]);
	const connectorAgent = agentLabel(snapshot?.harness ?? session.provider);
	const ownSignIn = snapshot ? can(snapshot, "mcp_sign_in") : false;
	const ownToggle = snapshot ? can(snapshot, "mcp_toggle") : false;
	const connectorsOn = useUiStore((state) => state.developerMode);
	const connectorsBlocked = Boolean(controllerTransitioning && !accountMoveQueues);
	const connectorsMenu = useMemo(
		() => connectorsOn ? (fullscreenSurface: HTMLElement | null) => <ChatConnectorsMenu fullscreenSurface={fullscreenSurface} blocked={connectorsBlocked} quickDetailsContainer={fullscreenSurface ? null : connectorsContainer} sessionId={session.id} hostId={hostId} agentId={snapshot?.harness} agentName={connectorAgent} servers={connectorServers} ownSignIn={ownSignIn} ownToggle={ownToggle} onSignedIn={offerConnectorRestart} /> : undefined,
		[connectorAgent, connectorServers, connectorsBlocked, connectorsContainer, connectorsOn, hostId, snapshot?.harness, offerConnectorRestart, ownSignIn, ownToggle, session.id],
	);
	const connectorDock = <ConnectorProposalDock sessionId={session.id} hostId={hostId} asked={connectorAsk.asked} waiting={connectorAsk.waiting} restart={connectorRestart} />;
	const latestSettledTurn = snapshot?.turns.findLast((turn) => !turn.rolledBack && turn.state !== "queued" && turn.state !== "cancelled");
	const queueHeldByFailure = queuedTurnCount > 0 && !hasRunningTurn && !controllerBusy && latestSettledTurn?.state === "failed";
	// While the agent works, another one can still be picked: the message sent to it queues,
	// and the daemon switches when that message's turn comes.
	const switchWaitsForAgent = agentBusy && !queueHeldByFailure;
	const switchBlocked = providerSwitch.isPending || Boolean(switchAwaitingSnapshot);
	const queueSelection = useRef<(() => void) | undefined>(undefined);
	const choosePendingSwitch = useLatestCallback((next: PendingAgentSwitch | undefined) => {
		if (switchAwaitingSnapshot) return;
		const pick = next && chosenSwitch?.approvalMode && chosenSwitch.harness === next.harness && !next.approvalMode
			? { ...next, approvalMode: chosenSwitch.approvalMode }
			: next;
		setChosenSwitch(pick);
		if (!currentHarness) return;
		const apply = () => void providerSwitch.mutateAsync({
			targetHarness: pick?.harness ?? currentHarness,
			model: pick?.model,
			effort: pick && switchEffort(pick),
			fastMode: pick?.fastMode,
			permissionMode: pick?.approvalMode,
			autoCompactWindow: pick?.autoCompactWindow,
			queueWhenBusy: true,
		}).catch(() => {
			if (queueSelection.current === apply) setChosenSwitch(chosenSwitch);
		});
		queueSelection.current = apply;
		if (queuedTurnCount) apply();
	});
	// While the agent runs in a mode it needed (Pi only bypassed), a switch away goes back
	// to the chat's own, which its switch marker keeps.
	const chatPermissionMode = useMemo(() => {
		const detail = providerSwitchMarker?.kind === "activity" ? providerSwitchMarker.detail : undefined;
		return detail?.targetHarness === currentHarness && detail?.permissionMode === snapshot?.settings.approvalMode
			? detail?.chatPermissionMode
			: undefined;
	}, [currentHarness, providerSwitchMarker, snapshot?.settings.approvalMode]);
	// The modes follow the shown switch, so a sent one keeps its starting mode until the chat catches up.
	const permissionModes = useChatPermissionModes(hostId, displayedSwitch?.harness);
	// A V2 orchestrator always runs with permissions bypassed, when its agent can run so;
	// until the agent's modes are known it is taken to (nearly every agent can).
	// The daemon that runs the chat fixes its permissions, so read that daemon's mode,
	// not this desktop's, for a session on another host.
	const ownerSettings = useSettings(hostId, session.kind === "orchestrator" && !session.cloud).settings;
	const fixedPermissionsCandidate = ownerSettings?.orchestratorMode === "v2" && session.kind === "orchestrator" && !session.cloud;
	const orchestratorAgentModes = useChatPermissionModes(hostId, fixedPermissionsCandidate ? currentHarness : undefined);
	const orchestratorModesKnown = currentHarness ? orchestratorAgentModes?.modes.get(currentHarness) : undefined;
	const permissionsFixed = fixedPermissionsCandidate && (!orchestratorModesKnown || orchestratorModesKnown.includes("bypass-permissions"));
	const pendingPermissionModes = displayedSwitch ? permissionModes?.modes.get(displayedSwitch.harness) : undefined;
	// Why the picked agent has no modes, once its Chat check has failed.
	const pendingUnavailable = displayedSwitch ? permissionModes?.unavailable.get(displayedSwitch.harness) : undefined;
	const accountSwitch = useSessionAccountSwitch(session, hostId ?? session.hostId);
	const account = accountSwitch.loading ? undefined : accountSwitch.choice;
	const nextAccount = useNextAgentAccount(session, displayedSwitch?.harness, hostId ?? session.hostId);
	// A sent switch stays shown after the session already runs the picked agent.
	const pendingAccount = nextAccount.shown ? nextAccount.choice
		: agentAccountProviderFor(displayedSwitch?.harness) === agentAccountProviderFor(session.provider) ? account : undefined;
	const accountError = accountSwitch.error || nextAccount.error;
	const clearAccountError = accountSwitch.error ? accountSwitch.clearError : nextAccount.clearError;
	const agentSwitch = useMemo(
		() => shownHarness && !session.cloud && !newWorkDisabled
			? { projectId: session.workspaceId, hostId, pending: displayedSwitch, pendingPermissionModes, chatPermissionMode, onPendingChange: choosePendingSwitch, disabled: switchBlocked, ultracode, autoCompact, account, pendingAccount }
			: undefined,
		[account, autoCompact, chatPermissionMode, choosePendingSwitch, displayedSwitch, hostId, newWorkDisabled, pendingAccount, pendingPermissionModes, session.cloud, session.workspaceId, shownHarness, switchBlocked, ultracode],
	);
	useEffect(() => {
		if (acceptedLocalTurnObserved && pendingAcceptedTurnId) {
			acknowledgeAcceptedTurn(pendingAcceptedTurnId);
		}
	}, [acceptedLocalTurnObserved, acknowledgeAcceptedTurn, pendingAcceptedTurnId]);
	useEffect(() => {
		if (!snapshot) return;
		const durableHumanTurnIds = new Set(
			snapshot.items.flatMap((item) =>
				item.kind === "message" && item.role === "user" && item.origin === "human" && item.turnId
					? [item.turnId]
					: [],
			),
		);
		const queuedTurnIds = new Set(snapshot.turns.filter((turn) => turn.state === "queued").map((turn) => turn.id));
		const steeredIds = new Set(snapshot.items.flatMap((item) => isDeliveredSteer(item) ? item.detail?.clientMessageId ?? [] : []));
		for (const echo of localEchos) {
			if (echo.opening && !isSeededConversationSnapshot(snapshot) && durableHumanTurnIds.size > 0) acknowledgeLocalEcho?.(undefined, echo.clientMessageId);
			else if (
				echo.turnId && durableHumanTurnIds.has(echo.turnId) &&
				!(echo.backgroundWake && queuedTurnIds.has(echo.turnId))
			) acknowledgeLocalEcho?.(echo.turnId);
			else if (echo.turnId && steeredIds.has(echo.clientMessageId)) acknowledgeLocalEcho?.(echo.turnId);
		}
	}, [acknowledgeLocalEcho, localEchos, snapshot]);
	const targetChatControllerReady =
		snapshot?.harness === session.provider &&
		(snapshot.controller?.state === "ready" || snapshot.controller?.state === "busy");
	// Mode commits before the target controller starts. A cached ready snapshot
	// can also outlive the source, so wait for the handoff's final snapshot refresh.
	// A background resume keeps the last-known catalogs visible so the model
	// picker doesn't blank out while the agent spins up.
	// A sleeping, waking or reconnecting agent cannot report its settings yet; the bar shows the saved ones.
	const waking = snapshot?.harness === session.provider &&
		(snapshot.controller?.state === "hibernated" || snapshot.controller?.state === "connecting" || snapshot.controller?.state === "recovering");
	// A stopped agent reports nothing either; its bar shows the saved settings too, as a sleeping one does.
	const stoppedAgent = snapshot?.harness === session.provider && snapshot.controller?.state === "stopped";
	// An account move restarts the agent under the other login; its bar keeps the saved settings meanwhile.
	const savedSettingsOnly = firstRead || waking || stoppedAgent || Boolean(accountMoving);
	const controllerCatalogsEnabled = !hostUnreachable && targetChatControllerReady && !controllerTransitioning && !newWorkDisabled;
	const configOptions = useConversationConfigOptions(
		session.id,
		Boolean(controllerCatalogsEnabled && snapshot && can(snapshot, "config_options")),
		hostId,
	);
	// A provider config catalog may cover only model, only mode, or both.
	// Suppress native controls only for dimensions the provider catalog replaces;
	// a model-only catalog must not hide the Approvals control.
	const providerOptions = configOptions.options ?? [];
	// Keep this agent's settings so the new chat page can draw the very bar a
	// session of it will show, before that session exists.
	// Keyed by the raw harness: the provider label folds unknown harnesses into one.
	const templateHarness = snapshot?.harness;
	useEffect(() => {
		if (session.kind !== "worker" || !templateHarness || !configOptions.loaded || providerOptions.length === 0) return;
		rememberChatSettingsTemplate(templateHarness, hostId, { options: providerOptions });
	}, [configOptions.loaded, hostId, providerOptions, session.kind, templateHarness]);
	const hasProviderMode = hasProviderPermissionMode(providerOptions);
	const hasProviderModel = providerOptions.some(
		(option) => option.category === "model" || option.id === "model",
	);
	// Only asked for once the conversation is actually readable: the catalog comes
	// from the live controller, so there is nothing to fetch before then.
	const { models: controllerModels, loaded: controllerModelsLoaded } = useConversationModels(
		session.id,
		Boolean(controllerCatalogsEnabled && snapshot) && !hasProviderModel,
		hostId,
	);
	const allowDeviceCatalog = !session.cloud && !accountMoving && shownHarness === session.provider && accountSwitch.allowDeviceCatalog;
	const { models, configOptions: offeredConfigOptions, catalogSource, customEndpointCatalog } = useChatModelChoices(
		shownHarness, controllerModels, configOptions.options, (snapshot ?? savedSnapshot)?.settings?.model, hostId, controllerModelsLoaded, allowDeviceCatalog,
	);
	// A new chat of this agent offers these "/" skills before its own session runs,
	// and so does this chat while its agent starts, wakes or reattaches.
	const skillsHarness = snapshot?.harness ?? session.provider;
	const rememberedSkills = useMemo(
		() => session.cloud ? [] : readChatSkills(skillsHarness ?? "", hostId, session.workspaceId),
		[hostId, session.cloud, session.workspaceId, skillsHarness],
	);
	const { skills, settled: skillsSettled, loading: skillsLoading } = useConversationSkills(
		session.id,
		Boolean(controllerCatalogsEnabled && snapshot),
		hostId,
		rememberedSkills,
	);
	// Codex keeps a long-running goal per chat. Other agents answer once that
	// they have none, and /goal then goes to them as typed.
	const goal = useConversationGoal(session.id, Boolean(controllerCatalogsEnabled && snapshot), hostId);
	const routesGoalCommands = goal.supported || (!goal.unsupported && skillsHarness === "codex");
	const goalSkill = useMemo(
		() => ({ name: "goal", displayName: "goal", description: t("chat.goal.command"), inputHint: t("chat.goal.commandHint"), source: "AO" }),
		[t],
	);
	// Only the agent's believed answer is kept, an empty one included, so a skill
	// removed from the project stops being offered from memory.
	useEffect(() => {
		if (session.kind !== "worker" || !snapshot?.harness || !skillsSettled) return;
		rememberChatSkills(snapshot.harness, hostId, skills, session.workspaceId);
	}, [hostId, session.kind, session.workspaceId, skills, skillsSettled, snapshot?.harness]);
	const { paths, truncated, isLoading: filePathsLoading } = useWorkspaceFilePaths(session.id, Boolean(snapshot) && !session.needsResume && session.provisionState !== "provisioning", hostId);
	const composerReferences = useComposerReferences(session, hostId, Boolean(snapshot) && !session.needsResume && !session.cloud);
	const composerBots = useComposerBots(session.workspaceId, Boolean(snapshot) && !hostId && !session.cloud && !session.needsResume && isOrchestratorSession(session) && orchestratorMode === "v2");
	// Files picked into a draft are leased to it, so a removed chip or a
	// discarded draft frees its stored copies; a sent one keeps them.
	const stageAttachments = useStageAttachments(session.id, hostId, !sessionIsActive(session), true);
	const updateAttachmentLeases = useAttachmentLeases(session.id, hostId);
	// Applied once: the chat below unmounts while the conversation reloads, and
	// a request still held would scroll it back to the same message on return.
	const annotationNavigation = useChatNavigationRequest<{ id: string; text: string; snapshot?: import("../../../shared/chat-excerpt").ChatExcerptSnapshot; messageId?: string; revision?: number; activitySequence?: number }>(uiSessionId);
	const navigateToAnnotation = annotationNavigation.navigate;
	useChatMessageFocus(uiSessionId, undefined, Boolean(snapshot), navigateToAnnotation);
	const itemFocus = useChatItemFocus(uiSessionId);
	const focusMessage = useMemo(() => (itemFocus ? { messageId: itemFocus.itemId, key: itemFocus.nonce } : undefined), [itemFocus]);
	const onFocusMessageDone = useCallback((key: string | number) => clearChatItemFocus(uiSessionId, Number(key)), [uiSessionId]);
	// A search result hands its matched message over out-of-band (see
	// session-search-reveal): the search view navigates, and this surface takes
	// the target and holds it until the chat shows the conversation the daemon
	// holds (applied below, once renderSnapshot is known). The existing
	// annotation navigation then scrolls to and highlights it. For a match in a
	// message's words, find in chat also opens on the highlighted word, starting
	// at that message, so Enter and Shift+Enter step through its other
	// occurrences across the whole history.
	const findNavigation = useChatNavigationRequest<ChatFindRequest>(uiSessionId);
	const openFind = findNavigation.navigate;
	const [heldReveal, setHeldReveal] = useState<{ owner: string; reveal: SessionSearchReveal }>();
	useEffect(() => {
		// Keyed like the reveal was: this machine's sessions by id, another
		// machine's by host and id, so a remote target never lands here.
		const revealPending = () => {
			const reveal = takeSessionSearchReveal(uiSessionId);
			if (!reveal) return;
			// The chat comes forward at once; the match waits for its conversation.
			onSelectChat?.();
			if (!reveal.docked) setHeldReveal({ owner: uiSessionId, reveal });
		};
		// The target that opened the session, then every later one: picking another
		// result in this session keeps the surface mounted, so this effect does not
		// run again to pick it up.
		revealPending();
		return subscribeSessionSearchReveal(uiSessionId, revealPending);
	}, [onSelectChat, uiSessionId]);
	const sideAvailable = useSideChatsAvailable(session, hostId) && !unavailable;
	const sideEnabled = sideAvailable && sideChatsHosted;
	const sideCreationEnabled = sideEnabled && Boolean(snapshot && can(snapshot, "resume"));
	const sideSkills = useMemo(
		() => sideCreationEnabled ? [BTW_SKILL, ...skills.filter((skill) => skill.name !== "btw")] : skills,
		[sideCreationEnabled, skills],
	);
	// AO's own commands lead the "/" menu and replace an agent skill of the same name.
	const composerSkills = useMemo(
		() => goal.supported ? [goalSkill, ...sideSkills.filter((skill) => skill.name !== "goal")] : sideSkills,
		[goal.supported, goalSkill, sideSkills],
	);
	const handleResumeAgent = useCallback(() => {
		void commands.resumeAgent().catch(() => {});
	}, [commands.resumeAgent]);
	const runGoalCommand = async (text: string, withExtras: boolean): Promise<boolean> => {
		const command = routesGoalCommands ? /^\/goal(?:\s+|$)/i.exec(text) : null;
		if (!command) return false;
		if (withExtras) throw new AoError("CHAT_GOAL_INVALID", t("chat.goal.textOnly"));
		const args = text.slice(command[0].length).trim();
		goal.reset();
		try {
			switch (args.toLowerCase()) {
				case "pause": await goal.setStatus.mutateAsync("paused"); break;
				case "resume": await goal.setStatus.mutateAsync("active"); break;
				case "clear": await goal.clear.mutateAsync(); break;
				case "": throw new AoError("CHAT_GOAL_INVALID", t("chat.goal.usage"));
				default: await goal.start.mutateAsync({ objective: args });
			}
		} catch (error) {
			// The composer reports it and keeps the draft; the bar need not repeat it.
			goal.reset();
			throw error;
		}
		return true;
	};
	// A background task opens in its own temporary side-panel tab.
	const openBackgroundTask = useCallback((task: BackgroundTask) => {
		useUiStore.getState().openTaskTab(uiSessionId, task);
	}, [uiSessionId]);
	const sideHarness = snapshot?.harness;
	const sideComposerOptions = useMemo(() => sideHarness ? {
		harness: sideHarness,
		agentSwitch: {
			projectId: session.workspaceId,
			hostId,
			agents: [{ id: sideHarness, label: agentLabel(sideHarness) }],
			onPendingChange: () => undefined,
			disabled: true,
			sideChat: true,
		},
		configOptions: offeredConfigOptions,
	} : undefined, [hostId, offeredConfigOptions, session.workspaceId, sideHarness]);
	const sideChats = useIndependentSideChats(
		session.id, models, skills, stageAttachments, Boolean(snapshot && can(snapshot, "images")), sideEnabled,
		(annotation) => {
			onSelectChat?.();
			navigateToAnnotation({ ...annotation, id: crypto.randomUUID() });
		},
		undefined,
		sideCreationEnabled,
		updateAttachmentLeases,
		undefined,
		sideComposerOptions,
		sideMainSettings(snapshot?.settings, providerOptions),
		true,
		onSideChatTabsChange,
		Boolean(sideChatContainer && !sideChatContainer.closest('[data-tab-dock-body="sidebar"]')),
		onOpenArtifact,
	);
	const { attachToSide, openSideInspector, panel: sideChatPanel, working: sideWork } = useSideChatSurface(
		uiSessionId, snapshot?.conversationId, sideChats, {
			container: sideChatContainer, onTabsChange: onSideChatTabsChange, onStateChange: onSideChatsChange,
		},
	);
	useEffect(() => {
		if (!conversationWorkKnown) return;
		onConversationWorkChange?.({ controllerBusy: controllerBusy || sideWork, hasRunningTurn: hasRunningTurn || sideWork, queuedTurnCount });
	}, [controllerBusy, conversationWorkKnown, hasRunningTurn, onConversationWorkChange, queuedTurnCount, sideWork]);
	const reportSubagents = useCallback(
		(available: boolean | undefined) => useUiStore.getState().setSubagentsAvailable(uiSessionId, available),
		[uiSessionId],
	);
	const subagentPanel = useMemo(
		() => subagentContainer === undefined || !onRevealSubagents
			? undefined
			: { container: subagentContainer, reveal: onRevealSubagents, onAvailableChange: reportSubagents, tabs: subagentTabs, models },
		[models, onRevealSubagents, reportSubagents, subagentContainer, subagentTabs],
	);

	const openLinkInBrowser = useSessionBrowserLink(session, onOpenLinkInBrowser, paths, onOpenFile);
	const openSessionLink = useSessionLinkNavigation(hostId);
	const openPullRequestLink = usePullRequestLinkOpen(session, hostId, pullRequestPanelSessions);
	const loopbackReach = useLoopbackReach(hostId);
	const promptSuggestion = useConversationPromptSuggestion(snapshot, Boolean(
		controllerCatalogsEnabled && !controllerBusy && !localEchos.length &&
		!commands.rollbackPending && !commands.editMessagePending && !commands.activateBranchPending && !commands.compacting &&
		!session.isTerminated && session.provisionState !== "failed" && session.provisionState !== "provisioning" &&
		!isLoading && !error && !refreshError && !unavailable &&
		!controllerTransitioning && !agentResuming && !newWorkDisabled && !arriving && !arrival &&
		chatInFront,
	), hostId);
	const renderShellFallback = Boolean(shellTarget && session);
	// A switch from the terminal shows the chat before the daemon has a
	// conversation to read. The starting snapshot stands in for the whole
	// arrival, even over a cached transcript, so history appears once and fades
	// in instead of flashing, hiding, and reappearing as the controller restarts.
	const optimisticArrival = Boolean(arriving || arrival) && !renderShellFallback;
	// A task started from the new chat page already shows its brief, so its first
	// read keeps that frame instead of flashing a loading state.
	const openingSend = localEchos.some((echo) => echo.opening);
	const optimisticChat = (isLoading && !savedSnapshot && !renderShellFallback) || optimisticArrival;
	const continueIntent = useRef<{ turnId: string; clientMessageId: string; sequence: number } | null>(null);
	const renderSnapshot =
		(optimisticArrival
			? { ...startingConversationSnapshot(session.id, session.provider), controller: { state: "stopped" as const } }
			: snapshot) ??
		(renderShellFallback ? undefined : savedSnapshot) ??
		(optimisticChat ? { ...startingConversationSnapshot(session.id, session.provider), settings: { model: session.model, reasoningEffort: session.effort } } : undefined) ??
		(renderShellFallback
			? unavailableConversationSnapshot(session)
			: undefined);
	const { shownItems, sinceMove, wakeTurnIds, hiddenWorkerReports } = useShownConversation(renderSnapshot, { itemFilter, movedAt, orchestratorV2: orchestratorMode === "v2" });
	const shownSnapshot = useMemo(() => {
		if (!renderSnapshot || !shownItems) return renderSnapshot;
		const switchingTurnId = commands.switchingTurnId;
		return shownItems === renderSnapshot.items && !switchingTurnId ? renderSnapshot : { ...renderSnapshot, items: shownItems, switchingTurnId };
	}, [commands.switchingTurnId, renderSnapshot, shownItems]);
	const startupHold = statusReadiness === "checking" && sessionIsActive(session) && renderSnapshot?.controller.state === "stopped";
	const previewedSends = useRef(new Set<string>());
	const dropPreviewOnFailure = (send: WorkspaceSend): WorkspaceSend => async (...args) => {
		const clientMessageId = args[2];
		try {
			return await send(...args);
		} catch (error) {
			if (clientMessageId && previewedSends.current.has(clientMessageId)) commands.dropEcho(clientMessageId);
			throw error;
		} finally {
			if (clientMessageId) previewedSends.current.delete(clientMessageId);
		}
	};
	const sendWhenReady = async (input: Parameters<typeof commands.send>[0]) => {
		const selection = queueSelection.current;
		const sent = await (arrival
			? commands.send(input, arrival())
			: startupHold
			? commands.send(input, whenSessionRecovered(queryClient, session, hostId))
			: commands.send(input));
		if (sent?.state === "queued" && selection !== queueSelection.current) queueSelection.current?.();
		return sent;
	};
	// Sends a message on the agent picked in the composer: the daemon switches the chat and
	// sends in one request. Without a pick it is an ordinary send. `resumeTurnId` names the
	// usage-limited turn being resumed, so the daemon hands its request to the new agent.
	const sendThroughPick = async (message: Exclude<Parameters<typeof commands.send>[0], string>, resumeTurnId?: string) => {
		if (!pendingSwitch) {
			if (!currentHarness || !queueEndHarness || queueEndHarness === currentHarness) return sendWhenReady(message);
			// A message queued ahead takes the chat to another agent. This one was written for the
			// agent the composer shows, so it carries the switch back for when its turn comes.
			const settings = snapshot?.settings;
			const back = { targetHarness: currentHarness, model: settings?.model, effort: settings?.reasoningEffort, fastMode: settings?.fastMode, queueWhenBusy: true };
			return sendWhenReady({ ...message, providerSwitch: back }).catch((error: unknown) => {
				if (!(error instanceof ProviderSwitchFailed)) throw error;
				// Nothing was sent, so the draft stays editable, as for any refused switch.
				setSendSwitchError(error.reason);
				throw Object.assign(apiErrorException(error), { code: AGENT_SWITCH_FAILED });
			});
		}
		// The bar shows the mode the agent will start in only once its modes are known
		// (Pi runs only with permissions bypassed); nothing goes before then.
		// A check that failed says why, instead of asking to wait for one that is not coming.
		if (!pendingPermissionModes) {
			const agent = agentLabel(pendingSwitch.harness);
			const reason = { message: pendingUnavailable
				? t("agentSwitch.chatCheckFailed", { agent, reason: pendingUnavailable })
				: t("agentSwitch.checkingPermissionModes", { agent }) };
			setSendSwitchError(reason);
			throw Object.assign(new Error(reason.message), { code: AGENT_SWITCH_FAILED });
		}
		const { harness: targetHarness, model, fastMode, autoCompactWindow } = pendingSwitch;
		const effort = switchEffort(pendingSwitch);
		const switchRequest = { targetHarness, model, effort, fastMode, autoCompactWindow, permissionMode: pendingSwitch.approvalMode, resumeTurnId, queueWhenBusy: !resumeTurnId };
		// The transcript draws the "Switched" line from this while the daemon works,
		// except on an untouched chat where no prior conversation is being handed over,
		// and while the agent works, where the switch comes later.
		const hasPriorConversation = Boolean(
			snapshot && (snapshot.hasMoreBefore || snapshot.turns.length > 0 || snapshot.items.some((item) => item.kind === "message")),
		);
		const switchDisplay = currentHarness && hasPriorConversation && !switchWaitsForAgent
			? { sourceHarness: currentHarness, sourceModel: snapshot?.settings?.model, targetModel: model, targetEffort: effort }
			: undefined;
		// Nothing was sent if the switch fails, so the draft stays editable. A refused
		// switch drops the pick; with no clear answer it stays until the chat shows its agent.
		// Another agent can be picked while this request is on the way; its answer leaves that pick alone.
		const dropSentPick = () => setChosenSwitch((current) => (current === pendingSwitch ? undefined : current));
		const switchFailed = (error: unknown) => {
			if (error instanceof ProviderSwitchFailed) dropSentPick();
			void queryClient.invalidateQueries({ queryKey: conversationQueryKey(session.id, hostId) });
			return Object.assign(apiErrorException(error), { code: AGENT_SWITCH_FAILED });
		};
		// The daemon switches and sends in one request, attachments included, so no other
		// switch can take the message; it shows at once.
		try {
			const sent = await sendWhenReady({ ...message, providerSwitch: switchRequest, switchDisplay });
			const state = sent?.providerSwitchState;
			// The agent was still working, so the message queued and the chat has not moved yet.
			// The pick stands for the messages sent after it, until the chat runs the picked agent.
			// A queued switch counts once the chat's history records it (ChatWorkspace), not here.
			if (sent?.providerSwitchPending) return sent;
			markAgentSwitched(session.id);
			dropSentPick();
			const readback = sent?.providerSwitchReadback;
			// A duplicate confirms delivery of an earlier message. The agent may have changed since then.
			const duplicate = Boolean(sent?.duplicate);
			if (duplicate) {
				if (state) restoreDuplicateUltracode(uiSessionId, pendingSwitch, state);
				else void readback?.then((fresh) => restoreDuplicateUltracode(uiSessionId, pendingSwitch, fresh));
				// Without an acknowledgement nothing says the picked agent still runs.
				if (!state) return sent;
			} else {
				ultracode.onChange(Boolean(pendingSwitch.ultracode));
			}
			// A duplicate whose acknowledgement still names the picked agent keeps it on
			// screen until the chat shows it; one naming a later agent does not.
			if (snapshot?.harness && (!state || state.harness === targetHarness)) {
				const sentChoice = {
					sessionId: uiSessionId, conversationId: state?.conversationId ?? snapshot.conversationId,
					sourceHarness: snapshot.harness, target: pendingSwitch, state, readingBack: Boolean(readback),
				};
				setSentSwitch(sentChoice);
				const retry = sent?.retryProviderSwitchReadback;
				void readback?.then((fresh) => setSentSwitch((current) => {
					if (current !== sentChoice) return current;
					// A failed read says nothing about the accepted switch or where it landed, so
					// the picked agent stays on screen while the chat is read again.
					if (!fresh) return retry ? { ...sentChoice, readingBack: false, unconfirmed: { attempts: 0, read: retry } } : { ...sentChoice, readingBack: false };
					return fresh.conversationId === sentChoice.conversationId ? { ...sentChoice, state: fresh, readingBack: false } : undefined;
				}));
			}
			return sent;
		} catch (error) {
			if (error instanceof ProviderSwitchFailed) {
				setSendSwitchError(error.reason);
				throw switchFailed(error);
			}
			// The switch went through and only the send failed, or no answer came. The chat is
			// read back; once it runs the picked agent the pick drops, so a retry is an ordinary send.
			void queryClient.invalidateQueries({ queryKey: conversationQueryKey(session.id, hostId) });
			throw error;
		}
	};
	const outgoingText = (text: string) => (displayedSwitch?.harness ?? currentHarness) === "claude-code" && (displayedSwitch ? displayedSwitch.ultracode : ultracode.on) ? withUltracode(text) : text;
	const prepareSend = (clientMessageId: string, preview: PreparedSend) => {
		const switchesBack = Boolean(currentHarness && queueEndHarness && queueEndHarness !== currentHarness);
		if (preview.steer || pendingSwitch || switchesBack || preview.text.startsWith("/") || preview.mentions?.some((mention) => mention.kind === "bot")) return undefined;
		const names: Record<string, string> = {};
		const paths = preview.files.map((file) => {
			if (file.stagedPath) return file.stagedPath;
			const path = pendingAttachmentPath(file.id, file.mimeType);
			names[path] = file.name;
			return path;
		});
		rememberSentAttachments(preview.files.map((file, index) => ({ path: paths[index], mimeType: file.mimeType, bytes: file.bytes ?? file.file?.size ?? 0, file: file.file, data: file.data })));
		previewedSends.current.add(clientMessageId);
		commands.previewSend(clientMessageId, outgoingText(withAttachmentReferences(preview.text, paths, names)).trim(), Boolean(arrival || startupHold));
		return () => {
			previewedSends.current.delete(clientMessageId);
			commands.dropEcho(clientMessageId);
		};
	};
	// Resume after a usage limit goes to the agent picked in the composer, as a message would.
	// The old agent is out of quota, so replaying the failed prompt on it would only fail again.
	// It is a plain message, not a stopped-task continuation: a limited turn failed rather than
	// stopped, and the daemon refuses to continue a task that was not stopped. The limited turn's
	// id goes with the switch, so the daemon hands that request over: a failed turn is left out
	// of the handoff otherwise, and a queued message or an earlier task would read as the latest.
	// One id serves the same unresolved Resume, so a click after an unanswered request cannot
	// send it twice.
	const resumeIntent = useRef<{ key: string; clientMessageId: string }>(undefined);
	const resumeOnPickedAgent = pendingSwitch
		? async (limitedTurnId: string) => {
			const key = `${renderSnapshot?.conversationId}:${renderSnapshot?.activeBranchId ?? ""}:${limitedTurnId}:${pendingSwitch.harness}`;
			if (resumeIntent.current?.key !== key) resumeIntent.current = { key, clientMessageId: crypto.randomUUID() };
			// Ultracode is asked for in each message, as an ordinary send does it.
			const text = pendingSwitch.harness === "claude-code" && pendingSwitch.ultracode
				? withUltracode(RESUME_ON_PICKED_AGENT_PROMPT)
				: RESUME_ON_PICKED_AGENT_PROMPT;
			// A new Resume replaces an earlier switch's failure, as a new message does.
			clearSwitchError();
			const sent = await sendThroughPick({ text, clientMessageId: resumeIntent.current.clientMessageId }, limitedTurnId);
			resumeIntent.current = undefined;
			return sent;
		}
		: undefined;
	// A held search match is applied to the conversation the daemon holds. An
	// orchestrator with nothing cached, and a switch from the terminal, first
	// render a placeholder under another conversation id. Find opened on that
	// closes when the real conversation replaces it, and the scroll would look
	// for the message in an empty transcript.
	const conversationShown = Boolean(snapshot) && renderSnapshot === snapshot;
	const showingSavedPage = Boolean(savedSnapshot) && renderSnapshot === savedSnapshot;
	const savedCopy = hostUnreachable || showingSavedPage;
	const loadingQuietly = optimisticChat && !optimisticArrival && session.provisionState !== "provisioning";
	const appliedReveal = useRef<SessionSearchReveal | undefined>(undefined);
	useEffect(() => {
		if (!heldReveal || !conversationShown) return;
		const { owner, reveal } = heldReveal;
		setHeldReveal(undefined);
		// Once per match: StrictMode runs this effect twice with the same one.
		if (owner !== uiSessionId || appliedReveal.current === reveal) return;
		appliedReveal.current = reveal;
		navigateToAnnotation({ id: crypto.randomUUID(), text: reveal.text, messageId: reveal.messageId, activitySequence: reveal.activitySequence });
		const word = reveal.text.trim();
		if (word && reveal.find) openFind({ id: crypto.randomUUID(), query: word, messageId: reveal.messageId });
	}, [conversationShown, heldReveal, navigateToAnnotation, openFind, uiSessionId]);
	const settingsLoading = savedSettingsOnly || Boolean(renderSnapshot && can(renderSnapshot, "config_options") && !configOptions.loaded && !configOptions.error);
	// The model the running agent reports, kept so this chat names it at once the next time it loads.
	const liveModelOption = providerOptions.find((option) => option.category === "model" || option.id === "model");
	const liveModel = settingsLoading || !targetChatControllerReady || controllerTransitioning ? undefined
		: liveModelOption?.currentValue ?? snapshot?.settings?.model;
	const defaultModelName = liveModel === "default" ? liveModelOption?.choices.find((choice) => choice.value === "default")?.description?.trim().toLowerCase() : undefined;
	const liveModelId = liveModelOption?.choices.find((choice) => choice.name.toLowerCase() === defaultModelName)?.value ?? liveModel;
	const [runningBaseline, setRunningBaseline] = useState<{ turnId: string; modelId?: string; effort?: string }>();
	const currentModelOption = useMemo(
		() => offeredConfigOptions?.find((option) => option.category === "model" || option.id === "model"),
		[offeredConfigOptions],
	);
	const currentEffortOption = useMemo(
		() => offeredConfigOptions?.find((option) => option.category === "thought_level" || option.id === "thought_level" || option.id === "reasoning_effort"),
		[offeredConfigOptions],
	);
	useEffect(() => {
		if (!runningTurn) {
			setRunningBaseline(undefined);
			return;
		}
		const fallbackModelId = runningTurn.model || liveModel || (!settingsLoading ? snapshot?.settings?.model : undefined);
		const fallbackEffort = runningTurn.reasoningEffort !== undefined
			? runningTurn.reasoningEffort
			: !settingsLoading ? (currentEffortOption?.currentValue ?? snapshot?.settings?.reasoningEffort) : undefined;
		setRunningBaseline((current) => {
			if (current?.turnId === runningTurn.id) {
				const nextModel = runningTurn.model || current.modelId || fallbackModelId;
				const nextEffort = runningTurn.reasoningEffort !== undefined
					? runningTurn.reasoningEffort
					: (current.effort !== undefined ? current.effort : fallbackEffort);
				if (nextModel === current.modelId && nextEffort === current.effort) return current;
				return { turnId: runningTurn.id, modelId: nextModel, effort: nextEffort };
			}
			return { turnId: runningTurn.id, modelId: fallbackModelId, effort: fallbackEffort };
		});
	}, [currentEffortOption?.currentValue, liveModel, runningTurn, settingsLoading, snapshot?.settings?.model, snapshot?.settings?.reasoningEffort]);
	const activeModelId = runningTurn?.model || runningBaseline?.modelId;
	const activeEffort = runningTurn?.reasoningEffort !== undefined
		? runningTurn.reasoningEffort
		: runningBaseline && runningBaseline.turnId === runningTurn?.id
			? runningBaseline.effort
			: undefined;
	const pendingCurrentModelId = currentModelOption?.currentValue ?? snapshot?.settings?.model;
	const pendingCurrentEffort = currentEffortOption?.currentValue ?? snapshot?.settings?.reasoningEffort;
	const activeModelLabel = useMemo(() => {
		if (!currentHarness || !activeModelId) return undefined;
		const choiceName = currentModelOption?.choices.find((c) => c.value === activeModelId)?.name;
		const catalogName = models.find((m) => m.id === activeModelId)?.displayName;
		return agentModelDisplayLabel(currentHarness, choiceName ?? catalogName ?? activeModelId);
	}, [activeModelId, currentHarness, currentModelOption?.choices, models]);
	const pendingModelLabel = useMemo(() => {
		if (pendingSwitch) {
			return pendingSwitch.modelLabel
				?? (pendingSwitch.model ? agentModelDisplayLabel(pendingSwitch.harness, pendingSwitch.model) : agentLabel(pendingSwitch.harness));
		}
		if (!currentHarness || !pendingCurrentModelId) return undefined;
		const choiceName = currentModelOption?.choices.find((c) => c.value === pendingCurrentModelId)?.name;
		const catalogName = models.find((m) => m.id === pendingCurrentModelId)?.displayName;
		return agentModelDisplayLabel(currentHarness, choiceName ?? catalogName ?? pendingCurrentModelId);
	}, [currentHarness, currentModelOption?.choices, models, pendingCurrentModelId, pendingSwitch]);
	const limitedTurn = latestSettledTurn?.usageLimit ? latestSettledTurn : undefined;
	// A model picked during a turn applies to the next request. Capture the original
	// choice while it runs, before a limit or a pending save can hide that choice.
	const baselineTurn = limitedTurn ?? runningTurn;
	const defaultedTurnId = baselineTurn && !baselineTurn.model ? baselineTurn.id : undefined;
	const modelReady = !settingsLoading && targetChatControllerReady && !controllerTransitioning &&
		!configOptions.pending && !liveModelOption?.unconfirmed && !commands.choosingSettings && !snapshot?.settingsUnconfirmed;
	// Reopening the same held turn must not make the new choice its original model.
	const readLimitBaseline = () => ({ model: readChatLastModel(uiSessionId, currentHarness, defaultedTurnId) ?? liveModel ?? "" });
	const limitBaseline = useQuery({
		queryKey: ["chat-limit-model", uiSessionId, currentHarness, defaultedTurnId],
		enabled: Boolean(defaultedTurnId && modelReady),
		initialData: defaultedTurnId && modelReady ? readLimitBaseline : undefined,
		queryFn: readLimitBaseline,
		staleTime: "static",
	}).data;
	useEffect(() => {
		if (currentHarness && defaultedTurnId && limitBaseline) {
			rememberChatLastModel(uiSessionId, currentHarness, limitBaseline.model, defaultedTurnId);
		}
	}, [currentHarness, defaultedTurnId, limitBaseline, uiSessionId]);
	const movedModel = limitedTurn && liveModel && (limitedTurn.model ? limitedTurn.model !== liveModel
		: limitBaseline && limitBaseline.model !== liveModel);
	const resumeOn = pendingSwitch ? agentLabel(pendingSwitch.harness) : movedModel ? pendingModelLabel : undefined;
	const sameAgentPendingDiff = Boolean(
		runningTurn &&
		!pendingSwitch &&
		currentHarness &&
		!settingsLoading &&
		(
			(activeModelId && pendingCurrentModelId && activeModelId !== pendingCurrentModelId) ||
			hasPendingEffortDiff(activeEffort, pendingCurrentEffort)
		),
	);
	const activeTurnInfo = useMemo(
		() => runningTurn && currentHarness && !settingsLoading
			? { harness: currentHarness, modelId: activeModelId, modelLabel: activeModelLabel, effort: activeEffort }
			: undefined,
		[activeEffort, activeModelId, activeModelLabel, currentHarness, runningTurn, settingsLoading],
	);
	const agentSwitchWithActive = useMemo(
		() => agentSwitch ? { ...agentSwitch, activeTurn: activeTurnInfo } : undefined,
		[activeTurnInfo, agentSwitch],
	);
	const pendingInteractionBlocked = Boolean(
		snapshot && (pendingApproval(snapshot) || pendingUserInput(snapshot)),
	);
	const switchContinueIntentRef = useRef<{ signature: string; idempotencyKey: string } | null>(null);
	const showPendingModelSwitchBar = Boolean(
		runningTurn &&
		!session.cloud &&
		!newWorkDisabled &&
		(pendingSwitch || sameAgentPendingDiff),
	);
	const handleSwitchAndContinue = useLatestCallback(() => {
		if (!runningTurn || pendingInteractionBlocked) return;
		configOptions.clearError();
		if (pendingSwitch) {
			const submittedSwitch = pendingSwitch;
			const submittedReconciledSeq = reconciledSeqRef.current;
			const targetEffort = switchEffort(submittedSwitch);
			const signature = JSON.stringify({
				turnId: runningTurn.id,
				targetHarness: submittedSwitch.harness,
				model: submittedSwitch.model ?? "",
				reasoningEffort: targetEffort ?? "",
				fastMode: Boolean(submittedSwitch.fastMode),
				permissionMode: submittedSwitch.approvalMode ?? "",
				ultracode: Boolean(submittedSwitch.ultracode),
				autoCompactWindow: submittedSwitch.autoCompactWindow ?? "",
			});
			if (switchContinueIntentRef.current?.signature !== signature) {
				switchContinueIntentRef.current = { signature, idempotencyKey: crypto.randomUUID() };
			}
			const idempotencyKey = switchContinueIntentRef.current.idempotencyKey;
			void commands.switchAndContinue({
				expectedTurnId: runningTurn.id,
				idempotencyKey,
				targetHarness: submittedSwitch.harness,
				model: submittedSwitch.model,
				reasoningEffort: targetEffort,
				fastMode: submittedSwitch.fastMode,
				permissionMode: submittedSwitch.approvalMode,
				ultracode: submittedSwitch.ultracode,
				autoCompactWindow: submittedSwitch.autoCompactWindow,
			}).then(() => {
				// Transfer Ultracode unless a snapshot reconciled a switch since submission
				// (preserving both newer reconciled edits and accepted values when another
				// agent is picked mid-request without reconciling).
				if (reconciledSeqRef.current === submittedReconciledSeq) {
					reconciledSeqRef.current += 1;
					ultracode.onChange(Boolean(submittedSwitch.ultracode));
				}
				setChosenSwitch((current) => (current === submittedSwitch ? undefined : current));
			}).catch(() => {});
			return;
		}
		const configOptUpdates: Record<string, { value?: string }> = {};
		if (currentModelOption && pendingCurrentModelId) {
			configOptUpdates[currentModelOption.id] = { value: pendingCurrentModelId };
		}
		if (currentEffortOption && pendingCurrentEffort) {
			configOptUpdates[currentEffortOption.id] = { value: pendingCurrentEffort };
		}
		const signature = JSON.stringify({
			turnId: runningTurn.id,
			targetHarness: currentHarness ?? "",
			model: pendingCurrentModelId ?? "",
			reasoningEffort: pendingCurrentEffort ?? "",
			configOptions: Object.entries(configOptUpdates)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([k, v]) => [k, v.value ?? ""]),
		});
		if (switchContinueIntentRef.current?.signature !== signature) {
			switchContinueIntentRef.current = { signature, idempotencyKey: crypto.randomUUID() };
		}
		const idempotencyKey = switchContinueIntentRef.current.idempotencyKey;
		void commands.switchAndContinue({
			expectedTurnId: runningTurn.id,
			idempotencyKey,
			model: pendingCurrentModelId,
			reasoningEffort: pendingCurrentEffort,
			configOptions: Object.keys(configOptUpdates).length > 0 ? configOptUpdates : undefined,
		}).catch(() => {});
	});
	const handleCancelPendingSwitch = useLatestCallback(() => {
		commands.resetSwitchAndContinueError();
		if (pendingSwitch) {
			choosePendingSwitch(undefined);
			return;
		}
		if (currentModelOption && activeModelId && currentModelOption.currentValue !== activeModelId) {
			void configOptions.setOption(currentModelOption.id, { value: activeModelId }).catch(() => {});
		}
		if (currentEffortOption && activeEffort && currentEffortOption.currentValue !== activeEffort) {
			void configOptions.setOption(currentEffortOption.id, { value: activeEffort }).catch(() => {});
		}
		if (snapshot && (activeModelId !== snapshot.settings.model || activeEffort !== snapshot.settings.reasoningEffort)) {
			commands.chooseSettings({
				...snapshot.settings,
				model: activeModelId,
				reasoningEffort: activeEffort,
			});
		}
	});
	useEffect(() => {
		if (liveModelId && snapshot?.harness) rememberChatLastModel(uiSessionId, snapshot.harness, liveModelId);
	}, [liveModelId, snapshot?.harness, uiSessionId]);
	const lastModel = useMemo(
		() => settingsLoading ? readChatLastModel(uiSessionId, renderSnapshot?.harness) : undefined,
		[renderSnapshot?.harness, settingsLoading, uiSessionId],
	);
	const stoppedTurnId = renderSnapshot ? continuableTurnId(renderSnapshot) : "";
	useEffect(() => {
		// Keep an ambiguous request's identity until durable progress confirms
		// that intent ended. An undo can later make the same stop eligible again.
		if (!stoppedTurnId && renderSnapshot && continueIntent.current &&
			renderSnapshot.latestSequence > continueIntent.current.sequence) {
			continueIntent.current = null;
		}
	}, [stoppedTurnId, renderSnapshot?.latestSequence]);
	// Keep the project marked as starting until its controller is ready, so
	// sidebar actions cannot launch a duplicate orchestrator.
	useEffect(() => {
		if (session.kind !== "orchestrator" || session.provisionState === "provisioning") return;
		if (isLoading && !renderShellFallback) return;
		if (session.provisionState !== "failed" && !targetChatControllerReady && !renderShellFallback && !error && !unavailable) return;
		useUiStore.getState().setProjectProvisioning(session.workspaceId, false, hostId);
	}, [error, hostId, isLoading, renderShellFallback, session.kind, session.provisionState, session.workspaceId, targetChatControllerReady, unavailable]);

	// Until the agent's own settings arrive the bar shows the saved ones, disabled. With
	// none saved yet it waits, so defaults never pass for the chat's own; the session list
	// names no model only for a chat on its agent's default.
	const settingsReady = Boolean(renderSnapshot) && !optimisticArrival && (targetChatControllerReady || agentResuming || savedSettingsOnly) &&
		(firstRead || !settingsLoading || Boolean(renderSnapshot?.settings?.model || renderSnapshot?.settings?.approvalMode));
	// The session's own settings have taken over; a later restart must not bring the launch chips back.
	useEffect(() => {
		if (settingsReady && !settingsLoading && launchSettings) forgetLaunchSettings(queryClient, session.id, hostId);
	}, [hostId, launchSettings, queryClient, session.id, settingsLoading, settingsReady]);
	// Once the opening brief's turn has settled the chat is an ordinary one; a later
	// Undo of that turn must not bring the start-up state back.
	const openingSettled = Boolean(snapshot?.turns[0] && snapshot.turns[0].state !== "queued" && snapshot.turns[0].state !== "running");
	useEffect(() => {
		if (openingStartedAt && openingSettled) forgetOpeningStart(queryClient, session.id, hostId);
	}, [hostId, openingSettled, openingStartedAt, queryClient, session.id]);
	// A kept chat shown again must not replay its entrances, CSS or Motion (the
	// last prompt sent, rows that arrived while watched, open folds, the arrival
	// fade): they played when it was on screen.
	const surfaceRef = useRef<HTMLDivElement>(null);
	useQuietReveal(surfaceRef);
	const switchNoticeShown = Boolean(switchError) && !interfaceSwitch?.errorNotice && chatInFront;
	useEffect(() => {
		if (switchNoticeShown) uiUsage.errorShown("composer_send_failed", "inline", "composer", AGENT_SWITCH_FAILED);
	}, [switchNoticeShown, switchError]);
	const composerNotice = useMemo(
		() => (
			<>
				<div className="chat-composer-top-row">
					<SessionBackgroundTasks session={session} hostId={hostId} onOpenTask={openBackgroundTask} />
					{browserHandoff}
				</div>
				<SessionRestoreComposerRow key={`restore-row-${session.id}`} session={session} hostId={hostId} readOnly={newWorkDisabled || savedCopy} />
				{showPendingModelSwitchBar ? (
					<PendingModelSwitchNotice
						activeLabel={activeModelLabel ?? (currentHarness ? agentLabel(currentHarness) : "")}
						pendingLabel={pendingModelLabel ?? (pendingSwitch ? agentLabel(pendingSwitch.harness) : "")}
						queuedCount={queuedTurnCount}
						pending={commands.switchAndContinuePending}
						blockedReason={pendingInteractionBlocked ? t("agentSwitch.pendingInteractionBlocked") : undefined}
						onSwitchAndContinue={handleSwitchAndContinue}
						onCancelPending={handleCancelPendingSwitch}
					/>
				) : null}
				{interfaceSwitch?.errorNotice ?? (commands.switchAndContinueError ? (
					<ComposerErrorNotice
						title={t("agentSwitch.couldNotSwitch")}
						message={commands.switchAndContinueError}
						onDismiss={commands.resetSwitchAndContinueError}
					/>
				) : switchError ? (
					<ComposerErrorNotice
						title={t("agentSwitch.couldNotSwitch")}
						message={apiErrorMessage(switchError)}
						onDismiss={clearSwitchError}
					/>
				) : accountError ? (
					<ComposerErrorNotice
						title={t("settings.agentAccounts.switchFailed")}
						message={accountError}
						onDismiss={clearAccountError}
					/>
				) : undefined)}
			</>
		),
		[
			session,
			hostId,
			openBackgroundTask,
			browserHandoff,
			newWorkDisabled,
			savedCopy,
			showPendingModelSwitchBar,
			activeModelLabel,
			currentHarness,
			pendingModelLabel,
			pendingSwitch,
			queuedTurnCount,
			commands.switchAndContinuePending,
			commands.switchAndContinueError,
			commands.resetSwitchAndContinueError,
			pendingInteractionBlocked,
			handleSwitchAndContinue,
			handleCancelPendingSwitch,
			interfaceSwitch?.errorNotice,
			switchError,
			clearSwitchError,
			accountError,
			clearAccountError,
			t,
		],
	);

	// The screens below draw no chat, so nothing else would clear a new orchestrator's loader over them.
	const reportSetUp = useContext(ReportChatSetUp);
	const noChat = !isLoading && session.provisionState !== "provisioning" && !renderShellFallback && !optimisticArrival &&
		Boolean(unavailable || error || !renderSnapshot);
	useEffect(() => {
		if (!reportSetUp || !noChat) return;
		const timer = window.setTimeout(() => reportSetUp(), STALLED_SETUP_MS);
		return () => window.clearTimeout(timer);
	}, [reportSetUp, noChat]);

	// These screens mount no connectors menu, so Quick Details must stop waiting for its row.
	const noConnectorsRow = connectorsContainer ? createPortal(<span hidden />, connectorsContainer) : null;

	// A chat session whose controller has not started yet, or whose agent cannot
	// run Chat is a state to explain rather than an error to spin on. A compatible
	// session may switch interfaces, but retrying this failed controller by itself
	// cannot change the answer.
	if (unavailable && !renderShellFallback && !optimisticArrival) {
		return (
			<Centered>
				{noConnectorsRow}
				<AlertTriangle aria-hidden="true" className="size-icon-md text-warning" />
				<strong className="text-xs text-foreground">Conversation unavailable</strong>
				<p className="max-w-sm text-center text-xs leading-relaxed text-muted-foreground">
					{unavailable.message}
				</p>
				<p className="max-w-sm text-center text-xs leading-relaxed text-muted-foreground">
					The worktree is untouched. Open a shell from the inspector to work in it directly.
				</p>
				{interfaceSwitch?.control}
			</Centered>
		);
	}

	if ((error && !optimisticArrival) || !renderSnapshot) {
		if ((hostUnreachable || hostMissedCheck) && hostId) return <>{noConnectorsRow}<HostReconnectingEmpty hostId={hostId} description={t("remote.chatOpensOnReconnect")} /></>;
		return (
			<Centered>
				{noConnectorsRow}
				<AlertTriangle aria-hidden="true" className="size-icon-md text-destructive" />
				<p className="max-w-sm text-center text-xs leading-relaxed text-muted-foreground">
					{error ?? "Could not load this conversation."}
				</p>
				{/* The terminal can still carry on from here. */}
				{interfaceSwitch?.control}
			</Centered>
		);
	}

	return (
		<>
		{showingSavedPage ? <span role="status" className="sr-only">Loading conversation</span> : null}
		<div ref={surfaceRef} className="relative h-full min-h-0">
			{loadingQuietly && session.kind !== "orchestrator" && !openingSend ? (
				<div role="status" className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2">
					<Loader2 aria-hidden="true" className="size-icon-md animate-spin text-muted-foreground" />
					<span className="text-xs text-muted-foreground">Loading conversation</span>
				</div>
			) : null}
			{refreshError && !hostUnreachable && !hostMissedCheck ? <p role="alert" className="px-4 py-2 text-xs text-destructive">{refreshError}</p> : null}
			<ChatImageSourceProvider sessionId={session.id} artifacts={session.artifactFiles} artifactsLoaded>{sideChatPanel}</ChatImageSourceProvider>
			{accountSwitch.dialog}
			<ForkSessionContext.Provider value={session}>
			<HiddenWorkerReportsContext.Provider value={hiddenWorkerReports}>
			<ChatWorkspace
				showSetupStep={showSetupStep}
				onAddToSideChat={sideEnabled && (sideChats.activeId || sideCreationEnabled) ? attachToSide : undefined}
				subagentPanel={subagentPanel}
				checkingSideChatAvailability={sideEnabled && !sideChats.activeId && (!snapshot || snapshot.capabilities === undefined)}
				annotationNavigationRequest={annotationNavigation.request}
				onAnnotationNavigationHandled={annotationNavigation.handled}
				focusMessage={conversationShown ? focusMessage : undefined}
				onFocusMessageDone={onFocusMessageDone}
				findRequest={findNavigation.request}
				onFindRequestHandled={findNavigation.handled}
				key={uiSessionId}
				uiSessionId={uiSessionId}
				assetBaseUrl={assetBaseUrl}
				remoteHostId={hostId}
				snapshot={shownSnapshot ?? renderSnapshot}
				wakeTurnIds={wakeTurnIds}
				promptSuggestion={promptSuggestion}
				timelineEnd={hostId ? null : <CloudSuggestionChatCard sessionId={session.id} />}
				newWorkDisabled={newWorkDisabled || savedCopy}
				composerLockedPlaceholder={hostUnreachable && newWorkDisabled ? t("remote.offlineCopy") : restoreInFlight ? t("shell.restoringSession") : undefined}
				sendBlockedReason={newWorkDisabled ? undefined : hostSilent ? t("remote.sendWhenConnected") : showingSavedPage || loadingQuietly ? t("chat.sendWhenLoaded") : undefined}
				savedCopy={savedCopy}
				hostAway={hostMissedCheck !== undefined}
				importBlock={importBlock}
				onLinkOpen={openLinkInBrowser}
				hostLocalLinks={loopbackReach && sessionIsActive(session)}
				onSessionLinkOpen={openSessionLink}
				onPullRequestOpen={openPullRequestLink}
				sessionTitle={session.title}
				welcomeHeading={welcomeHeading ?? orchestratorHeading}
				welcomeLead={welcomeLead}
				welcomePrompts={welcomePrompts}
				composerTray={composerTray}
				timelineStart={timelineStart}
				timelineStartWithOlder={timelineStartWithOlder}
				hideComposer={hideComposer}
				hideHeader={hideHeader}
				sessionRole={session.kind}
				orchestratorV2={orchestratorMode === "v2"}
				permissionsFixed={permissionsFixed}
				session={session}
				onSessionRenamed={onSessionRenamed}
				reviewerTerminal={reviewerTerminal}
				onOpenReviewerTerminal={onOpenReviewerTerminal}
				reviewerChat={reviewerChat}
				onOpenReviewerChat={onOpenReviewerChat}
				reviewerChatSelected={reviewerChatSelected}
				reviewerTarget={reviewerTarget}
				onSelectChat={onSelectChat}
				shellTerminals={shellTerminals}
				shellTarget={shellTarget}
				onSelectShellTerminal={onSelectShellTerminal}
				onCloseShellTerminal={onCloseShellTerminal}
				onRenameShellTerminal={onRenameShellTerminal}
				daemonReady={daemonReady}
				theme={theme}
				headerActions={headerActions}
				sessionTabAction={sessionTabAction}
				tabStripAction={tabStripAction}
				workspaceTabs={workspaceTabs}
				workspaceTabActions={workspaceTabActions}
				workspaceActiveTabKey={workspaceActiveTabKey}
				auxiliaryTabOrder={auxiliaryTabOrder}
				onAuxiliaryTabOrderChange={onAuxiliaryTabOrderChange}
				controllerTransitioning={controllerTransitioning || Boolean(arrival)}
				accountMoving={accountMoving}
				accountMoveQueues={accountMoveQueues || Boolean(arrival)}
				loadingQuietly={loadingQuietly}
				// A stand-in is on screen until the conversation is read; an existing
				// session may hold messages, so its composer opens docked. One still
				// being created has none and opens centered, like the start before it.
				historyUnread={openDocked || (!conversationShown && !renderShellFallback && session.provisionState !== "provisioning")}
				agentResuming={agentResuming}
				hasOlder={hasOlder && !sinceMove}
				loadingOlder={isLoadingOlder}
				onLoadOlder={loadOlder}
				busy={commands.busy}
				excerptsEnabled
				fileReferencesEnabled={Boolean(renderSnapshot.supportsFileReferences)}
				freshSessionEnabled
				onSend={dropPreviewOnFailure(async (text, attachments, clientMessageId, excerpts, fileReferences, _displayText, mentions, resetContext) => {
					const cloudBots = (mentions ?? []).flatMap((mention) => {
						if (mention.kind !== "bot" || !mention.cloudOrgId) return [];
						const bot = { name: mention.name, host: mention.host ?? "" };
						const target = cloudBotTarget(queryClient, mention.cloudOrgId, mention.id);
						if (target?.paused) throw new AoError("BOT_PAUSED", t("mention.refused.orchestratorPaused"));
						if (!target) throw new AoError("BOT_UNAVAILABLE", t("mention.bot.remoteUnavailable", bot));
						if (cloudMentionTooLong(text)) throw new AoError("BOT_MESSAGE_TOO_LONG", t("mention.bot.remoteTooLong", bot));
						return [target];
					});
					const botMentions = (mentions ?? []).filter((mention) => mention.kind === "bot").map((mention) => ({
						projectId: mention.id,
						name: mention.name,
						...(mention.hostId ? { host: mention.host || mention.hostId } : {}),
						...(mention.cloudOrgId ? { cloudOrgId: mention.cloudOrgId, cloudSessionId: cloudBots.find((bot) => bot.projectId === mention.id)?.sessionId } : {}),
					}));
					const remoteBots = (mentions ?? []).flatMap((mention): RemoteBotTarget[] => {
						if (mention.kind !== "bot" || !mention.hostId) return [];
						const host = mention.host || mention.hostId;
						const sessionId = cachedRemoteOrchestrator(queryClient, mention.hostId, mention.id)?.id;
						if (!sessionId) throw new AoError("BOT_UNAVAILABLE", t("mention.bot.remoteUnavailable", { name: mention.name, host }));
						return [{ hostId: mention.hostId, sessionId, name: mention.name, host }];
					});
					// Only claim /btw where side chats can open. Elsewhere the
					// text goes to the agent as typed (it may be the harness's own skill),
					// so a failed side launch can never strand the main draft.
					if (sideAvailable && !sideChatsHosted && /^\/btw(?:\s+|$)/i.test(text)) {
						throw new AoError("CHAT_SIDE_NEEDS_SESSION_PAGE", t("sideChat.needsSessionPage"));
					}
					if (startupHold && sideEnabled && /^\/btw(?:\s+|$)/i.test(text)) {
						throw new AoError("CHAT_SIDE_NOT_READY", "Side chats aren't ready yet. Try /btw again in a moment.");
					}
					const btw = !resetContext && sideCreationEnabled ? /^\/btw(?:\s+|$)/i.exec(text) : null;
     if (btw && fileReferences?.length) {
      throw Object.assign(new Error("File annotations cannot be sent to side chats yet. Send in the main chat or remove the file annotations."), { code: "CHAT_FILE_REFERENCES_SIDE_UNSUPPORTED" });
     }
     if (btw) {
						if (botMentions.length) throw new AoError("BOT_MENTION_UNSUPPORTED", t("mention.bot.notHere"));
						openSideInspector();
						const side = await sideChats.create(undefined, true, clientMessageId);
						const question = text.slice(btw[0].length).trim();
						if (question || excerpts?.length || attachments?.length) {
							// Retain the main draft if handing the request to the side fails.
							await sideChats.send(side.id, question, attachments, excerpts, true, clientMessageId);
						}
						// The main transcript keeps the reader's place: /btw is for asking aside.
						return SENT_OUTSIDE_TRANSCRIPT;
					}
					// /goal sets the agent's goal rather than sending a message. The agent
					// then works toward it in turns of its own, which arrive as usual.
					if (await runGoalCommand(text, Boolean(attachments?.length || excerpts?.length || fileReferences?.length || stagedAttachmentParts(text).attachments.length))) {
						return SENT_OUTSIDE_TRANSCRIPT;
					}
					if (isOrchestratorSession(session)) {
						useSidebarViewStore.getState().touchOrchestrator(sessionUiKey(session.workspaceId, hostId), Date.now(), { ensureListed: orchestratorMode === "v2" });
					}
					const message = {
						text: outgoingText(text),
						attachments,
						...(resetContext ? { resetContext: true } : {}),
						...(botMentions.length ? { botMentions } : {}),
						clientMessageId,
						fileReferences,
						excerpts: wireExcerpts(excerpts),
					};
					// A new message replaces an earlier switch's failure.
					clearSwitchError();
					if (botMentions.length && (resetContext || displayedSwitch)) throw new AoError("BOT_MENTION_UNSUPPORTED", t("mention.bot.notHere"));
					const remoteBot = remoteBots[0];
					const relay = remoteBot ? await remoteRelay(text, { name: orchestratorProject?.identity?.name || session.workspaceId, sessionId: session.id, projectId: session.workspaceId }) : undefined;
					if (remoteBot && !relay) throw new AoError("BOT_MESSAGE_TOO_LONG", t("mention.bot.remoteTooLong", { name: remoteBot.name, host: remoteBot.host }));
					const sent = await sendThroughPick(message);
					if (cloudBots.length && clientMessageId) void sendToCloudBots(queryClient, session.id, cloudBots, text, clientMessageId);
					if (relay) {
						void relayToRemoteBots(remoteBots, relay, clientMessageId).then((missed) => {
							for (const bot of missed) useUiStore.getState().showGlobalToast(t("mention.bot.remoteNotDelivered", { name: bot.name, host: bot.host }), undefined, "error");
						});
					}
					return sent;
				})}
				commandError={commands.error}
				agentSwitch={agentSwitchWithActive}
				composerNotice={composerNotice}
				// Request ids can repeat after an agent restart: an answer on a stale copy could reach another request.
				onDecide={showingSavedPage ? undefined : commands.resolve}
				onResolveInput={showingSavedPage ? undefined : commands.resolveInput}
				onInterrupt={commands.interrupt}
				stoppingTurn={commands.stoppingTurn}
				onContinueTurn={hostSilent ? undefined : () => {
					const turnId = `${renderSnapshot.conversationId}:${renderSnapshot.activeBranchId ?? ""}:${stoppedTurnId}`;
					if (continueIntent.current?.turnId !== turnId) {
						continueIntent.current = { turnId, clientMessageId: crypto.randomUUID(), sequence: renderSnapshot.latestSequence };
					}
					return sendWhenReady({
						text: CONTINUE_STOPPED_TURN_PROMPT,
						continuation: true,
						clientMessageId: continueIntent.current.clientMessageId,
					});
				}}
				onResumeAgent={handleResumeAgent}
				connectorsMenu={connectorsMenu}
				connectorDock={connectorDock}
				goalDock={<ChatGoalBar goal={goal} />}
				resumingAgent={commands.resumingAgent || (renderSnapshot.controller.state === "hibernated" && controllerBusy)}
				resumeError={commands.resumeError ?? controllerResumeError}
				resumeOpenElsewhere={commands.resumeError ? commands.resumeOpenElsewhere : controllerResumeOpenElsewhere}
				onOpenShell={onOpenShell}
				openingShell={openingShell}
				shellError={shellError}
				settingsReady={settingsReady}
				settingsLoading={settingsLoading}
				settingsHeld={firstRead || (stoppedAgent && !agentResuming)}
				allowDeviceCatalog={allowDeviceCatalog}
				lastModel={lastModel}
				openingStartedAt={openingStartedAt}
				// A task started from the new chat page keeps its chips until the agent's own settings load.
				draftSettings={launchSettings && (!settingsReady || settingsLoading) ? <LaunchSettingsBar {...launchSettings} /> : undefined}
				models={models}
				catalogSource={catalogSource}
				customEndpointCatalog={customEndpointCatalog}
				onChooseSettings={hasProviderMode ? undefined : commands.chooseSettings}
				// A Scratchpad session has no project to remember a mode for.
				onRememberPermissions={session.workspaceId === STANDALONE_WORKSPACE_ID || snapshot?.settingsUnconfirmed || (can(renderSnapshot, "config_options") && !configOptions.loaded)
					? undefined : projectPermissions.remember}
				rememberPermissionsPending={projectPermissions.pending}
				rememberPermissionsError={projectPermissions.error}
				rememberedPermissionMode={projectPermissions.savedMode}
				appPermissionMode={projectPermissions.appMode}
				onRememberForAllProjects={snapshot?.settingsUnconfirmed ? undefined : projectPermissions.rememberForAll}
				configOptions={offeredConfigOptions}
				onChooseConfigOption={configOptions.setOption}
				configOptionPending={configOptions.pending || commands.choosingSettings}
				configOptionError={controllerCatalogsEnabled ? configOptions.error : undefined}
				onCompact={commands.compact}
				compacting={commands.compacting}
				compactUnavailable={commands.compactUnavailable}
				// An agent that cannot discard history gets no undo control, rather
				// than one that always fails.
				onRollback={can(renderSnapshot, "rollback") ? commands.rollback : undefined}
				onPreviewRollback={commands.previewRollback}
				rollbackPending={commands.rollbackPending}
				rollbackError={commands.rollbackError}
				onOpenFiles={onOpenFiles}
				onOpenFile={onOpenFile}
				onOpenFileDefault={onOpenFileDefault}
				onOpenArtifact={onOpenArtifact}
				onOpenFileAnnotation={onOpenFileAnnotation}
				retryControl={resumeOn ? { ...commands.retryControl, resumeOn, resumeOnPick: resumeOnPickedAgent } : commands.retryControl}
				onEditMessage={commands.editMessage}
				editMessagePending={commands.editMessagePending}
				editMessageError={commands.editMessageError}
				onActivateBranch={commands.activateBranch}
				activateBranchPending={commands.activateBranchPending}
				activateBranchDisabled={commands.activateBranchDisabled}
				activateBranchTarget={commands.activateBranchTarget}
				activateBranchError={commands.activateBranchError}
				skills={composerSkills}
				skillsLoading={skillsLoading}
				filePaths={paths}
				filePathsCaseInsensitive={caseInsensitiveFilePaths}
				filePathsTruncated={truncated}
				filePathsLoading={filePathsLoading}
				composerReferences={composerReferences}
				composerBots={composerBots}
				localEchos={localEchos}
				onStageAttachments={sessionIsActive(session) || commands.resumingAgent ? stageAttachments : undefined}
				onUpdateAttachmentLeases={updateAttachmentLeases}
				onPrepareSend={prepareSend}
				nativeImages={can(renderSnapshot, "images")}
				// Gated on what the daemon advertises, so the control is never drawn for a
				// harness that cannot steer. The refusal check stays as a backstop: it
				// covers the window before the controller reports, and it is the last word
				// afterwards, since the capability is a property of the driver.
				// A message for another agent is not guidance for the running turn, so it queues.
				onSteer={can(renderSnapshot, "steer") && !commands.steerUnsupported && !startupHold && !pendingSwitch
					? (text, attachments, clientMessageId, recoverOnly, _mentions, excerpts) => excerpts?.length
						? commands.steer(text, attachments, clientMessageId, recoverOnly, wireExcerpts(excerpts))
						: commands.steer(text, attachments, clientMessageId, recoverOnly)
					: undefined}
				sendPending={commands.sendPending}
				steerPending={commands.steerPending}
				steerRefusal={commands.steerRefusal}
				onPromoteQueuedTurn={startupHold ? undefined : commands.promoteQueuedTurn}
				steerUnsupported={commands.steerUnsupported}
				onEditQueuedTurn={commands.editQueuedTurn}
				onCancelQueuedTurn={commands.cancelQueuedTurn}
				onReorderQueuedTurns={commands.reorderQueuedTurns}
				promoteQueuedTurnPendingTurnId={commands.promoteQueuedTurnPendingTurnId}
				cancelQueuedTurnPendingTurnId={commands.cancelQueuedTurnPendingTurnId}
				editQueuedTurnPendingTurnId={commands.editQueuedTurnPendingTurnId}
			/>
			</HiddenWorkerReportsContext.Provider>
			</ForkSessionContext.Provider>
		</div>
		</>
	);
});

/** The first wait before reading an accepted switch again, doubling up to the cap. */
const SWITCH_READ_RETRY_MS = 1_000;
const SWITCH_READ_RETRY_MAX_MS = 30_000;
const HOST_REFUSALS = new Set(["BAD_PASSWORD", "HOST_API_INCOMPATIBLE", "DEVICE_REVOKED", "DEVICE_CREDENTIAL_REQUIRED"]);

function whenSessionRecovered(queryClient: QueryClient, held: WorkspaceSession, hostId?: string): Promise<void> {
	const workspacesKey = workspaceQueryKeyForHost(hostId);
	const directKey = ["session", held.id];
	const resumeKey = ["resume-agent", hostId ?? "local", held.id];
	let resumeSettled = false;
	const listed = () => queryClient.getQueryData<WorkspaceSummary[]>(workspacesKey)
		?.flatMap((workspace) => workspace.sessions).find((candidate) => candidate.id === held.id);
	const cached = () => listed() ?? (hostId ? undefined : queryClient.getQueryData<WorkspaceSession>(directKey));
	const gone = () => {
		if (listed()) return false;
		const direct = hostId ? undefined : queryClient.getQueryState(directKey);
		if (apiErrorCode(direct?.error) === "SESSION_NOT_FOUND") return true;
		return queryClient.getQueryState(workspacesKey)?.status === "success" && direct?.data === undefined;
	};
	const refusal = () => {
		const hostError = hostId ? queryClient.getQueryState(workspacesKey)?.error : undefined;
		if (HOST_REFUSALS.has(apiErrorCode(hostError) ?? "")) {
			return new AoError("CHAT_CONTROLLER_NOT_READY", apiErrorMessage(hostError, "The host no longer accepts this computer, so the message was not sent."));
		}
		const session = cached();
		return gone() || (session && session.createdAt !== held.createdAt)
			? new AoError("SESSION_NOT_FOUND", "This chat no longer exists, so the message was not sent.")
			: undefined;
	};
	const recovered = () => {
		const session = cached();
		return Boolean(session) && session?.statusReadiness !== "checking" && queryClient.isMutating({ mutationKey: resumeKey }) === 0 &&
			(resumeSettled || !canResumeAgent(session));
	};
	return new Promise((resolve, reject) => {
		const refusedAtOnce = refusal();
		if (refusedAtOnce) return reject(refusedAtOnce);
		if (recovered()) return resolve();
		const poll = setInterval(() => {
			if (hostId) void queryClient.refetchQueries({ queryKey: workspacesKey, exact: true }, { cancelRefetch: false });
			else if (!listed()) void queryClient.refetchQueries({ queryKey: directKey, exact: true }, { cancelRefetch: false });
		}, 1_000);
		const stop = () => {
			clearInterval(poll);
			stopQueries();
			stopMutations();
		};
		const settle = () => {
			const refused = refusal();
			if (refused) {
				stop();
				return reject(refused);
			}
			const session = cached();
			if (session && session.statusReadiness !== "checking") clearInterval(poll);
			if (!recovered()) return;
			stop();
			resolve();
		};
		const stopQueries = queryClient.getQueryCache().subscribe((event) => {
			if (event.query.queryHash === hashKey(workspacesKey) || event.query.queryHash === hashKey(directKey)) settle();
		});
		const stopMutations = queryClient.getMutationCache().subscribe((event) => {
			if (!event.mutation || hashKey(event.mutation.options.mutationKey ?? []) !== hashKey(resumeKey)) return;
			if (event.mutation.state.status === "success" || event.mutation.state.status === "error") resumeSettled = true;
			settle();
		});
	});
}

function unavailableConversationSnapshot(session: WorkspaceSession): ConversationSnapshot {
	return {
		...startingConversationSnapshot(session.id, session.provider),
		controller: { state: "stopped", error: "Conversation unavailable" },
	};
}

function Centered({ children }: { children: React.ReactNode }) {
	return (
		<div className="flex h-full flex-col items-center justify-center gap-2 bg-background px-6">
			{children}
		</div>
	);
}

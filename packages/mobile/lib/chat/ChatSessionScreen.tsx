import { AoError } from "../../../shared/telemetry/ao-error";
import { deliverableArtifacts } from "../../../shared/artifacts/deliverables";
import { Stack, useIsFocused, useNavigation, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Alert, Keyboard, Platform, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { ApiError, ensureOrchestratorChat, getAgentModels, getAgents, getProject, getSessionReviews, mobileReachablePreviewURL, restoreSession, resumeSessionAgent, triggerSessionReview, type DashboardSession, type OrchestratorLink } from "../api";
import { canRestore } from "../sessionStatus";
import { haptics } from "../haptics";
import { openGitHub } from "../openGitHub";
import { InlineBanner, type InlineBannerProps } from "../InlineBanner";
import { pendingSwitchFor, requestedSwitchModel, switchOffersFast, type PendingAgentSwitch } from "../agentSwitch";
import { useAgentSwitchMenu } from "./useAgentSwitchMenu";
import { prewarmChatAgent } from "./api";
import { mobileDaemonVersion } from "../sentry";
import { useAppSelector, useAppSnapshot } from "../store";
import { useRefreshActions } from "../useRefreshActions";
import {
	mobileAccountMoveQueues,
	mobileInterfaceTransitionIsActive,
	mobileInterfaceTransitionIsBusy,
	mobileInterfaceTransitionIsCancellable,
	mobileInterfaceTransitionRecoveryMessage,
	mobileInterfaceTransitionStoppingSource,
	useInterfaceTransition,
} from "../session/useInterfaceTransition";
import { InterfaceSwitchCard } from "../session/InterfaceSwitchCard";
import { useInterfaceHandoff } from "../session/useInterfaceHandoff";
import type { Theme } from "../theme";
import { Frost, FROST_TAIL, pillFrostStops } from "../frost";
import { headerBackOptions } from "../headerBack";
import { HeaderPill, HeaderPillButton, pillBackOptions } from "../headerPill";
import { stackScreenOptions, SYSTEM_GLASS_HEADER } from "../stackScreenOptions";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { getWorkspacePaths, openSessionShell, forkSession, resolveWorkspacePath } from "./api";
import { useForkOptions } from "./useForkOptions";
import { questionInChat, useOpeningQuestion } from "./orchestratorQuestion";
import { reviewerChoices } from "../reviewerControls";
import { ReviewQuestionContext, reviewUnderWay, type ReviewQuestionActions } from "./reviewQuestion";
import { spawnModelLabel } from "../spawnModel";
import { useWaitsOnAgents } from "./useWaitsOnAgents";
import { requestDockModel } from "./requestDockModel";
import { useConnectorRequests } from "./useConnectorRequests";
import type { ResponseQuoteRequest } from "./responseQuotes";
import { ChatComposer } from "./ChatComposer";
import { useComposerMachineState } from "./useComposerMachineState";
import { useComposerSnapshot } from "./composerSnapshot";
import { useChatPushTiming } from "./chatPushTiming";
import { usePushSettled } from "../usePushSettled";
import { useKeepUnchanged } from "../keepUnchanged";
import { useStableFunctionProps } from "../useStableFunctionProps";
import { FloatingComposerLayout } from "./FloatingComposerLayout";
import { useSwitchPermissionModes } from "./useSwitchPermissionModes";
import { keyboardDragOffset } from "../session/keyboardInset";
import { ChatLinkProvider } from "./ChatMarkdown";
import { ChatTimeline } from "./ChatTimeline";
import { composerOpening } from "./composerOpening";
import { useCardGlide } from "./cardGlide";
import { CardPickerStage } from "./cardPicker";
import { useTimelineRaise } from "./timelineRaise";
import { useFlag } from "./flag";
import { useComposerPadding } from "./useComposerPadding";
import { ProviderSwitchLine } from "./ProviderSwitchMarker";
import { useChatKeyboard } from "./useChatKeyboard";
import { ConversationTitle } from "./ConversationTitle";
import { conversationProjectLabel } from "./conversationHeaderModel";
import { chatSheetRoute, type ChatSheetEntry } from "./chatSheetRegistry";
import { conversationMenuGroups, type CloudConversationMenuAction, type ConversationMenuAction, type ConversationMenuGroup } from "./conversationMenuModel";
import { shouldAutoResume } from "./autoResume";
import { controllerStoppedBanner, errorBanner, reauthBanner, rolledBackBanner, threadBanner, type BannerCopy } from "./conversationBanners";
import { contextReadout } from "./conversationChrome";
import { conversationActionError, conversationActionUnsupported } from "./conversationErrors";
import { providerCatalogLive, turnOptionsLoadFor } from "./turnOptionsCatalog";
import { TURN_SETTINGS_POLL_MS } from "./conversationPoll";
import { useForeground } from "../useForeground";
import { activeTurn, can, queueHeldByFailure, sendWaitsInQueue, type ChatExcerpt, type ChatImage, type ChatResource, type ConversationSnapshot } from "./types";
import { clientMessageId, useMobileConversation } from "./useConversation";
import { useLastVerifiedConfig } from "../useLastVerifiedConfig";
import { SettingUpPage } from "../orchestrator/SettingUpPage";
import { onlyGreetingNote } from "./orchestratorChat";
import { BOT_MENTION_SWITCH_COPY, BOT_MENTION_UPDATE_COPY, mentionedBots, tooOldToMention } from "./botMentions";
import { referenceCandidates } from "./composerReferences";
import { useComposerBots } from "./useComposerBots";
import { useOrchestratorSetup } from "./useOrchestratorSetup";
import { SessionStartupStatus } from "./SessionStartup";
import type { TimelineStartup } from "./ChatTimeline";
import { newestSequence, OPTIMISTIC_SETTLED_MS, type SendAnchor, wakingTurnId } from "./timelineScroll";
import { sessionStartupView, startupVisible } from "../session/sessionStartup";
import { startSerialPoll } from "../session/serialPoll";
import { STARTUP_POLL_MS } from "../session/startupPoll";
import { useStartupSession } from "../session/useStartupSession";
import { useSessionPreview } from "../session/useSessionPreview";
import { useSessionDevice } from "../useSessionDevice";
import { useSessionContentShown } from "../telemetry/useSessionSurface";
import { toolbarIcon } from "../toolbarIcon";
import { useChatViewLease } from "./useChatViewLease";
import { useMarkChatRead } from "./useMarkChatRead";
import { useReadingVisit } from "./newMessages";
import { ScreenActiveContext } from "../screenActivity";
import { useOpenPage } from "../pageNavigation";
import { usePRSummaries } from "../usePRSummaries";
import { reviewRouteForPR } from "../reviewView";
import { pullRequestMenuAction } from "../sessionPullRequests";
import { useSessionPullRequests } from "../useSessionPullRequests";
import { space } from "../tokens";
import { Button, EmptyState } from "../ui";
import { backOr } from "../backNavigation";
import { userFacingError, NOT_PAIRED_ACTION_COPY, RECONNECTING_ACTION_COPY } from "../connectionError";
import { agentAccountOptions } from "../agentAccounts";
import { useAccountMoveRestarting, useChatAccountSwitch } from "./useChatAccountSwitch";
import { useValueFeed } from "../useValueFeed";
import { useStillHere } from "../useStillHere";
import { ARCHIVE_SESSION_CONFIRM } from "../worker-action-model";
import { changedPathCount, fileRoute, filesRoute, FilesNavigationContext, type FilesNavigation } from "../files/navigation";
import { isAbsoluteFileReference, matchBareFile } from "./fileLinks";
import { TurnArtifactsContext, useTurnArtifactSourceFor } from "./TurnArtifacts";
import { useTurnsAgain } from "./turnRetry";
import { TurnRecoveryContext, type TurnRecovery } from "./UsageLimitNotice";
import { usageLimitedTurn } from "./usageLimit";
import { useChangeSummary } from "../files/useChangeSummary";
import { artifactLink, sessionLink } from "./automationMessages";
import { readSession } from "./sessionLookup";
import { rememberChatSkills } from "./rememberedSkills";
import { orchestratorEmptyHeading, orchestratorIdlePlaceholder } from "./orchestratorChatCopy";
import type { MessageSource } from "./messageFinder";
import { MessageActionsContext, useMessageActions, useSwipeToReply } from "./messageActions";
import { OrchestratorChatContext } from "./orchestratorChatContext";
import { useExperiment } from "../experiments/store";
import { isCloudHost } from "../cloud/mapping";
import { ORCHESTRATOR_V2_EXPERIMENT, useOrchestratorPresentation, useShownOrchestratorModes } from "../orchestrator/useOrchestratorPresentation";
import { useWorkerOwners } from "../orchestrator/useWorkerOwners";
import { botBubbleHex } from "../../../shared/orchestrator/bot-look";
import { DeliveryNotice } from "./DeliveryNotice";
import { failedSendBanner } from "./pendingSend";
import { ULTRACODE_HARNESS, withUltracode } from "./ultracode";

type MobileChatSession = DashboardSession | OrchestratorLink;

/** What the card says once a finished switch has waited too long for the route. */
const HANDOFF_STALLED_COPY = "This screen hasn't switched over yet. Retry, or go back and open the session again.";

/** How long the composer's height holds still before the timeline takes it: past its spring. */
const COMPOSER_SETTLE_MS = 120;

/** How long after an unanswered first load the chat reads again, while the app still reaches the machine. */
export const UNANSWERED_LOAD_RETRY_MS = 10_000;

/**
 * What Resume sends with the agent picked after a usage limit (desktop's text). The request
 * that hit the limit is not in it: the daemon puts it in the switch's handoff note, under
 * "Unfinished request", for the turn the switch names (`resumeTurnId`).
 */
const RESUME_ON_PICKED_AGENT_PROMPT = "The previous agent hit its usage limit before it could answer. Carry on with the unfinished request from your handoff note.";

async function dismissKeyboardBeforeSheet(keyboardVisible: boolean): Promise<void> {
	Keyboard.dismiss();
	if (!keyboardVisible) return;
	await new Promise<void>((resolve) => {
		let settled = false;
		let subscription: ReturnType<typeof Keyboard.addListener> | undefined;
		const finish = () => {
			if (settled) return;
			settled = true;
			subscription?.remove();
			clearTimeout(timeout);
			resolve();
		};
		const timeout = setTimeout(finish, 320);
		subscription = Keyboard.addListener("keyboardDidHide", finish);
	});
}

export function ChatSessionScreen({ session: boardSession, justMade = false }: {
	session: MobileChatSession;
	/** Opened from the page that made its orchestrator, still showing its face. */
	justMade?: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const navigation = useNavigation();
	const router = useRouter();
	const openPage = useOpenPage();
	// `config` makes requests and drops on every app switch; `machine` keys what
	// this screen shows and keeps it across one (see viewMachine.ts).
	const getAppState = useAppSnapshot();
	const config = useAppSelector((state) => state.config);
	const machine = useAppSelector((state) => state.machine);
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const connection = useAppSelector((state) => state.connection);
	const unreachable = useAppSelector((state) => state.unreachable);
	const linkHealth = useAppSelector((state) => state.linkHealth);
	// The board's row, with its provisioning facts re-read every second while it starts.
	const session = useStartupSession(config, boardSession);
	// Actions taken while the machine's route is checked again (after a return
	// to the app, or a re-race) wait for it rather than failing.
	// This screen shows the machine's status line, so a read the machine does
	// not answer stays quiet here (see quietUnanswered).
	const boardRow = useAppSelector(
		(state) => {
			const row = state.sessions.find((item) => item.id === session.id);
			return row ? { id: row.id, unread: row.unread, replyAt: row.replyAt } : undefined;
		},
		(a, b) => a?.id === b?.id && a?.unread === b?.unread && a?.replyAt === b?.replyAt,
	);
	const projectName = useAppSelector((state) => conversationProjectLabel(session, state.projects));
	const sessionNamesKey = useAppSelector((state) => state.sessions.map((item) => `${item.id}\u0000${item.displayName ?? ""}`).join("\n"));
	// With the Orchestrator V2 experiment on, a V2 orchestrator's chat reads as its messages, not its working turns.
	const orchestratorOn = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const orchestratorV2 = useShownOrchestratorModes()(currentHostId) === "v2";
	const orchestratorLink = "projectName" in session ? session : undefined;
	// Its own name and face, with the Orchestrator V2 experiment on.
	const presentation = useOrchestratorPresentation(currentHostId, orchestratorLink?.projectName ?? "", orchestratorLink?.identity);
	const orchestratorFace = orchestratorLink && presentation.kind === "orchestrator" ? presentation : undefined;
	// An orchestrator made on V2 owns its folder, named after it: its machine says more under its name.
	const machineName = useAppSelector((state) => state.hostStates?.find((host) => host.hostId === currentHostId)?.name);
	const headerSubtitle = orchestratorFace && machineName && projectName?.trim().toLowerCase() === orchestratorFace.name.trim().toLowerCase() ? machineName : projectName;
	const { scheme } = useThemeState();
	const ownerOf = useWorkerOwners(currentHostId);
	const { name: faceName, look: faceLook, character: faceCharacter } = orchestratorFace ?? {};
	const hasProjectWorkers = useAppSelector((state) => "projectName" in session && state.sessions.some((worker) => worker.projectId === session.projectId));
	const refreshBoard = useCallback(() => getAppState().refresh(), [getAppState]);
	const waitForConnection = useCallback((hostId?: string) => getAppState().waitForConnection(hostId), [getAppState]);
	const readRow = boardRow ?? orchestratorLink;
	const conversation = useMobileConversation(config, machine, session.id, {
		boardReplyAt: readRow?.replyAt,
		waitForConnection,
		quietUnanswered: { machineAnswering: linkHealth === "ok" || linkHealth === "slow" },
	});
	// When the conversation may draw during the push: one in memory mounts its
	// timeline a frame after the push starts, one that arrives mid-slide is held
	// until the slide settles (see `awaitingConversation`), and a page opened
	// under the launch draws at once. See useChatPushTiming.
	const { holdArrivingSnapshot, timelineMounted } = useChatPushTiming(session.id, conversation.snapshot);
	// Whether the page has finished sliding in (see `headerCover`).
	const slidIn = usePushSettled();
	// Opening a hibernated chat wakes it, and only the lease request says when.
	// The catalog is asked for again too if it has none of its own yet: a page
	// cached as ready loads it before the wake, and that load can fail unseen.
	const { refresh: refreshOnView, loadTurnOptions: loadTurnOptionsOnView } = conversation;
	const conversationRetry = useRefreshActions(conversation.refresh, { scope: session.id });
	const onViewing = useCallback(() => {
		void refreshOnView();
		void loadTurnOptionsOnView({ refresh: true, ifMissing: true }).catch(() => {});
	}, [loadTurnOptionsOnView, refreshOnView]);
	// Whether the chat can be seen: on top, or under nothing but a chat sheet.
	const chatViewing = useChatViewLease(config, session.id, onViewing);
	const markChatRead = useCallback((id: string, replyAt: string) => getAppState().setWorkerRead(id, true, replyAt), [getAppState]);
	const conversationShown = Boolean(conversation.snapshot) && !conversation.unavailable;
	useMarkChatRead(chatViewing && conversationShown, readRow && { id: readRow.id, unread: readRow.unread, replyAt: conversation.shownReplyAt }, markChatRead);
	// Plain focus, not the lease's "focused or under chat sheets": every chat
	// sheet is a bottom sheet over the composer, where the MCP note sits.
	const chatFocused = useIsFocused();
	// A load that failed while the desktop was unreachable retries as soon as the
	// board's poll reconnects, which is what the offline state promises.
	// Keyed on a failed load, not a missing one, so the first mount doesn't send a
	// second request alongside the hook's own initial load.
	const loadFailed = !conversation.snapshot && Boolean(conversation.error);
	// The status line's Retry: asks the machine again, then the chat. A machine
	// that is off (shut down, asleep) fails it, and the line stays to say so.
	// The screen stays mounted across chats: moved to another one during the
	// machine check, it does not read the chat Retry was tapped in, whose page
	// would land in the one now shown.
	const shownSessionId = useRef(session.id);
	shownSessionId.current = session.id;
	// The machine check can change the route: read with the refresh current by then.
	const latestRefresh = useRef(conversation.refresh);
	latestRefresh.current = conversation.refresh;
	const { retry: retryMachine, retrying: retryingMachine } = useRefreshActions(async () => {
		const tappedIn = session.id;
		if (currentHostId) await getAppState().refreshHost(currentHostId);
		if (shownSessionId.current !== tappedIn) return;
		await latestRefresh.current();
	}, { scope: session.id });
	const onRetryMachine = useCallback(() => { void retryMachine().catch(() => {}); }, [retryMachine]);
	const refreshConversation = conversation.refresh;
	useEffect(() => {
		if (connection === "open" && loadFailed) void refreshConversation();
	}, [connection, loadFailed, refreshConversation]);
	// A first read can go unanswered while the board still reaches the machine
	// (a slow first page, a stalled body, a blip the poll never saw): no
	// reconnect comes along to retry it, so read again until one lands.
	const loadUnanswered = !conversation.snapshot && conversation.errorUnreachable && !unreachable;
	useEffect(() => {
		if (!loadUnanswered) return;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		const next = () => {
			timer = setTimeout(() => {
				void refreshConversation().catch(() => {}).finally(() => { if (!stopped) next(); });
			}, UNANSWERED_LOAD_RETRY_MS);
		};
		next();
		return () => { stopped = true; clearTimeout(timer); };
	}, [loadUnanswered, refreshConversation]);
	const interfaceSwitch = useInterfaceTransition(config, session.id, refreshBoard);
	const [jumpToSequence, setJumpToSequence] = useState<number>();
	const clearJumpToSequence = useCallback(() => setJumpToSequence(undefined), []);
	// An earlier prompt open in its inline editor takes the keyboard, so the
	// composer steps aside (still mounted, keeping its draft and attachments).
	const [editingMessage, setEditingMessage] = useState(false);
	// Which request the user pushed aside to type instead. It lives here because
	// both the composer and the timeline change shape depending on it.
	const [dismissedRequest, setDismissedRequest] = useState<number>();
	const restoreRequest = useCallback(() => setDismissedRequest(undefined), []);
	const [filePaths, setFilePaths] = useState<string[]>([]);
	const [filePathsTruncated, setFilePathsTruncated] = useState(false);
	// Whether `filePaths` has been read: a bare file name in a reply waits for it.
	const [filePathsLoaded, setFilePathsLoaded] = useState(false);
	const loadFilePaths = useRef<() => void>(() => {});
	const filePathsRequest = useRef<Promise<{ paths: string[]; truncated: boolean }> | null>(null);
	const [openingShell, setOpeningShell] = useState(false);
	const [resuming, setResuming] = useState(false);
	// The message that wakes a stopped orchestrator, by its key.
	const [wakingId, setWakingId] = useState<string | undefined>(undefined);
	const [resumeError, setResumeError] = useState<string | undefined>();
	// Banners closed this visit, by what they report. See conversationBanners.
	const [dismissedBanners, setDismissedBanners] = useState<ReadonlySet<string>>(() => new Set());
	const dismissBanner = useCallback((key: string) => setDismissedBanners((current) => new Set(current).add(key)), []);
	// keyboard-controller's early events, corrected by React Native's when it
	// misses a transition. See useChatKeyboard.
	const chatKeyboard = useChatKeyboard({ underHeader: CLEAR_HEADER, floating: true });
	const headerOverlap = useGlassHeaderOverlap();
	// The machine's status lives in the composer, not over the conversation:
	// hidden while it answers, a shimmer while it reconnects, and Retry once it
	// can't be reached, over the saved transcript. A read it did not answer
	// raises nothing else (see useConversation).
	const machineState = useComposerMachineState(currentHostId ?? undefined);
	// On iOS 26 the banners float under the header, over the list's top, and the
	// list starts below them.
	const [bannersHeight, setBannersHeight] = useState(0);
	const [composerHeight, setComposerHeight] = useState(0);
	// The jump back to the newest message steps aside while the composer is open.
	// The composer's open state, for the jump to the newest message alone (see Flag).
	const composerOpen = useFlag();
	// The composer springs open and closed, and its height changes every frame
	// of that. The timeline takes the height once it settles, rather than
	// re-rendering the conversation for each frame.
	// The conversation is padded for the pill fully open and one line tall;
	// the pill opening and lines typed move it on the UI thread instead
	// (ChatTimeline's `composerGrowth`), so neither waits on React.
	const composerDeficit = useSharedValue(0);
	const composerFieldGrowth = useSharedValue(0);
	const cardGlide = useCardGlide();
	const timelineRaise = useTimelineRaise(composerFieldGrowth, cardGlide, headerOverlap);
	// Whether the composer has worked out `composerDeficit` (ChatComposer's `openDeficitMeasured`).
	const composerMeasured = useSharedValue(false);
	// The composer's height as drawn, lines typed and all: where a drag down the
	// conversation takes hold of the keyboard (`dragOffset`).
	const [composerDrawnHeight, setComposerDrawnHeight] = useState(0);
	// Whether `composerHeight` is a padding to open the conversation with: one
	// remembered from an earlier opening, or settled once the composer worked
	// out its pill. One settled before that is short by the pill's opening. It
	// used to end the conversation's wait all the same, and when the measured
	// padding then landed in the render that revealed the conversation, the list
	// drew one frame short of its end and jumped there (44 pt, in 3 of 24
	// launches into a chat on an iPhone 17 Pro Max, where the timeline mounts
	// before the composer has measured).
	const [composerPadded, setComposerPadded] = useState(false);
	const [composerOpens] = useState(() => composerOpening("chat"));
	// Whether the composer is a request card, read where it lays out (above the card's own state).
	const composerIsCard = useRef(false);
	const settleComposer = useComposerPadding(composerDeficit, composerFieldGrowth, composerMeasured, COMPOSER_SETTLE_MS, (padding, drawn, measured) => {
		setComposerHeight(padding);
		setComposerDrawnHeight(drawn);
		// Settled before the composer worked out its pill, the padding is short: not one to open with, now or later.
		if (!measured) return;
		setComposerPadded(true);
		composerOpens.settledAt(padding);
	});
	const measureComposer = useCallback((event: LayoutChangeEvent) => {
		const height = event.nativeEvent.layout.height;
		const known = composerOpens.laidOut(height, composerIsCard.current);
		if (known !== undefined) {
			setComposerHeight(known);
			setComposerPadded(true);
		}
		settleComposer(event);
	}, [composerOpens, settleComposer]);
	const keyboardVisible = chatKeyboard.keyboardVisible;
	// A drag down the conversation that reaches the composer pulls the keyboard
	// down with the finger; a scroll above it leaves the keyboard open.
	const dragOffset = keyboardDragOffset(composerDrawnHeight, chatKeyboard.restingInset);
	const turnOptionsRequestedFor = useRef<string | undefined>(undefined);
	const terminated = "projectName" in session ? Boolean(session.isTerminal) : Boolean(session.isTerminated);
	// A worker whose spawn failed before it had a workspace is refused on every restore.
	const restorable = "projectName" in session || canRestore(session);
	// Retry, Restore and Shell all need a session the daemon can bring back.
	const recoverable = !terminated || restorable;
	const failedStart = "projectName" in session || session.provisionState !== "failed"
		? undefined
		: session.provisionError || "The session did not finish starting.";
	const interfaceTransitionActive = mobileInterfaceTransitionIsActive(interfaceSwitch.transition);
	// The switch has finished but the route still shows Chat until the board's
	// next poll; the card stays up through that gap instead of showing the
	// stopped controller.
	const handoff = useInterfaceHandoff(interfaceSwitch.transition, "chat");
	const switchingToTerminal = interfaceTransitionActive || handoff.pending;
	const accountMove = interfaceSwitch.transition?.targetAccountId ? interfaceSwitch.transition : undefined;
	const accountMoving = mobileInterfaceTransitionIsActive(accountMove);
	const accountRestarting = useAccountMoveRestarting(accountMove, accountMoving, conversation.refresh);

	// Agent switching, from the model menu's "Other agents" (the new task's
	// menu). As on desktop, a pick only records the agent the next message goes
	// to; the send then switches and sends in one request. Orchestrators switch
	// too, as on desktop, including once their agent has stopped at a usage
	// limit: the daemon wakes it to hand over. Not offered to terminated
	// sessions, which must be restored first.
	const currentHarness = conversation.snapshot?.harness || "";
	const agentSwitchMenu = useAgentSwitchMenu({
		cfg: config,
		current: currentHarness,
		projectId: session.projectId,
		enabled: !terminated && Boolean(currentHarness),
	});
	const [chosenSwitch, setChosenSwitch] = useState<PendingAgentSwitch>();
	const pendingSwitch = pendingSwitchFor(chosenSwitch, currentHarness || undefined);
	// A pick whose agent the chat now runs is done, however the switch's answer went.
	useEffect(() => {
		if (chosenSwitch && chosenSwitch.harness === currentHarness) setChosenSwitch(undefined);
	}, [chosenSwitch, currentHarness]);
	useEffect(() => { setChosenSwitch(undefined); }, [session.id]);
	// The daemon's first-start chat check can take a second; run it now so the send does not wait.
	const pendingHarness = pendingSwitch?.harness;
	useEffect(() => {
		if (config && pendingHarness) void prewarmChatAgent(config, pendingHarness).catch(() => {});
	}, [config, pendingHarness]);
	const agentBusy = sendWaitsInQueue(conversation.snapshot);
	// What the agent picked for a switch runs in (desktop's pendingPermissionModes).
	const pendingPermissionModes = useSwitchPermissionModes(config, pendingSwitch?.harness);
	const agentSwitchSending = conversation.pendingSends.some((item) => item.state === "sending" && Boolean(item.providerSwitch));
	// A failed turn (a usage limit, an outage) holding queued messages is not the
	// agent working: the user needs to move off the agent that failed, as on
	// desktop. A switch already on its way holds the picker until it lands.
	const switchBlocked = (agentBusy && !queueHeldByFailure(conversation.snapshot)) || agentSwitchSending;
	const otherAgents = useMemo(
		() => (agentSwitchMenu ? { ...agentSwitchMenu, pending: pendingSwitch, pendingPermissionModes, disabled: switchBlocked, onPick: setChosenSwitch } : undefined),
		[pendingPermissionModes, agentSwitchMenu, pendingSwitch, switchBlocked],
	);
	const sendConversation = conversation.send;
	const wakesOnSend = Boolean(orchestratorFace) && !terminated;
	const bots = useComposerBots(orchestratorLink?.projectId, Boolean(orchestratorFace) && orchestratorV2 && !isCloudHost(currentHostId));
	// The send under way, for the timeline to show its message and bring it up
	// (ChatTimeline's `sendAnchor`). A plain message or steer shows the moment it
	// is sent, before the daemon has it; one with files or quotes, and a send
	// that will wait in the queue, appear once the conversation has them. A send
	// that fails clears it.
	const [sendAnchor, setSendAnchor] = useState<SendAnchor | undefined>(undefined);
	useEffect(() => { setSendAnchor(undefined); }, [session.id]);
	// The send's own key goes with it, so the timeline knows its message from
	// one another device or agent sends meanwhile.
	// A failed send waiting to be resolved decides the key: the same text resends
	// it under its own (reservePendingSend), and other text is refused, so no
	// early copy is drawn for it.
	const pendingSendsRef = useRef(conversation.pendingSends);
	pendingSendsRef.current = conversation.pendingSends;
	// Whether the send under way closes the keyboard, as the composer reports it
	// just before calling `send` or `steer` (ChatComposer's `onSendStart`).
	const sendClosesKeyboard = useRef(false);
	const noteSendStart = useCallback((closes: boolean) => { sendClosesKeyboard.current = closes; }, []);
	const anchorSend = (kind: "send" | "steer", text?: string, id?: string): SendAnchor | undefined => {
		const current = latestSnapshot.current;
		if (!current) return undefined;
		const turnId = kind === "steer" ? activeTurn(current)?.id : undefined;
		const waiting = pendingSendsRef.current.find((item) => item.state === "failed");
		const resends = waiting && (waiting.kind ?? "send") === kind && waiting.draftText === text && !waiting.hasAttachments;
		const shown = waiting && !resends ? undefined : text;
		const closesKeyboard = sendClosesKeyboard.current;
		sendClosesKeyboard.current = false;
		const anchor = { conversationId: current.conversationId, after: newestSequence(current.items), at: Date.now(), kind, text: shown, turnId, clientMessageId: id ?? (resends && waiting ? waiting.id : clientMessageId()), closesKeyboard };
		setSendAnchor(anchor);
		return anchor;
	};
	// The send returned with the key it was delivered under (a resend of an
	// earlier send keeps that one's). Its message shows until the conversation
	// has it; should the conversation keep it under another key, the early copy
	// stops being drawn a little later rather than staying beside it.
	const settleAnchor = (anchor: SendAnchor | undefined, id: string) => {
		if (!anchor) return;
		setSendAnchor((shown) => shown?.at === anchor.at ? { ...shown, clientMessageId: id } : shown);
		setTimeout(() => setSendAnchor((shown) => shown?.at === anchor.at && shown.text ? { ...shown, text: undefined } : shown), OPTIMISTIC_SETTLED_MS);
	};
	const dropAnchor = (anchor: SendAnchor | undefined) => {
		if (anchor) setSendAnchor((shown) => shown?.at === anchor.at ? undefined : shown);
	};
	// A send carries the picked agent as a switch. A Resume on that agent also names the
	// usage-limited turn and keeps one id per attempt (`resume`).
	const sendThroughPick = useCallback(
		async (text: string, attachments?: ChatImage[], resources?: ChatResource[], excerpts?: ChatExcerpt[], resume?: { turnId?: string; id: string }, typed?: string) => {
			const plain = !attachments?.length && !resources?.length && !excerpts?.length;
			const mentions = mentionedBots(text, bots);
			if (mentions.length && pendingSwitch) throw new AoError("BOT_MENTION_DURING_SWITCH", BOT_MENTION_SWITCH_COPY);
			if (mentions.length && tooOldToMention(mobileDaemonVersion(currentHostId))) throw new AoError("BOT_MENTION_UNSUPPORTED", BOT_MENTION_UPDATE_COPY);
			const anchor = anchorSend("send", plain && !agentBusy ? text : undefined, resume?.id);
			const wakes = wakesOnSend && !accountRestarting && latestSnapshot.current?.controller.state === "stopped";
			if (wakes) {
				setResuming(true);
				setResumeError(undefined);
				setWakingId(anchor?.clientMessageId);
			}
			try {
				if (wakes) {
					if (!config) throw new AoError("MACHINE_RECONNECTING", RECONNECTING_ACTION_COPY);
					await resumeSessionAgent(config, session.id);
				}
				const id = await sendConversation(
					text, attachments, resources, excerpts,
					pendingSwitch ? {
						targetHarness: pendingSwitch.harness,
						model: requestedSwitchModel(pendingSwitch.model),
						// Fast only where the model picked has it, by the catalog as it
						// stands now: the daemon refuses it for any other model.
						fastMode: pendingSwitch.fastMode && switchOffersFast(pendingSwitch, agentSwitchMenu?.fast) ? true : undefined,
						// The mode picked for it; none keeps the chat's (desktop's switchRequest).
						permissionMode: pendingSwitch.approvalMode,
						...(resume?.turnId ? { resumeTurnId: resume.turnId } : {}),
						...(pendingSwitch.harness === ULTRACODE_HARNESS && pendingSwitch.ultracode ? { ultracode: true } : {}),
					} : undefined,
					anchor?.clientMessageId ?? resume?.id,
					typed,
					...(mentions.length ? [mentions] : []),
				);
				settleAnchor(anchor, id);
				if (wakes) setWakingId(id);
				return id;
			} catch (cause) {
				dropAnchor(anchor);
				throw cause;
			} finally {
				if (wakes) setResuming(false);
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[accountRestarting, agentBusy, agentSwitchMenu?.fast, bots, config, currentHostId, pendingSwitch, sendConversation, session.id, wakesOnSend],
	);
	const send = useCallback(
		(text: string, attachments?: ChatImage[], resources?: ChatResource[], excerpts?: ChatExcerpt[], typed?: string) => sendThroughPick(text, attachments, resources, excerpts, undefined, typed),
		[sendThroughPick],
	);
	const steerConversation = conversation.steer;
	const steer = useCallback(async (text: string, typed?: string, orSend?: boolean) => {
		const anchor = anchorSend("steer", text);
		try {
			const id = await steerConversation(text, anchor?.clientMessageId, typed, orSend);
			settleAnchor(anchor, id);
			return id;
		} catch (cause) {
			dropAnchor(anchor);
			throw cause;
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [steerConversation]);
	// A new agent brings its own models and options: reload them uncached, so
	// the outgoing agent's never stay in the menu (desktop's
	// useAgentSwitchProviderCatalogs).
	const loadTurnOptionsNow = conversation.loadTurnOptions;
	const snapshotHarness = conversation.snapshot?.harness;
	const harnessSeen = useRef<{ sessionId: string; harness: string } | undefined>(undefined);
	useEffect(() => {
		if (!snapshotHarness) return;
		const previous = harnessSeen.current;
		harnessSeen.current = { sessionId: session.id, harness: snapshotHarness };
		if (previous?.sessionId === session.id && previous.harness !== snapshotHarness) void loadTurnOptionsNow({ refresh: true }).catch(() => {});
	}, [loadTurnOptionsNow, session.id, snapshotHarness]);
	// The card covers the conversation only once the Chat controller starts
	// stopping. Until then (`draining` lasts as long as the agent's turn) the
	// conversation stays readable behind a banner, dismissed requests included.
	// An account move comes back to this same chat, so the conversation stays up through it.
	const switchCardShown = (mobileInterfaceTransitionStoppingSource(interfaceSwitch.transition) &&
		(!accountMove || Boolean(mobileInterfaceTransitionRecoveryMessage(accountMove)))) || handoff.pending;
	// Opening the session is timed until its messages are drawn and not covered by the switch card.
	useSessionContentShown(Boolean(conversation.snapshot) && !holdArrivingSnapshot && timelineMounted && !conversation.unavailable && !switchCardShown);
	// The usage sheet follows the conversation while it is up: the numbers move
	// with every turn.
	const latestSnapshot = useRef<ConversationSnapshot | undefined>(conversation.snapshot);
	const snapshotListeners = useRef(new Set<(snapshot: ConversationSnapshot) => void>());
	useLayoutEffect(() => {
		latestSnapshot.current = conversation.snapshot;
		const snapshot = conversation.snapshot;
		if (snapshot) snapshotListeners.current.forEach((listener) => listener(snapshot));
	}, [conversation.snapshot]);
	const subscribeSnapshot = useCallback((listener: (snapshot: ConversationSnapshot) => void) => {
		snapshotListeners.current.add(listener);
		if (latestSnapshot.current) listener(latestSnapshot.current);
		return () => { snapshotListeners.current.delete(listener); };
	}, []);
	const interfaceTransitionNotice =
		!interfaceTransitionActive &&
		!interfaceSwitch.transition?.noticeAcknowledgedAt &&
		(interfaceSwitch.transition?.phase === "failed" ||
			interfaceSwitch.transition?.phase === "recovery_required")
			? interfaceSwitch.transition
			: undefined;
	const interfaceTransitionRecovered =
		interfaceTransitionNotice?.phase === "recovery_required" &&
		interfaceTransitionNotice.errorCode === "DAEMON_RESTARTED";
	const interfaceTransitionNoticeText =
		interfaceTransitionNotice?.errorDetail ||
		(interfaceTransitionRecovered
			? "Orchestrator restored the session in its last committed interface."
			: interfaceTransitionNotice?.phase === "recovery_required"
				? "The interface switch needs recovery before more work is sent."
				: interfaceTransitionNotice?.targetAccountId
					? "The switch failed. The agent stays on its previous account."
					: "The interface switch failed; the current interface remains available.");
	const turnActive = Boolean(
		conversation.snapshot?.turns.some((turn) => turn.state === "running" || turn.state === "queued"),
	);
	const turnWaiting = Boolean(
		conversation.snapshot?.items.some(
			(item) =>
				item.kind === "activity" &&
				(item.activityKind === "approval" || item.activityKind === "user_input") &&
				item.status === "pending",
		),
	);

	// Loaded again when the provider comes up: a chat opened while hibernated or
	// connecting has no catalog to give, and the composer would otherwise keep the
	// empty one until the screen was reopened. A page saved on the phone says
	// nothing of the provider now (savedPageView shows a busy one as ready), so the
	// load waits for the live read: one made from it was never asked again.
	const providerLive = conversation.snapshot && !conversation.saved ? providerCatalogLive(conversation.snapshot) : undefined;
	// A permission mode, model or effort changed elsewhere (the desktop, the API,
	// the agent) reaches an open chat: read again while it is on screen, the app
	// is in front and the agent is up, at once on each return.
	const foreground = useForeground();
	const visit = useReadingVisit(orchestratorFace && conversation.snapshot?.conversationId, chatViewing && foreground, conversation.snapshot?.latestSequence);
	const syncSettings = chatFocused && foreground && providerLive === true;
	const { syncTurnSettings } = conversation;
	useEffect(() => {
		if (!syncSettings) return;
		syncTurnSettings();
		const timer = setInterval(syncTurnSettings, TURN_SETTINGS_POLL_MS);
		return () => clearInterval(timer);
	}, [syncSettings, syncTurnSettings]);
	useEffect(() => {
		const load = turnOptionsLoadFor(turnOptionsRequestedFor.current, session.id, providerLive);
		if (!load) return;
		turnOptionsRequestedFor.current = load.key;
		void conversation.loadTurnOptions(load.refresh ? { refresh: true } : undefined).catch(() => {});
	}, [conversation.loadTurnOptions, providerLive, session.id]);

	const sessionName = sessionTitle(session);
	// Codex-style: every surface that shows the agent changed files can open them.
	// A file action placed by the daemon lands only if it is still the latest one
	// and the reader is still on this chat: a newer tap, or leaving, drops it.
	const fileOpenRequest = useRef(0);
	const fileOpenStillHere = useStillHere(`${currentHostId ?? ""}|${session.id}`, () => navigation.isFocused?.() !== false);
	const filesNavigation = useMemo<FilesNavigation>(() => ({
		openChanges: () => {
			fileOpenRequest.current++;
			router.push(filesRoute(session.id, currentHostId, sessionName));
		},
		openFile: (path, previousPath, line) => {
			const request = ++fileOpenRequest.current;
			// Agents also cite absolute paths (`/…/worktree/src/a.ts:12`): the
			// daemon places those, in the worktree or among the session's artifacts.
			if (!config || !isAbsoluteFileReference(path)) {
				router.push(fileRoute(session.id, path, currentHostId, previousPath, line));
				return;
			}
			const here = fileOpenStillHere();
			const current = () => request === fileOpenRequest.current && here();
			void resolveWorkspacePath(config, session.id, path).then((resolved) => {
				if (!current()) return;
				if (resolved.kind === "workspace" && resolved.path) router.push(fileRoute(session.id, resolved.path, currentHostId, previousPath, line));
				else if (resolved.kind === "artifact" && resolved.path) router.push({ pathname: "/artifact/[sessionId]", params: { sessionId: session.id, path: resolved.path, hostId: currentHostId } });
				else Alert.alert("Outside this session", `${path} isn't in this session's worktree.`);
			}, () => {
				if (current()) router.push(fileRoute(session.id, path, currentHostId, previousPath, line));
			});
		},
		bareFile: (name) => filePathsLoaded ? matchBareFile(name, filePaths, !filePathsTruncated) : undefined,
		// One list answers every bare name, so any name loads all of it once.
		wantBareFile: () => loadFilePaths.current(),
	}), [config, currentHostId, fileOpenStillHere, filePaths, filePathsLoaded, filePathsTruncated, router, session.id, sessionName]);
	// The artifacts a turn made, drawn as cards under its reply.
	const turnArtifacts = useTurnArtifactSourceFor(session.id, conversation.snapshot?.turns, currentHostId);
	// Re-read git's totals when a turn reports edits, not on a timer.
	const lastTurn = conversation.snapshot?.turns.at(-1);
	const changeSignal = `${changedPathCount(conversation.snapshot?.turns)}:${lastTurn?.id ?? ""}:${lastTurn?.state ?? ""}:${lastTurn?.diff?.files.length ?? 0}`;
	const changeSummary = useChangeSummary(config, machine, conversation.snapshot ? session.id : "", changeSignal);
	// Desktop derives one name from the session (useWorkspaceQuery: displayName ??
	// issueId ?? id) and its chat header prefers it over the conversation's own
	// title (ChatWorkspace: sessionTitle || session.title || snapshot.title). This
	// had that precedence inverted, so renaming from the board changed the row but
	// left this header on the agent's auto-generated conversation title.
	const title = orchestratorFace?.name || sessionName || conversation.snapshot?.title || session.id;
	const headerHarness = conversation.snapshot?.harness || session.harness || "Agent";
	// What this chat's agent offers on "/", kept for the New task page's list
	// (see rememberedSkills), so a task started next lists the same skills.
	const skillsHarness = conversation.snapshot?.harness || session.harness || undefined;
	useEffect(() => {
		rememberChatSkills(currentHostId ?? undefined, skillsHarness, session.projectId || undefined, conversation.skills);
	}, [conversation.skills, currentHostId, session.projectId, skillsHarness]);
	const controllerState = conversation.snapshot?.controller.state;
	const headerState = accountRestarting && controllerState ? restartingAgentState(controllerState) : controllerState;
	// Every PR the worker raised, as a chip over the composer: one opens its
	// review, several open a list of them. An orchestrator has none.
	const workerSession = "projectName" in session ? undefined : session;
	// A worker a V2 orchestrator started names it under the title, which goes back to its chat.
	const workerOwner = workerSession ? ownerOf(workerSession) : undefined;
	const ownerSessionId = workerOwner ? workerSession?.parentSessionId : undefined;
	const headerOwner = useMemo(() => (workerOwner && ownerSessionId ? {
		name: workerOwner.name,
		look: workerOwner.look,
		onOpen: () => router.push({ pathname: "/session/[id]", params: { id: ownerSessionId, projectId: session.projectId, hostId: currentHostId ?? undefined } }),
	} : undefined), [currentHostId, ownerSessionId, router, session.projectId, workerOwner]);
	const hasPullRequests = Boolean(workerSession && (workerSession.prs?.length || workerSession.pr));
	// The ⋯ menu's "Pull requests" asks the composer for the list by bumping this.
	const [pullRequestListRequest, setPullRequestListRequest] = useState(0);
	// Session fork: offered when the daemon supports it.
	const forkOptions = useForkOptions(chatFocused && foreground && conversation.snapshot ? config : null, session.id, conversation.snapshot?.turns.length ?? 0, conversation.snapshot?.turns.at(-1)?.state);
	const forkTurn = useCallback(async (turnId: string) => {
		if (!config) return;
		const fork = await forkSession(config, session.id, turnId, clientMessageId());
		router.push({ pathname: "/session/[id]", params: { id: fork.sessionId, projectId: session.projectId, hostId: config.hostId } });
	}, [config, router, session.id, session.projectId]);
	// Fetched only over the live connection; read through the last verified one
	// too, so the card stays put while an app switch has the connection down.
	const reviewSummaries = usePRSummaries(config && hasPullRequests ? [{ config, sessionId: session.id }] : []);
	const summaryConfig = useLastVerifiedConfig(config, machine);
	const pullRequests = useSessionPullRequests(workerSession, (number) => summaryConfig ? reviewSummaries.summaryFor(summaryConfig, session.id, number) : undefined, currentHostId);

	// The blocking request. It takes the composer's place until it is answered.
	// Computed here rather than at render because the back-swipe below is a hook
	// and cannot sit after this screen's early returns.
	// Kept by identity while its data is the same, so the composer (which shows
	// it) is not re-rendered by every snapshot.
	const chatQuestion = questionInChat(conversation.snapshot, Boolean(orchestratorFace));
	const openAtQuestion = useOpeningQuestion(JSON.stringify([machine, session.id]), orchestratorFace ? conversation.snapshot : undefined, conversation.fresh);
	const reviewQuestion = useMemo<ReviewQuestionActions | undefined>(() => config && currentHostId ? {
		hostId: currentHostId,
		projectConfig: async (projectId) => (await getProject(config, projectId))?.config ?? {},
		modelName: async (projectId, harness, model) => spawnModelLabel(harness, (await getAgentModels(config, harness, projectId)).models ?? [], model),
		reviewers: async () => reviewerChoices(await getAgents(config)),
		models: (projectId, harness, signal) => getAgentModels(config, harness, projectId, signal),
		start: async (pr, reviewer) => {
			await triggerSessionReview(config, pr.sessionId, { ...reviewer, prUrl: pr.url, rejectReviewedHead: true }).catch(async (cause: unknown) => {
				// One started elsewhere is the review that was asked for.
				const reviews = cause instanceof ApiError && cause.code === "REVIEW_ALREADY_RUNNING" ? await getSessionReviews(config, pr.sessionId).catch(() => undefined) : undefined;
				if (!reviews || !reviewUnderWay(reviews.runs, pr)) throw cause;
			});
		},
	} : undefined, [config, currentHostId]);
	const request = useKeepUnchanged(requestDockModel(conversation.snapshot, {
		inputInChat: Boolean(chatQuestion),
		approval: conversation.pendingActions.includes("approval"),
		input: conversation.pendingActions.includes("input"),
	}));
	const requestDismissed = request ? dismissedRequest === request.sequence : false;
	// The timeline collapses a request the card is answering to a record of what
	// was asked — one live set of controls, never two.
	const answeredBelow = request && !requestDismissed && request.canAnswerInline ? request.sequence : undefined;
	// On iOS a left-to-right swipe is the screen's back gesture, and it beat the
	// card's own swipe — you got the board instead of the previous question. The
	// whole horizontal axis goes to the card while it is up; the header's back
	// button still leaves the session, and the card's ✕ still returns the
	// composer, so nothing becomes unreachable.
	const cardShowing = Boolean(request && !requestDismissed);
	const connectors = useConnectorRequests({
		config,
		hostId: currentHostId,
		sessionId: session.id,
		snapshot: conversation.snapshot,
		active: chatFocused && foreground,
		agentBusy,
		send: async (text, id) => {
			const sent = await sendThroughPick(text, undefined, undefined, undefined, { id });
			await conversation.acknowledgeSend(sent);
		},
		deliveredId: conversation.completedRetry?.id,
		messageId: clientMessageId,
	});
	const connectorShowing = Boolean(connectors.model && !connectors.dismissed && !cardShowing);
	const connectorModel = connectorShowing ? connectors.model : null;
	const connector = useMemo(() => connectorModel ? { model: connectorModel, actions: connectors.actions, onDismiss: connectors.dismiss } : undefined, [connectorModel, connectors.actions, connectors.dismiss]);
	const dismissConnector = connectors.dismiss;
	const hiddenConnector = connectors.dismissed ? connectors.model : null;
	const connectorRestore = useMemo(() => hiddenConnector ? {
		title: hiddenConnector.kind === "request" ? "Connector request" : hiddenConnector.kind === "signIn" ? `Sign in to ${hiddenConnector.name}` : `${hiddenConnector.name} is ready`,
		onRestore: connectors.restore,
	} : undefined, [hiddenConnector, connectors.restore]);
	useLayoutEffect(() => {
		composerIsCard.current = cardShowing || connectorShowing;
		navigation.setOptions({ gestureEnabled: !cardShowing });
	}, [cardShowing, connectorShowing, navigation]);
	// Android's title pill leads with the way back (see `HeaderPill`).
	const goBack = useCallback(() => backOr(router), [router]);
	const faceWorking = Boolean(orchestratorFace) && chatFocused && headerState === "busy" && !request && !chatQuestion;
	useLayoutEffect(() => {
		navigation.setOptions({
			headerTitle: () => {
				const heading = (
					<ConversationTitle
						title={title}
						subtitle={headerSubtitle}
						harness={headerHarness}
						state={headerState}
						face={orchestratorFace?.look}
						working={faceWorking}
						owner={headerOwner}
					/>
				);
				return PILL_HEADER ? <HeaderPill onBack={goBack}>{heading}</HeaderPill> : heading;
			},
		});
	}, [faceWorking, goBack, headerHarness, headerOwner, headerState, headerSubtitle, navigation, orchestratorFace?.look, title, t]);
	// The route keeps its options when it swaps this screen for the terminal,
	// which sets only `title`. A `headerTitle` left here outranks it, so the bar
	// stayed on this screen's last state: the Chat controller the switch stopped,
	// read as "Stopped" while the session sat idle (#8283).
	useLayoutEffect(() => () => navigation.setOptions({ headerTitle: undefined }), [navigation]);
	// The conversation scrolls up under a clear bar. iOS 27's is the system's
	// glass, which blurs it beneath the title, as Settings and the board do; the
	// edge effect is the system's own: setting `scrollEdgeEffects` from here
	// turned it off. Android's bar floats its back button, title and actions on
	// pills of their own (see `headerPill`) over a light frost of the page's
	// colour (see `pillFrostStops`). Every other iOS keeps the stack's own
	// bar (see `CLEAR_HEADER`). The route also holds terminal sessions, so the
	// stack's own bar comes back when this screen goes.
	useLayoutEffect(() => {
		if (!CLEAR_HEADER) return;
		navigation.setOptions({ headerTransparent: true, headerStyle: SYSTEM_GLASS_HEADER ? undefined : { backgroundColor: "transparent" }, ...(PILL_HEADER ? pillBackOptions() : null) });
		return () => navigation.setOptions({ headerTransparent: false, headerStyle: stackScreenOptions(t).headerStyle, ...(PILL_HEADER ? { headerBackVisible: undefined, headerLeft: undefined, ...headerBackOptions() } : null) });
	}, [navigation, t]);

	// Remounts the composer only for a different conversation, never because the
	// connection dropped: that discarded the field and any attachments mid-pick.
	const composerKey = JSON.stringify([machine, session.id]);
	const [quoteRequest, setQuoteRequest] = useState<ResponseQuoteRequest>();
	const quoteSequence = useRef(0);
	const addResponseToChat = useCallback((text: string, source?: ResponseQuoteRequest["source"]) => {
		if (!text.length || !source) return;
		setDismissedRequest(request?.sequence);
		dismissConnector();
		setQuoteRequest({ id: `${Date.now()}-${++quoteSequence.current}`, text, source, composerKey });
	}, [composerKey, dismissConnector, request?.sequence]);
	const canAnswer = Boolean(orchestratorFace && conversation.snapshot?.supportsExcerpts && !conversation.saved && !terminated && !failedStart && !interfaceTransitionActive);
	const reactTo = useCallback(async (emoji: string, excerpt: ChatExcerpt) => {
		try {
			if (wakesOnSend && !accountRestarting && latestSnapshot.current?.controller.state === "stopped") {
				if (!config) throw new Error(RECONNECTING_ACTION_COPY);
				await resumeSessionAgent(config, session.id);
			}
			await conversation.react(emoji, excerpt);
		} catch (cause) {
			Alert.alert("Couldn't react", conversationActionError(cause));
			throw cause;
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [accountRestarting, config, conversation.react, session.id, wakesOnSend]);
	const replyTo = useCallback(({ text, ...source }: ChatExcerpt) => addResponseToChat(text, source), [addResponseToChat]);
	const messageActions = useMessageActions({ on: Boolean(orchestratorFace), items: conversation.snapshot?.items, storageKey: composerKey, newId: clientMessageId, onReact: canAnswer ? reactTo : undefined, onReply: canAnswer ? replyTo : undefined });
	useSwipeToReply(canAnswer);
	const showMessage = useCallback((source: MessageSource) => messageActions?.finder.show?.(source), [messageActions?.finder]);
	const quoteHandled = useCallback((id: string) => setQuoteRequest((current) => current?.id === id ? undefined : current), []);

	const loadWorkspaceFiles = useCallback(async () => {
		if (!config || !conversation.snapshot) return { paths: filePaths, truncated: filePathsTruncated };
		if (filePathsRequest.current) return filePathsRequest.current;
		const request = getWorkspacePaths(config, session.id)
			.then((result) => {
				// The same list keeps its identity: a new one draws the whole conversation again.
				setFilePaths((current) => samePaths(current, result.paths) ? current : result.paths);
				setFilePathsTruncated(result.truncated);
				setFilePathsLoaded(true);
				return result;
			})
			.catch(() => ({ paths: filePaths, truncated: filePathsTruncated }))
			.finally(() => { filePathsRequest.current = null; });
		filePathsRequest.current = request;
		return request;
	}, [config, conversation.snapshot, filePaths, filePathsTruncated, session.id]);
	loadFilePaths.current = () => { void loadWorkspaceFiles(); };
	const composerReferences = useCallback(
		() => referenceCandidates(getAppState(), { id: session.id, projectId: session.projectId }, orchestratorV2 ? "v2" : "v1"),
		[getAppState, orchestratorV2, session.id, session.projectId],
	);

	const openShell = useCallback(async () => {
		if (!config || openingShell) return;
		setOpeningShell(true);
		try {
			const shell = await openSessionShell(config, session.id, session.projectId);
			router.push({ pathname: "/shell/[handleId]", params: { handleId: shell.handleId, projectId: session.projectId, sessionId: session.id, title: shell.title, hostId: config.hostId } });
		} catch (cause) {
			Alert.alert("Couldn't open shell", userFacingError(cause));
		} finally { setOpeningShell(false); }
	}, [config, openingShell, router, session.id, session.projectId]);

	// Links open in-app, like the desktop Browser inspector. A localhost link from
	// the agent's machine is mapped onto the AO host first (the phone's own
	// localhost is never the dev server the agent named); openGitHub then applies
	// the package's rule for a web page - GitHub app when it has a screen for it,
	// the in-app browser otherwise.
	// An `ao://sessions/…` link opens that session's chat on this conversation's machine.
	const openLink = useCallback((url: string) => {
		const target = sessionLink(url);
		if (target) {
			router.push({ pathname: "/session/[id]", params: { id: target.sessionId, projectId: target.projectId, hostId: currentHostId } });
			return;
		}
		const artifact = artifactLink(url);
		if (artifact) {
			router.push({ pathname: "/artifact/[sessionId]", params: { sessionId: artifact.sessionId, path: artifact.path, hostId: currentHostId } });
			return;
		}
		void openGitHub(mobileReachablePreviewURL(url, config?.host ?? "")?.href ?? url);
	}, [config?.host, currentHostId, router]);
	// A session the board leaves out (archived, say) is read once for its name.
	const [readSessionNames, setReadSessionNames] = useState<Readonly<Record<string, string>>>({});
	const nameOfSession = useCallback(
		(sessionId: string) => getAppState().sessions.find((candidate) => candidate.id === sessionId)?.displayName || readSessionNames[sessionId] || undefined,
		// eslint-disable-next-line react-hooks/exhaustive-deps -- sessionNamesKey changes whenever any session's displayName changes
		[getAppState, readSessionNames, sessionNamesKey],
	);
	const wantSessionName = useCallback((sessionId: string) => {
		if (!config) return;
		void readSession(config, sessionId).then((read) => {
			const name = read?.displayName;
			if (name) setReadSessionNames((current) => current[sessionId] === name ? current : { ...current, [sessionId]: name });
		});
	}, [config]);

	const resume = useCallback(async (quiet = false) => {
		if (resuming) return;
		setResuming(true);
		setResumeError(undefined);
		try {
			if (!config) throw new Error(machine ? RECONNECTING_ACTION_COPY : NOT_PAIRED_ACTION_COPY);
			if (terminated) await restoreSession(config, session.id);
			else await resumeSessionAgent(config, session.id);
			await refreshBoard();
			await conversation.refresh();
		} catch (cause) {
			// An automatic attempt has no alert; the stopped banner carries the reason.
			if (quiet) setResumeError(userFacingError(cause));
			else Alert.alert("Couldn't resume the agent", userFacingError(cause));
		} finally { setResuming(false); }
	}, [config, conversation.refresh, machine, refreshBoard, resuming, session.id, terminated]);

	const startupView = useMemo(
		() => ("projectName" in session ? undefined : sessionStartupView(session, conversation.snapshot)),
		[conversation.snapshot, session],
	);
	const startupShown = startupVisible(startupView, conversation.snapshot);
	const settingUp = useOrchestratorSetup(conversation.snapshot, { orchestrator: Boolean(orchestratorFace), starting: startupShown, failed: terminated || Boolean(failedStart || startupView?.failed), justMade });
	// A machine marks where its orchestrator's V2 stretch starts when asked for its chat, as the desktop asks on every open.
	const linked = linkHealth === "ok" || linkHealth === "slow";
	const markable = orchestratorFace && orchestratorV2 && !justMade && !terminated && linked && !isCloudHost(currentHostId) ? orchestratorLink?.projectId : undefined;
	const marked = useRef("");
	useEffect(() => {
		if (!config || !markable || marked.current === session.id) return;
		marked.current = session.id;
		ensureOrchestratorChat(config, markable).catch(() => { marked.current = ""; });
	}, [config, markable, session.id]);
	const waitsOnAgents = useWaitsOnAgents(orchestratorFace && orchestratorLink, conversation.snapshot);
	const orchestratorChat = useMemo(() => ({
		on: orchestratorOn,
		v2: Boolean(orchestratorLink) && orchestratorV2,
		tint: faceLook ? botBubbleHex(faceLook, scheme) : undefined,
		face: faceName !== undefined && faceLook && faceCharacter ? { name: faceName, look: faceLook, character: faceCharacter } : undefined,
		hadOrchestrator: orchestratorOn && !orchestratorV2 && Boolean(orchestratorLink?.identity),
		settingUp,
		waitsOnAgents,
		lookOf: (projectId: string) => bots?.find((bot) => bot.projectId === projectId)?.look,
	}), [orchestratorLink, orchestratorOn, orchestratorV2, faceName, faceLook, faceCharacter, scheme, settingUp, waitsOnAgents, bots]);
	// The composer's view of the conversation: unchanged while a reply streams,
	// so the composer does not re-render with every word (see composerSnapshot).
	const sentTurnId = startupView?.openingTurnId ?? wakingTurnId(conversation.snapshot, wakingId);
	const composerSnapshot = useComposerSnapshot(conversation.snapshot, sentTurnId);
	const composerView = useMemo(() => composerSnapshot && accountRestarting ? restartingAgentView(composerSnapshot) : composerSnapshot, [accountRestarting, composerSnapshot]);
	const composerChanges = useMemo(
		() => changeSummary?.files ? { ...changeSummary, onOpen: filesNavigation.openChanges } : undefined,
		[changeSummary, filesNavigation.openChanges],
	);
	// The agent coming up is not a conversation event, so over the direct link
	// nothing tells the screen. With an opening brief the turn's own events cover
	// it; a promptless start stayed on "Connecting to the agent…". Once
	// provisioning settles, re-read the conversation until it reports the agent
	// connected, so one failed read cannot leave the screen waiting.
	const provisionState = "projectName" in session ? undefined : session.provisionState;
	const previousProvisionState = useRef(provisionState);
	const [awaitingAgent, setAwaitingAgent] = useState(false);
	useEffect(() => {
		const before = previousProvisionState.current;
		previousProvisionState.current = provisionState;
		if (before === "provisioning" && provisionState === "ready") setAwaitingAgent(true);
	}, [provisionState]);
	const agentConnecting = conversation.snapshot?.controller.state === "connecting";
	const hasSnapshot = Boolean(conversation.snapshot);
	useEffect(() => {
		if (!awaitingAgent) return;
		if (hasSnapshot && !agentConnecting) {
			setAwaitingAgent(false);
			return;
		}
		// One read at a time: the refresh keeps only its newest request, so a
		// fixed interval faster than the link discards every response.
		return startSerialPoll(refreshConversation, STARTUP_POLL_MS);
	}, [agentConnecting, awaitingAgent, hasSnapshot, refreshConversation]);
	const retryStart = useCallback(() => void resume(), [resume]);
	const timelineStartup = useMemo<TimelineStartup | undefined>(
		() => (startupView ? { view: startupView, visible: startupShown, onRetry: recoverable ? retryStart : undefined, retrying: resuming } : undefined),
		[recoverable, resuming, retryStart, startupShown, startupView],
	);

	// The daemon leaves agents stopped after a restart; opening the session here
	// starts them, as the desktop does. One attempt per opening: a failure or a
	// later exit stays stopped behind the Resume banner, which shows the reason.
	const autoResumeTried = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (autoResumeTried.current === session.id) return;
		if (!shouldAutoResume(session, terminated, Boolean(config))) return;
		autoResumeTried.current = session.id;
		void resume(true);
	}, [config, resume, session, terminated]);

	const startInterfaceSwitch = useCallback(
		async (policy: "drain" | "interrupt") => {
			try {
				await interfaceSwitch.start("tui", policy);
			} catch (cause) {
				Alert.alert("Couldn't switch interface", userFacingError(cause));
			}
		},
		[interfaceSwitch],
	);

	// A turn in flight is finished or stopped first, as the person chooses.
	const requestInterfaceSwitch = useCallback(() => {
		if (!turnActive) {
			void startInterfaceSwitch("drain");
			return;
		}
		Alert.alert(
			"Switch to Terminal UI?",
			turnWaiting
				? "This turn is waiting for your input. Finish waits for your answer; stop cancels it and switches now."
				: "Keep the same Orchestrator session, worktree, and native agent conversation.",
			[
				{ text: "Keep Chat", style: "cancel" },
				{ text: "Finish, then switch", onPress: () => void startInterfaceSwitch("drain") },
				{ text: "Stop and switch", style: "destructive", onPress: () => void startInterfaceSwitch("interrupt") },
			],
		);
	}, [startInterfaceSwitch, turnActive, turnWaiting]);

	// Chat sheets take the keyboard's place rather than opening under it.
	const presentSheet = useCallback(async (entry: ChatSheetEntry) => {
		await dismissKeyboardBeforeSheet(keyboardVisible);
		router.push(chatSheetRoute(entry));
	}, [keyboardVisible, router]);
	const openUsage = useCallback(() => {
		const snapshot = latestSnapshot.current;
		if (snapshot) void presentSheet({ kind: "conversation-usage", sessionTitle: sessionName, snapshot, subscribeSnapshot });
	}, [presentSheet, sessionName, subscribeSnapshot]);

	// What the menu shows, as plain values: the conversation streams, and the menu
	// is rebuilt only when one of these changes, not on every event.
	const menuSnapshot = conversation.snapshot;
	const isOrchestrator = "projectName" in session;
	const menuReady = Boolean(menuSnapshot);
	// The daemon refuses to rename the project orchestrator.
	const menuCanCompact = Boolean(menuSnapshot && can(menuSnapshot, "compaction")) && !conversationActionUnsupported("compact", conversation.actionCodes.compact);
	// The ring on Compact: how much of the context window the conversation fills.
	const menuContextPercent = contextReadout(menuSnapshot?.usage)?.percent;
	const menuPinned = "projectName" in session ? false : Boolean(session.isPinned);
	const menuCompacting = conversation.pendingActions.includes("compact");
	const menuArtifactCount = "projectName" in session ? undefined : deliverableArtifacts(session.artifacts ?? []).length;
	const menuHasPullRequest = !("projectName" in session) && Boolean(session.prs?.length || session.pr);
	const previewReady = useSessionPreview(config, session.id, chatViewing);
	// Only a local worker can hold a simulator or emulator.
	const menuDeviceName = useSessionDevice("projectName" in session ? undefined : config, session.id, chatViewing)?.device.name;
	// Offered only where the agent can carry the conversation on in Terminal UI.
	const menuCanSwitch = Boolean(interfaceSwitch.status?.supported);
	const menuSwitching = interfaceSwitch.starting || switchingToTerminal;
	const accountSwitch = useChatAccountSwitch({
		cfg: config,
		sessionId: session.id,
		harness: headerHarness,
		terminated,
		move: accountMove,
		moving: accountMoving,
		turnActive,
		turnWaiting,
		messagesQueued: Boolean(conversation.snapshot?.turns.some((turn) => turn.state === "queued")),
		adopt: interfaceSwitch.adopt,
		refresh: interfaceSwitch.refresh,
	});
	const stillHere = useStillHere(`${currentHostId ?? ""}|${session.id}|${config ? JSON.stringify(config) : ""}`, () => navigation.isFocused?.() !== false);
	const accountNameOf = accountSwitch.nameOf;
	const menuAccountName = accountSwitch.name;
	const menuAccountCanMove = accountSwitch.canMove;
	const accountSwitching = Boolean(accountSwitch.switching);
	// Another agent picked for the next message cannot be switched to until this move is done.
	const accountMoveQueues = mobileAccountMoveQueues(accountMove) && !pendingSwitch;
	// The account sheet follows the accounts while it is up (see `AccountPickerEntry`).
	const accountPicker = useMemo(() => ({ options: agentAccountOptions(accountSwitch.accounts, accountSwitch.current), selected: accountSwitch.current ?? "" }), [accountSwitch.accounts, accountSwitch.current]);
	const subscribeAccountPicker = useValueFeed(accountPicker);
	const limitedTurnId = useMemo(() => conversation.snapshot ? usageLimitedTurn(conversation.snapshot)?.id : undefined, [conversation.snapshot]);
	const { retryTurn, continueTurn, setTurnAutoResume, acknowledgeSend, retrySend, pendingSends } = conversation;
	// With another agent picked, Resume moves the chat to it, as on desktop: a plain message
	// sent with the switch, which names the limited turn so the daemon hands that request
	// over in its note. Not a retry, which would replay it on the agent that hit the limit.
	// One id serves the same unanswered Resume, so a second tap cannot send it twice.
	const resumeIntent = useRef<{ key: string; turnId: string; id: string; deliveredId?: string }>(undefined);
	const resumeConversationId = conversation.snapshot?.conversationId;
	const resumeBranchId = conversation.snapshot?.activeBranchId;
	// The limited turn keeps its Resume until the handed-over message starts; only then
	// is the intent spent.
	useEffect(() => {
		if (resumeIntent.current && resumeIntent.current.turnId !== limitedTurnId) resumeIntent.current = undefined;
	}, [limitedTurnId]);
	// A delivered Resume whose retry record could not be dropped yet. It outlives the
	// intent, since the record refuses the next message even once Resume is gone, and is
	// tried again on each update until it goes.
	const unacknowledgedResume = useRef<{ id: string; inFlight?: boolean }>(undefined);
	// Every Resume sent here and not yet acknowledged, kept past the intent: the refresh
	// that delivers a banner Retry can clear the intent before the retry completes.
	const sentResumeIds = useRef(new Set<string>());
	const acknowledgeResume = useCallback(async (id: string) => {
		unacknowledgedResume.current = { id, inFlight: true };
		try {
			await acknowledgeSend(id);
			sentResumeIds.current.delete(id);
			if (unacknowledgedResume.current?.id === id) unacknowledgedResume.current = undefined;
		} catch (cause) {
			if (unacknowledgedResume.current?.id === id) unacknowledgedResume.current = { id };
			throw cause;
		}
	}, [acknowledgeSend]);
	useEffect(() => {
		const pending = unacknowledgedResume.current;
		if (pending && !pending.inFlight) void acknowledgeResume(pending.id).catch(() => {});
	}, [acknowledgeResume, conversation.snapshot]);
	// A Resume the failed-send banner's Retry delivered: a later tap must not replay the
	// request, and its record is dropped here as well as by the composer, so a failed
	// attempt is retried like a direct delivery's, whether or not the intent is still there.
	const completedRetryId = conversation.completedRetry?.id;
	useEffect(() => {
		if (!completedRetryId || !sentResumeIds.current.has(completedRetryId)) return;
		if (resumeIntent.current?.id === completedRetryId) resumeIntent.current.deliveredId = completedRetryId;
		void acknowledgeResume(completedRetryId).catch(() => {});
	}, [acknowledgeResume, completedRetryId]);
	const [resumedSwitch, setResumedSwitch] = useState<{ id: string; ultracode: boolean }>();
	const resumeTurn = useCallback(async (turnId: string) => {
		// Already handed over and queued on the new agent. The switch has landed, so the
		// pick is gone, and falling through would replay the prompt there as a retry. Only
		// an acknowledgement that failed is left to finish.
		const handedOver = resumeIntent.current;
		if (handedOver?.deliveredId && handedOver.turnId === turnId) {
			const pending = unacknowledgedResume.current;
			if (pending?.id === handedOver.deliveredId && !pending.inFlight) await acknowledgeResume(pending.id);
			return;
		}
		// Sent but unconfirmed, and the switch has landed since: resolve that send under its
		// id. A retry of the original request could run beside a handoff already queued.
		const unconfirmed = resumeIntent.current;
		if (!pendingSwitch && unconfirmed?.turnId === turnId && pendingSends.some((pending) => pending.id === unconfirmed.id)) {
			await retrySend(unconfirmed.id);
			unconfirmed.deliveredId = unconfirmed.id;
			await acknowledgeResume(unconfirmed.id);
			return;
		}
		if (!pendingSwitch) return retryTurn(turnId);
		const key = `${resumeConversationId}:${resumeBranchId ?? ""}:${turnId}:${pendingSwitch.harness}`;
		if (resumeIntent.current?.key !== key) resumeIntent.current = { key, turnId, id: clientMessageId() };
		const intent = resumeIntent.current;
		sentResumeIds.current.add(intent.id);
		const ultracode = pendingSwitch.harness === ULTRACODE_HARNESS && Boolean(pendingSwitch.ultracode);
		const prompt = ultracode ? withUltracode(RESUME_ON_PICKED_AGENT_PROMPT) : RESUME_ON_PICKED_AGENT_PROMPT;
		const id = await sendThroughPick(prompt, undefined, undefined, undefined, { turnId, id: intent.id });
		intent.deliveredId = id;
		setResumedSwitch({ id, ultracode });
		// Delivered: drop its retry record, as the composer does after a send, or the next
		// message is refused as an unresolved one.
		await acknowledgeResume(id);
	}, [acknowledgeResume, pendingSends, pendingSwitch, resumeBranchId, resumeConversationId, retrySend, retryTurn, sendThroughPick]);
	const turnsAgain = useTurnsAgain(conversation.snapshot, !conversation.saved && !terminated && !interfaceTransitionActive && conversation.snapshot?.controller.state !== "stopped", !conversationActionUnsupported("retry", conversation.actionCodes.retry));
	const turnRecovery = useMemo((): TurnRecovery => ({
		limitedTurnId,
		again: turnsAgain,
		retry: retryTurn,
		continueTurn,
		resume: resumeTurn,
		setAutoResume: setTurnAutoResume,
		accountLabel: accountNameOf,
	}), [accountNameOf, continueTurn, limitedTurnId, resumeTurn, retryTurn, setTurnAutoResume, turnsAgain]);
	const menuGroups = useMemo(() => menuReady ? conversationMenuGroups({
		previewReady,
		deviceName: menuDeviceName,
		artifactCount: menuArtifactCount,
		hasPullRequest: menuHasPullRequest,
		// Orchestrators are not pinned or archived from here; the board owns their lifecycle.
		canPin: !isOrchestrator,
		canDelete: !isOrchestrator,
		canCompact: menuCanCompact,
		canSwitchToTerminal: menuCanSwitch,
		switchingToTerminal: menuSwitching,
		pinned: menuPinned,
		openingShell,
		compacting: menuCompacting,
		turnInFlight: turnActive,
		contextPercent: menuContextPercent,
		account: menuAccountName ? { name: menuAccountName, moving: accountSwitching, canMove: menuAccountCanMove } : undefined,
	}) : undefined, [accountSwitching, menuAccountCanMove, menuAccountName, isOrchestrator, menuArtifactCount, menuCanCompact, menuCanSwitch, menuCompacting, menuContextPercent, menuDeviceName, menuHasPullRequest, menuPinned, menuReady, menuSwitching, openingShell, previewReady, turnActive]);
	// The actions sheet follows what it shows while it is up (see `ConversationActionsEntry`).
	const latestMenuGroups = useRef(menuGroups);
	const menuGroupListeners = useRef(new Set<(groups: readonly ConversationMenuGroup[]) => void>());
	useEffect(() => {
		latestMenuGroups.current = menuGroups;
		if (menuGroups) menuGroupListeners.current.forEach((listener) => listener(menuGroups));
	}, [menuGroups]);
	const subscribeMenuGroups = useCallback((listener: (groups: readonly ConversationMenuGroup[]) => void) => {
		if (latestMenuGroups.current) listener(latestMenuGroups.current);
		menuGroupListeners.current.add(listener);
		return () => { menuGroupListeners.current.delete(listener); };
	}, []);

	// Each menu item's work, read when it is chosen, so the menu does not have to
	// change whenever a callback does.
	// A local chat's sheet never offers the cloud-only actions (see conversationMenuSections).
	const menuActions: Record<Exclude<ConversationMenuAction, CloudConversationMenuAction>, () => void> = {
		preview: () => router.push({ pathname: "/preview/[id]", params: { id: session.id, title, hostId: currentHostId } }),
		device: () => router.push({ pathname: "/device/[id]", params: { id: session.id, hostId: currentHostId } }),
		shell: () => void openShell(),
		artifacts: () => router.push({ pathname: "/artifacts/[sessionId]", params: { sessionId: session.id, title: sessionName, hostId: currentHostId } }),
		pull_requests: () => {
			const action = pullRequestMenuAction(pullRequests?.rows.length ?? 0);
			if (action === "review" && pullRequests) openPage(reviewRouteForPR(session.id, pullRequests.lead, currentHostId));
			// Several open the same list the PR chip does, over this chat.
			else if (action === "list") setPullRequestListRequest((request) => request + 1);
		},
		pin: () => {
			if ("projectName" in session) return;
			void getAppState().setWorkerPinned(session.id, !session.isPinned).catch(() => {});
		},
		compact: () => void conversation.compact().catch(() => {}),
		account: async () => {
			if (!config) return;
			const here = stillHere();
			const { accounts, current } = await accountSwitch.reload().catch(() => undefined) ?? accountSwitch;
			if (!here()) return;
			void presentSheet({
				kind: "account-picker",
				subtitle: "The agent resumes this conversation on the account you choose.",
				options: agentAccountOptions(accounts, current),
				selected: current ?? "",
				subscribe: subscribeAccountPicker,
				onSelect: accountSwitch.choose,
			});
		},
		switch_tui: requestInterfaceSwitch,
		delete: () => {
			haptics.warning();
			Alert.alert(
				ARCHIVE_SESSION_CONFIRM.title,
				ARCHIVE_SESSION_CONFIRM.message,
				[
					{ text: ARCHIVE_SESSION_CONFIRM.cancel, style: "cancel" },
					// Leave first: the session this screen is showing is about to stop
					// existing, and the board is where its row disappears from.
					{ text: ARCHIVE_SESSION_CONFIRM.confirm, style: "destructive", onPress: () => { backOr(router); void getAppState().kill(session.id).catch(() => {}); } },
				],
			);
		},
	};
	const menuActionsRef = useRef(menuActions);
	menuActionsRef.current = menuActions;
	const runMenuAction = useCallback((action: ConversationMenuAction) => {
		const run = (menuActionsRef.current as Partial<Record<ConversationMenuAction, () => void>>)[action];
		run?.();
	}, []);

	// The header holds only "⋯", which opens the actions as a bottom sheet, as
	// Android's always has. The terminal's switch, preview and files buttons
	// beside it cut the iOS title to about nine characters; the preview is a
	// row of the sheet and the files open from the changes strip in the
	// composer. A folded PR card comes back from the strip it leaves there too.
	const openActions = useCallback(() => {
		const groups = latestMenuGroups.current;
		if (groups) void presentSheet({ kind: "conversation-actions", title, groups, subscribeGroups: subscribeMenuGroups, onSelect: runMenuAction });
	}, [presentSheet, runMenuAction, subscribeMenuGroups, title]);
	// Android's "⋯" floats on a pill of its own, as the back button and title
	// do, where the toolbar's would sit on the bar bare.
	useLayoutEffect(() => {
		if (!PILL_HEADER) return;
		navigation.setOptions({
			headerRight: menuReady ? () => <HeaderPillButton icon="more" label="Conversation actions" onPress={openActions} testID="header-more" /> : undefined,
		});
		return () => navigation.setOptions({ headerRight: undefined });
	}, [menuReady, navigation, openActions]);
	// The device the session holds opens from its chip over the composer and from
	// the actions sheet, like the PR and the changed files.
	const openDevice = useCallback(() => router.push({ pathname: "/device/[id]", params: { id: session.id, hostId: currentHostId } }), [currentHostId, router, session.id]);
	const headerItems = useMemo(() => menuReady && !PILL_HEADER ? (
		<Stack.Toolbar placement="right">
			<Stack.Toolbar.Button icon={toolbarIcon("more")} accessibilityLabel="Conversation actions" onPress={openActions} />
		</Stack.Toolbar>
	) : null, [menuReady, openActions]);

	// The poll keeps retrying on its own at up to 8s; this is for the user who can
	// see the network is back and does not want to wait for the tick. Nothing else
	// on this screen re-asks the hook, so without it a transition whose poll had
	// failed could only be checked by leaving and coming back. The ref is the
	// guard (state updates are async); the state drives the label.
	const [recheckingTransition, setRecheckingTransition] = useState(false);
	const recheckingTransitionRef = useRef(false);
	const retryInterfaceCheck = useCallback(async () => {
		if (recheckingTransitionRef.current) return;
		recheckingTransitionRef.current = true;
		setRecheckingTransition(true);
		try {
			await interfaceSwitch.refresh();
		} finally {
			recheckingTransitionRef.current = false;
			setRecheckingTransition(false);
		}
	}, [interfaceSwitch]);
	const interfaceRecoveryMessage = mobileInterfaceTransitionRecoveryMessage(interfaceSwitch.transition);
	const interfaceTransitionPhaseText = interfaceRecoveryMessage || `${accountMove ? "Switching account" : "Switching to Terminal UI"} · ${interfacePhaseShortLabel(interfaceSwitch.transition?.phase)}`;
	const interfaceTransitionBanner = {
		text: interfaceSwitch.fetchFailed
			? `${interfaceTransitionPhaseText}. Couldn't check on it${interfaceSwitch.error ? `: ${interfaceSwitch.error}` : ""}`
			: interfaceTransitionPhaseText,
		// Cancel stays put while a check is failing: the phase the hook holds is
		// still cancellable and the cancel is its own request, so a user who wants
		// out should not have to prove the link first. Retry rides alongside it,
		// which is also how the terminal card lays the two out.
		action: mobileInterfaceTransitionIsCancellable(interfaceSwitch.transition) ? (interfaceSwitch.cancelling ? "Cancelling…" : "Cancel") : undefined,
		onPress: interfaceSwitch.cancelling ? undefined : () => void interfaceSwitch.cancel().catch(() => {}),
		secondary: interfaceSwitch.fetchFailed || interfaceRecoveryMessage ? (recheckingTransition ? "Retrying…" : "Retry") : undefined,
		onSecondary: recheckingTransition ? undefined : () => void retryInterfaceCheck(),
	};
	// A finished switch the route has not caught up with: ask the board again,
	// which is what moves the route on to the terminal.
	const [refreshingBoard, setRefreshingBoard] = useState(false);
	const retryHandoff = useCallback(async () => {
		setRefreshingBoard(true);
		try {
			await refreshBoard();
		} catch {
			// The card stays up with Retry; the board's own poll reports the link.
		} finally {
			setRefreshingBoard(false);
		}
	}, [refreshBoard]);

	if (failedStart && !conversation.snapshot) {
		return <Failure><EmptyState icon="warning" iconColor={t.red} title="Session failed to start" message={failedStart} action={recoverable ? <Button title="Retry" icon="refresh" loading={resuming} onPress={() => void resume()} /> : undefined} /></Failure>;
	}
	// A session that is still starting shows its checklist straight away rather than a bare spinner.
	// A conversation that arrives while the page is still sliding in waits for
	// the slide to finish: mounting the timeline mid-push stalled the UI thread
	// for hundreds of milliseconds, so the slide froze and then jumped to its
	// end. One already in memory renders the page at once and its timeline a
	// frame later (see useChatPushTiming).
	const awaitingConversation = (conversation.loading && !conversation.snapshot) || holdArrivingSnapshot;
	if (awaitingConversation && orchestratorFace && !startupView?.failed && (startupView || justMade || !orchestratorLink?.latestMessage)) {
		return <SettingUpPage name={orchestratorFace.name} look={orchestratorFace.look} character={orchestratorFace.character} headerOverlap={headerOverlap} />;
	}
	if (awaitingConversation && startupView && !startupView.failed) {
		return <View style={[styles.startupLoading, { paddingTop: space.md + headerOverlap }]}><SessionStartupStatus startup={startupView} /></View>;
	}
	if (awaitingConversation) return <View style={[styles.center, { paddingTop: headerOverlap }]}><EmptyState busy title="Loading conversation…" /></View>;
	if (conversation.unavailable) {
		return <Failure>
			<EmptyState
				icon="warning"
				title="Conversation unavailable"
				message={`${conversation.unavailable.message}\n\nThe worktree is untouched. You can still open a plain shell in it.`}
				action={<Button title="Open worktree shell" icon="terminal" loading={openingShell} onPress={() => void openShell()} />}
			/>
		</Failure>;
	}
	// The board's poll is the app's view of the link: when it is down, say so in
	// the board's words instead of echoing whatever this request failed with.
	if (!conversation.snapshot && linkHealth === "phone-offline") {
		return <Failure><EmptyState icon="offline" title="You're offline" message="This conversation loads once this phone is back online." /></Failure>;
	}
	if (!conversation.snapshot && connection !== "open" && linkHealth === "reconnecting") {
		return <Failure><EmptyState icon="refresh" title="Reconnecting…" message="This conversation loads once the app reconnects." /></Failure>;
	}
	if (!conversation.snapshot && unreachable) {
		return <Failure><EmptyState icon="offline" title="This machine is offline" message="This conversation loads once the app reconnects." action={<Button title="Retry" icon="refresh" loading={retryingMachine} onPress={onRetryMachine} />} /></Failure>;
	}
	// The first read went unanswered before the board's check found the machine
	// down (a silent machine times out first): it is being reached again, not a
	// conversation that failed to load. It reads again on its own; Retry checks
	// the machine now.
	if (!conversation.snapshot && conversation.errorUnreachable) {
		return <Failure><EmptyState icon="refresh" title="Reconnecting…" message="This conversation loads once the app reconnects." action={<Button title="Retry" icon="refresh" loading={retryingMachine} onPress={onRetryMachine} />} /></Failure>;
	}
	if (!conversation.snapshot) {
		return <Failure><EmptyState icon="warning" iconColor={t.red} title="Couldn't load the conversation" message={conversation.error} action={<Button title="Retry" icon="refresh" loading={conversationRetry.retrying} onPress={conversationRetry.retry} />} /></Failure>;
	}

	const snapshot = conversation.snapshot;
	const active = snapshot.turns.some((turn) => turn.state === "running" || turn.state === "queued");
	// An orchestrator's chat speaks of the workers it starts, not as a worker's would.
	// The store lists workers apart from orchestrators, so any session on the project is one.
	// A V2 orchestrator's empty chat leads with its objective, and its composer addresses it by name.
	const emptyHeading = orchestratorFace?.objective ?? orchestratorEmptyHeading(isOrchestrator ? { hasWorkers: hasProjectWorkers } : undefined);
	const idlePlaceholder = orchestratorFace ? `Message ${orchestratorFace.name}…` : orchestratorIdlePlaceholder(isOrchestrator, !snapshot.items.some((item) => item.kind === "message"));
	const rolledBack = snapshot.turns.filter((turn) => turn.rolledBack).length;
	const compactSupported = can(snapshot, "compaction") && !conversationActionUnsupported("compact", conversation.actionCodes.compact);
	const steerUnsupported = conversationActionUnsupported("steer", conversation.actionCodes.steer);

	// Held back while the switch card is up: what they report (a stopped
	// controller above all) is the handoff itself, not something to act on.
	// A browser approval is not: it waits on the user either way, and times
	// out unseen without a push, so it stays.
	// A failed send the composer still holds has no banner; its Discard is in the composer.
	const heldFailedSend = conversation.pendingSends.find((item) => item.state === "failed" && item.id !== conversation.resolvingSendId && !failedSendBanner(item));
	// The composer names an account move under way; the banner is for one there is something to do about.
	const transitionBannerShown = !accountMove || interfaceSwitch.fetchFailed || (accountMove.phase === "draining" && turnActive);
	const statusBanners = switchCardShown ? null : (
		<>
			{interfaceTransitionActive && transitionBannerShown ? (
				<InlineBanner
					tone="warning"
					icon="busy"
					title={interfaceTransitionBanner.text}
					action={interfaceTransitionBanner.action}
					secondary={interfaceTransitionBanner.secondary}
					onPress={interfaceTransitionBanner.onPress}
					onSecondary={interfaceTransitionBanner.onSecondary}
				/>
			) : interfaceTransitionNotice ? (
				<InlineBanner
					tone={interfaceTransitionRecovered ? "warning" : "danger"}
					icon={interfaceTransitionRecovered ? "checkCircle" : "warning"}
					title={`${interfaceTransitionNoticeText}${
						interfaceSwitch.acknowledgeNoticeError
							? ` Couldn't dismiss: ${interfaceSwitch.acknowledgeNoticeError}`
							: ""
					}`}
					action={interfaceSwitch.acknowledgingNotice ? "Dismissing…" : "Dismiss"}
					onPress={
						interfaceSwitch.acknowledgingNotice
							? undefined
							: () =>
									void interfaceSwitch
										.acknowledgeNotice(interfaceTransitionNotice.id)
										.catch(() => {})
					}
				/>
			) : null}
			<ConversationBanners
				snapshot={accountRestarting ? restartingAgentView(snapshot) : snapshot}
				// The checklist reports setup, and a failed start with its Retry, in place.
				startFailure={startupShown ? undefined : failedStart}
				starting={startupShown || (wakesOnSend && resuming)}
				quietStart={Boolean(orchestratorFace) && onlyGreetingNote(snapshot.items)}
				resuming={resuming}
				resumeError={resumeError}
				terminated={terminated}
				restorable={restorable}
				onResume={() => void resume()}
				onOpenShell={() => void openShell()}
				dismissed={dismissedBanners}
				onDismiss={dismissBanner}
			/>
			{conversation.error ? <DismissibleBanner copy={errorBanner("load", conversation.error)} dismissed={dismissedBanners} onDismiss={dismissBanner} tone="danger" icon="offline" action="Retry" progress={conversationRetry.retrying ? "Refreshing conversation…" : undefined} onPress={conversationRetry.retrying ? undefined : conversationRetry.retry} /> : null}
			{conversation.actionError && conversation.actionError !== conversation.error ? <DismissibleBanner copy={errorBanner("action", conversation.actionError)} dismissed={dismissedBanners} onDismiss={dismissBanner} tone="danger" icon="error" /> : null}
			{rolledBack ? <DismissibleBanner copy={rolledBackBanner(rolledBack)} dismissed={dismissedBanners} onDismiss={dismissBanner} tone="muted" icon={{ ios: "arrow.uturn.backward", android: "undo" }} /> : null}
		</>
	);
	const banners = statusBanners;

	// One keyboard handler for the composer, its follower and the conversation
	// (see KeyboardMotionScope).
	// The composer floats over the conversation, which scrolls on under its
	// glass; the timeline leaves its measured height clear at the end. The
	// conversation is not padded for the keyboard: the timeline moves its
	// content with the keys on the UI thread (ChatTimeline's `keyboardOffset`),
	// and the composer rides them by a transform (FloatingComposerLayout).
	return (
		<ScreenActiveContext.Provider value={chatViewing}>
		<OrchestratorChatContext.Provider value={orchestratorChat}>
		{/* Not padded for the keyboard: the timeline moves its content with the
		    keyboard on the UI thread (ChatTimeline's `keyboardOffset`).
		    A drag down the conversation that reaches the keyboard moves it with
		    the finger, and let go it closes or springs back, as in Messages and
		    WhatsApp; a scroll above leaves it open. On Android 11+ this view
		    drives the keyboard ("ios": only once the finger reaches it), from the
		    composer's top edge (`offset`); a drag that starts in the conversation
		    keeps reaching this view over the composer. The composer itself is
		    outside it, so a drag on a long draft or a card there scrolls them and
		    leaves the keyboard alone. Older Android leaves the keyboard alone, as
		    before. iOS does it natively for the list (ChatTimeline's
		    `dragDismissesKeyboard`) from the keys' own edge: keyboard-controller's
		    iOS `offset` (`textInputNativeID`) reported the keyboard back at the
		    offset's height once a drag let go of it, which threw the composer up
		    and back down as it closed. Below Android 11 keyboard-controller
		    renders the area's children alone, without its style, so the
		    conversation's root is the view inside it. */}
		<FloatingComposerLayout
			keyboard={chatKeyboard}
			style={styles.screen}
			onComposerLayout={measureComposer}
			gestureArea={{
				interpolator: "ios",
				showOnSwipeUp: false,
				offset: dragOffset,
				// Android only: its insets takeover is what misleads React Native (useChatKeyboard).
				...(Platform.OS === "android" ? chatKeyboard.touchHandlers : undefined),
			}}
			content={<>
			{headerItems}
			{CLEAR_HEADER ? null : banners}
			<View style={styles.conversation}>
			<ChatLinkProvider onLinkOpen={openLink} sessionName={nameOfSession} onSessionNameNeeded={wantSessionName} onAddToChat={conversation.snapshot?.supportsExcerpts ? addResponseToChat : undefined}>
				<FilesNavigationContext.Provider value={filesNavigation}>
				<TurnArtifactsContext.Provider value={turnArtifacts}>
				<TurnRecoveryContext.Provider value={turnRecovery}>
				<MessageActionsContext.Provider value={messageActions}>
				<ReviewQuestionContext.Provider value={reviewQuestion}>
				<CardPickerStage raising={timelineRaise.raising}>
				{timelineMounted ? <ChatTimeline
					snapshot={snapshot}
					visit={visit}
					liveReplies={conversation.liveReplies}
					loadingOlder={conversation.loadingOlder}
					olderError={conversation.olderError}
					onLoadOlder={conversation.loadOlder}
					approvalPending={conversation.pendingActions.includes("approval")}
					inputPending={conversation.pendingActions.includes("input")}
					onDecide={conversation.resolveApproval}
					onResolveInput={conversation.resolveInput}
					// A page saved on the phone is a record until the live read lands: its
					// turns may have moved on, so none can be rolled back, forked or edited.
					onRollback={conversation.saved ? undefined : conversation.rollback}
					onFork={forkOptions?.allowed && !conversation.saved ? forkTurn : undefined}
					forkAnyTurn={forkOptions?.anyTurn === true}
					onEditMessage={conversation.saved ? undefined : conversation.editMessage}
					onEditingChange={setEditingMessage}
					jumpToSequence={jumpToSequence}
					onJumpHandled={clearJumpToSequence}
					openAtQuestion={openAtQuestion}
					answeredBelow={answeredBelow}
					startup={timelineStartup}
					nextTurnId={sentTurnId}
					underHeader={headerOverlap}
					topInset={bannersHeight}
					bottomInset={composerHeight}
					insetsPending={!composerPadded}
					keyboardOffset={chatKeyboard.listKeyboardOffset}
					dragDismissesKeyboard
					composerGrowth={timelineRaise.growth}
					cardGlide={cardGlide}
					composerDeficit={composerDeficit}
					jumpHidden={composerOpen}
					sendAnchor={sendAnchor}
					emptyHeading={emptyHeading}
				/> : null}
				</CardPickerStage>
				</ReviewQuestionContext.Provider>
				</MessageActionsContext.Provider>
				</TurnRecoveryContext.Provider>
				</TurnArtifactsContext.Provider>
				</FilesNavigationContext.Provider>
			</ChatLinkProvider>
			{switchCardShown ? (
				handoff.stalled ? (
					<InterfaceSwitchCard
						title="Terminal UI is ready"
						message={HANDOFF_STALLED_COPY}
						ready
						retryable
						retrying={refreshingBoard}
						onRetry={() => void retryHandoff()}
					/>
				) : (
					<InterfaceSwitchCard
						title={interfaceRecoveryMessage ? "Interface recovery blocked" : accountMove ? "Switching account" : "Switching to Terminal"}
						message={interfaceRecoveryMessage || (accountMove ? accountPhaseLabel : interfacePhaseLabel)(interfaceSwitch.transition?.phase)}
						blocked={Boolean(interfaceRecoveryMessage)}
						cancellable={mobileInterfaceTransitionIsCancellable(interfaceSwitch.transition)}
						cancelling={interfaceSwitch.cancelling}
						onCancel={() => void interfaceSwitch.cancel().catch(() => {})}
						error={interfaceSwitch.error}
						retryable={interfaceSwitch.fetchFailed || Boolean(interfaceRecoveryMessage)}
						retrying={recheckingTransition}
						onRetry={() => void retryInterfaceCheck()}
					/>
				)
			) : null}
			{/* Android's frost behind the clear bar's pills: dense at the status
			    bar, then thinning through the bar and dissolving into the page,
			    so the conversation shows around the pills and fades out as it
			    passes under them rather than meeting a hard edge. */}
			{CLEAR_HEADER && !SYSTEM_GLASS_HEADER ? (
				<Frost from="top" stops={pillFrostStops(headerOverlap)} style={[styles.headerFrost, { height: headerOverlap + FROST_TAIL }]} />
			) : null}
			{/* iOS 27's glass blurs what is under the bar only once the page has
			    finished sliding in. A conversation drawn before then (one held in
			    memory, a launch back into a chat) showed sharp under the title
			    and the status bar until the slide ended, so the page's colour
			    covers the bar's height until it has. */}
			{SYSTEM_GLASS_HEADER && CLEAR_HEADER && !slidIn ? <View pointerEvents="none" style={[styles.headerCover, { height: headerOverlap }]} /> : null}
			{CLEAR_HEADER ? (
				<View pointerEvents="box-none" style={[styles.floatingBanners, { top: headerOverlap }]} onLayout={(event) => setBannersHeight(event.nativeEvent.layout.height)}>
					{banners}
				</View>
			) : null}
			</View>
			{editingMessage ? <View style={{ height: chatKeyboard.restingInset }} /> : null}
			</>}
			composer={<>
			{/* While a send carries an agent switch, the line desktop draws in the
			    transcript; the daemon's own marker replaces it once it lands. */}
			{agentSwitchSending ? <View style={styles.switchingLine}><ProviderSwitchLine switching /></View> : null}
			<View style={editingMessage ? styles.composerHidden : undefined}>
				{!switchCardShown ? <DeliveryNotice conversation={conversation} /> : null}
				<StableChatComposer
					key={composerKey}
					quoteRequest={quoteRequest?.composerKey === composerKey ? quoteRequest : undefined}
					onQuoteHandled={quoteHandled}
					onShowMessage={showMessage}
					pullRequests={pullRequests}
					onOpenPullRequest={(pr) => openPage(reviewRouteForPR(session.id, pr, currentHostId))}
					pullRequestListRequest={pullRequestListRequest}
					onExpandedChange={composerOpen.set}
					reportsDraft={chatViewing && !isCloudHost(currentHostId)}
					sessionId={session.id}
					config={config}
					machine={machine}
					machineState={machineState}
					wakesOnSend={wakesOnSend}
					bots={bots}
					onReferences={isCloudHost(currentHostId) ? undefined : composerReferences}
					retryingMachine={retryingMachine}
					onRetryMachine={onRetryMachine}
					snapshot={composerView ?? snapshot}
					changes={composerChanges}
					device={menuDeviceName ? { name: menuDeviceName, onOpen: openDevice } : undefined}
					onOpenUsage={openUsage}
					request={request}
					requestDismissed={requestDismissed}
					onRequestDecide={conversation.resolveApproval}
					onRequestResolveInput={conversation.resolveInput}
					onShowRequest={setJumpToSequence}
					onDismissRequest={() => setDismissedRequest(request?.sequence)}
					onRestoreRequest={restoreRequest}
					connector={connector}
					connectorRestore={connectorRestore}
					skills={conversation.skills}
					filePaths={filePaths}
					filePathsTruncated={filePathsTruncated}
					onLoadSkills={conversation.loadSkills}
					onLoadFiles={loadWorkspaceFiles}
					configOptions={conversation.configOptions}
					models={conversation.models}
					steerUnavailable={steerUnsupported || accountRestarting}
					disabled={(!accountMoveQueues && (switchingToTerminal || accountSwitching)) || Boolean(failedStart)}
					accounts={accountSwitch.wheel}
					switchingAccount={accountSwitch.switching}
					settingsLocked={accountSwitching}
					resolvingSend={Boolean(conversation.resolvingSendId)}
					pending={(!accountMoveQueues && mobileInterfaceTransitionIsBusy(interfaceSwitch.transition)) || conversation.pendingSends.some((item) => item.state === "sending")}
					interrupting={conversation.pendingActions.includes("interrupt")}
					onSend={send}
					onAcknowledgeSend={conversation.acknowledgeSend}
					completedRetry={conversation.completedRetry}
					resumedSwitch={resumedSwitch}
					discardedSend={conversation.discardedSend}
					heldSendId={heldFailedSend?.id}
					heldSendError={heldFailedSend?.error}
					onDiscardHeldSend={(id) => void conversation.discardSend(id).catch(() => {})}
					onSendStart={noteSendStart}
					onSteer={steer}
					onPromoteQueuedTurn={conversation.promoteQueuedTurn}
					onCancelQueuedTurn={conversation.cancelQueuedTurn}
					onInterrupt={() => void conversation.interrupt().catch(() => {})}
					onSettings={conversation.chooseSettings}
					onConfigOption={conversation.setConfigOption}
					otherAgents={otherAgents}
					restingInset={chatKeyboard.restingInset}
					openDeficit={composerDeficit}
					openDeficitMeasured={composerMeasured}
					fieldGrowth={composerFieldGrowth}
					cardGlide={cardGlide}
					dockRiseOverride={chatKeyboard.dockRiseOverride}
					openingTurnId={sentTurnId}
					startingAgentName={startupShown && !startupView?.failed ? startupView?.agentName : undefined}
					idlePlaceholder={idlePlaceholder}
					lockedPlaceholder={settingUp ? idlePlaceholder : undefined}
					starting={settingUp}
				/>
			</View>
			</>}
		/>
		</OrchestratorChatContext.Provider>
		</ScreenActiveContext.Provider>
	);
}

/** The chat during an account move: the agent stopping and starting again is the move, not something to resume. */
function restartingAgentView(snapshot: ConversationSnapshot): ConversationSnapshot {
	const state = restartingAgentState(snapshot.controller.state);
	return state === snapshot.controller.state ? snapshot : { ...snapshot, controller: { ...snapshot.controller, state } };
}

function restartingAgentState(state: ConversationSnapshot["controller"]["state"]): ConversationSnapshot["controller"]["state"] {
	return state === "stopped" || state === "connecting" || state === "recovering" ? "ready" : state;
}

const MemoChatComposer = memo(ChatComposer);

function samePaths(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((path, index) => path === b[index]);
}

/**
 * The composer, rendered again only when something it shows changes. Its
 * handlers are passed as stable forwarders to the newest ones, so the screen's
 * inline handlers neither force a render nor go stale.
 */
function StableChatComposer(props: ComponentProps<typeof ChatComposer>) {
	return <MemoChatComposer {...useStableFunctionProps(props)} />;
}

function ConversationBanners({ snapshot, startFailure, starting, quietStart, resuming, resumeError, terminated, restorable, onResume, onOpenShell, dismissed, onDismiss }: { snapshot: NonNullable<ReturnType<typeof useMobileConversation>["snapshot"]>; startFailure?: string; starting: boolean; quietStart: boolean; resuming: boolean; resumeError?: string; terminated: boolean; restorable: boolean; onResume(): void; onOpenShell(): void; dismissed: ReadonlySet<string>; onDismiss(key: string): void }) {
	// Nothing to restore and no worktree to open a shell in.
	const recoverable = !terminated || restorable;
	const thread = snapshot.threadState;
	const reauthAt = snapshot.account?.reauthRequiredAt;
	return <>
		{reauthAt ? <DismissibleBanner copy={reauthBanner(reauthAt, signInCommand(snapshot.harness))} dismissed={dismissed} onDismiss={onDismiss} tone="danger" icon={{ ios: "key", android: "key" }} action="Open shell" onPress={onOpenShell} /> : null}
		{startFailure ? <DismissibleBanner copy={{ key: `start:${startFailure}`, title: "Session failed to start", body: startFailure }} dismissed={dismissed} onDismiss={onDismiss} tone="danger" icon="warning" action={!recoverable ? undefined : resuming ? "Retrying…" : "Retry"} secondary={recoverable ? "Shell" : undefined} onPress={recoverable && !resuming ? onResume : undefined} onSecondary={recoverable ? onOpenShell : undefined} /> : !starting && snapshot.controller.state === "stopped" ? <DismissibleBanner copy={controllerStoppedBanner(terminated, resumeError ?? snapshot.controller.error, restorable)} dismissed={dismissed} onDismiss={onDismiss} tone="danger" icon={{ ios: "power", android: "power_settings_new" }} action={!recoverable ? undefined : terminated ? (resuming ? "Restoring…" : "Restore") : (resuming ? "Resuming…" : "Resume")} secondary={recoverable ? "Shell" : undefined} onPress={recoverable && !resuming ? onResume : undefined} onSecondary={recoverable ? onOpenShell : undefined} /> : null}
		{/* Passing states clear themselves, so there is nothing to close. */}
		{!startFailure && !starting && (snapshot.controller.state === "recovering" || (snapshot.controller.state === "connecting" && !quietStart)) ? <InlineBanner tone="warning" icon="busy" title={snapshot.controller.state === "recovering" ? "Reconnecting to the agent…" : "Starting the agent…"} /> : null}
		{threadBanner(thread?.status) ? <DismissibleBanner copy={threadBanner(thread?.status)!} dismissed={dismissed} onDismiss={onDismiss} tone={thread?.status === "system_error" ? "danger" : "warning"} icon="warning" /> : null}
	</>;
}

/** A banner the reader can close; it stays closed until what it reports changes. */
function DismissibleBanner({ copy, dismissed, onDismiss, ...props }: Omit<InlineBannerProps, "title" | "body" | "onDismiss"> & { copy: BannerCopy | undefined; dismissed: ReadonlySet<string>; onDismiss(key: string): void }) {
	if (!copy || dismissed.has(copy.key)) return null;
	return <InlineBanner {...props} title={copy.title} body={copy.body} onDismiss={() => onDismiss(copy.key)} />;
}

/** A screen-filling state the conversation cannot get past, announced as it appears. */
function Failure({ children }: { children: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	const headerOverlap = useGlassHeaderOverlap();
	return <View accessibilityRole="alert" style={[styles.center, { paddingTop: headerOverlap }]}>{children}</View>;
}

/**
 * The conversation runs on under a clear bar: iOS 27's glass, and on Android
 * the bar the frost lies behind. Every other iOS keeps the stack's own bar, as
 * a terminal session does. iOS 26's glass blurred only the status bar over
 * this list, leaving the title over sharp text, and older versions have none.
 */
const CLEAR_HEADER = (SYSTEM_GLASS_HEADER && parseInt(String(Platform.Version), 10) >= 27) || Platform.OS === "android";

/**
 * Android's bar floats its controls on pills over the conversation (see
 * `headerPill`), as its board bar and composer float.
 */
const PILL_HEADER = Platform.OS === "android";

/** How much of the screen the clear header covers; nothing under a solid one. */
function useGlassHeaderOverlap(): number {
	const headerHeight = useHeaderHeight();
	return CLEAR_HEADER ? headerHeight : 0;
}

function sessionTitle(session: MobileChatSession): string { return "displayName" in session ? session.displayName || session.issueTitle || session.issueLabel || session.id : session.projectName || session.id; }
/** The banner's phase, while the conversation stays readable under it. */
function interfacePhaseShortLabel(phase?: string): string {
	switch (phase) {
		case "draining": return "finishing current work";
		default: return "preparing native handoff";
	}
}
/** The card's phase, from the moment the Chat controller starts stopping. */
function interfacePhaseLabel(phase?: string): string {
	switch (phase) {
		case "draining": return "Waiting for the current turn to finish.";
		case "source_stopping": return "Stopping the Chat controller before the terminal starts.";
		case "source_stopped": return "Chat controller stopped. The worktree and native conversation are unchanged.";
		case "target_starting": return "Resuming the same native conversation in the terminal.";
		case "activating": return "Opening the Terminal UI.";
		case "completed": return "Terminal UI is ready. Opening it now.";
		default: return "Checking that the terminal can resume this agent's native conversation.";
	}
}
function accountPhaseLabel(phase?: string): string {
	switch (phase) {
		case "draining": return "Waiting for the current turn to finish.";
		case "source_stopping": return "Stopping the agent on its current account.";
		case "source_stopped":
		case "target_starting": return "Resuming the same conversation on the new account.";
		case "activating":
		case "completed": return "The agent is ready on the new account.";
		default: return "Checking that the agent can move to that account.";
	}
}
function signInCommand(harness: string): string | undefined { return harness === "codex" ? "codex login" : harness === "claude-code" || harness === "claude" ? "claude auth login" : undefined; }

const makeStyles = (t: Theme) => StyleSheet.create({
	composerHidden: { display: "none" },
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, backgroundColor: t.bgBase },
	conversation: { flex: 1 },
	// The page's colour, so the conversation scrolling up passes under the
	// banners rather than showing between them.
	switchingLine: { paddingHorizontal: space.xl },
	floatingBanners: { position: "absolute", left: 0, right: 0, backgroundColor: t.bgBase },
	headerFrost: { position: "absolute", top: 0, left: 0, right: 0 },
	headerCover: { position: "absolute", top: 0, left: 0, right: 0, backgroundColor: t.bgBase },
	// Where the timeline will draw the checklist, so the handoff to it does not move it.
	startupLoading: { flex: 1, backgroundColor: t.bgBase, paddingHorizontal: space.xl, paddingTop: space.md },
});

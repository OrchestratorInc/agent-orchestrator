import { LoadingState } from "../LoadingState";
import { Stack, useNavigation, useRouter } from "expo-router";
import { useHeaderHeight, useIsFocused } from "expo-router/react-navigation";
import * as Crypto from "expo-crypto";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, Keyboard, Platform, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { useRefreshActions } from "../useRefreshActions";
import { backOr } from "../backNavigation";
import { CloudChatScope } from "../chat/cloudRenderSource";
import { ambiguousMention, BOT_MENTION_SWITCH_COPY, mentionedBots, type ComposerBot } from "../chat/botMentions";
import { ChatComposer, CHIP_PERSON_SIZE } from "../chat/ChatComposer";
import { artifactLink, sessionLink } from "../chat/automationMessages";
import { ChatLinkProvider } from "../chat/ChatMarkdown";
import { SwitchModelSourceContext, type SwitchModelSource } from "../chat/ProviderSwitchMarker";
import { ChatTimeline, type TimelineStartup } from "../chat/ChatTimeline";
import { TurnRecoveryContext, type TurnRecovery } from "../chat/UsageLimitNotice";
import { useTurnsAgain, type TurnsAgain } from "../chat/turnRetry";
import { usageLimitedTurn } from "../chat/usageLimit";
import { composerOpening } from "../chat/composerOpening";
import { useCardGlide } from "../chat/cardGlide";
import { useFlag } from "../chat/flag";
import { useComposerPadding } from "../chat/useComposerPadding";
import { chatSheetRoute } from "../chat/chatSheetRegistry";
import type { ConversationMenuAction, ConversationMenuGroup } from "../chat/conversationMenuModel";
import { ConversationTitle } from "../chat/ConversationTitle";
import { FloatingComposerLayout } from "../chat/FloatingComposerLayout";
import { MessageFileSourceContext } from "../chat/messageFiles";
import { questionInChat } from "../chat/orchestratorQuestion";
import { requestDockModel } from "../chat/requestDockModel";
import { SessionStartupStatus } from "../chat/SessionStartup";
import { sendWaitsInQueue, type ChatConfigOption, type ChatExcerpt, type ChatImage, type ChatResource, type InputResponse, type MessageFile, type TurnSettings } from "../chat/types";
import { newestSequence, OPTIMISTIC_SETTLED_MS, type SendAnchor } from "../chat/timelineScroll";
import { useChatKeyboard } from "../chat/useChatKeyboard";
import { cloudFilesBackend } from "../files/cloudBackend";
import { isAbsoluteFileReference, matchAbsoluteFile, matchBareFile } from "../chat/fileLinks";
import { useFocusedRequest } from "../useFocusedRequest";
import { useStillHere } from "../useStillHere";
import { changedPathCount, fileRoute, filesRoute, FilesNavigationContext, type FilesNavigation } from "../files/navigation";
import { useBackendChangeSummary } from "../files/useChangeSummary";
import { Frost, FROST_TAIL, frostStops } from "../frost";
import { haptics } from "../haptics";
import { InlineBanner } from "../InlineBanner";
import { openGitHub } from "../openGitHub";
import { useOpenPage } from "../pageNavigation";
import { reviewRouteForPR } from "../reviewView";
import { pullRequestMenuAction } from "../sessionPullRequests";
import { usePullRequestListRequest } from "../usePullRequestListRequest";
import { useSessionPullRequests } from "../useSessionPullRequests";
import { InterfaceSwitchCard } from "../session/InterfaceSwitchCard";
import { startupVisible } from "../session/sessionStartup";
import {
	mobileInterfaceTransitionIsActive,
	mobileInterfaceTransitionIsBusy,
	mobileInterfaceTransitionIsCancellable,
	mobileInterfaceTransitionRecoveryMessage,
	useInterfaceTransitionWith,
} from "../session/useInterfaceTransition";
import { stackScreenOptions, SYSTEM_GLASS_HEADER } from "../stackScreenOptions";
import { useAppSnapshot } from "../store";
import type { ConversationItem } from "../chat/types";
import { OthersRequestsContext, WaitingMessagesContext, type WaitingMessages } from "../chat/waitingMessages";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { space } from "../tokens";
import { toolbarIcon } from "../toolbarIcon";
import { Button, EmptyState } from "../ui";
import { pendingSwitchFor, requestedSwitchModel, type PendingAgentSwitch } from "../agentSwitch";
import { cloudAgentLabel } from "./agents";
import { agentSwitchNotice, agentSwitchSettled, agentSwitchTargetOf, cloudAgentSwitchAllowed, cloudAgentSwitchTargets, runningAgentSwitch, withRunningAgentSwitch } from "./agentSwitch";
import { useCloudAgentSwitchMenu } from "./useCloudAgentSwitchMenu";
import { agentModelCatalog, cloudCatalogModels } from "./modelCatalog";
import { cloudModelCatalog } from "./spawnSource";
import { cloudAttachmentUri, cloudUploadDeps } from "./attachmentFiles";
import { composerUploadSources, sessionAttachmentLimit, MAX_CLOUD_ATTACHMENTS, uploadCloudSource } from "./attachments";
import { useCloud } from "./CloudProvider";
import { rememberSessionOrg, useCloudSessionOrg } from "./sessionOrg";
import { sharedAccessLabel } from "./shared";
import { CloudSignIn } from "./components";
import { CloudTerminalView } from "./CloudTerminalView";
import { CloudError, cloudErrorMessage } from "./errors";
import { canContinueOnCredits, canManageCredits, cloudCredits, cloudSessionBilled, FREE_HOUR_PAUSED_BODY, FREE_HOUR_PAUSED_REASON, FREE_HOUR_USED_CODE, freeHourRunning, freeHourShortLabel, planLimitReached, runsOnCredits } from "./plan";
import { useCreditOverflow, useWakeOnCredits } from "./credits";
import { useCloudPlan } from "./planStore";
import { useCloudPlanWatch } from "./useCloudPlanWatch";
import { cloudInterfaceTransitionBackend, cloudSwitchCovers, cloudSwitchNoticeShown, cloudTerminalBusy, useCloudSwitchHandoff } from "./interfaceTransition";
import { interfaceModeName, switchNotice, switchPhaseLabel, switchPhaseShortLabel } from "./interfaceSwitchCopy";
import { cloudSessionNotice } from "../../../shared/cloud/session-lifecycle";
import { AoError } from "../../../shared/telemetry/ao-error";
import { cloudChatStageTitle, cloudLifecycleStage } from "./lifecycle";
import { CLOUD_HOST_ID, cloudOrchestratorIdentity, cloudSessionRow } from "./mapping";
import { botBubbleHex } from "../../../shared/orchestrator/bot-look";
import { useOrchestratorSetup } from "../chat/useOrchestratorSetup";
import type { MessageSource } from "../chat/messageFinder";
import { MessageActionsContext, useMessageActions, useSwipeToReply } from "../chat/messageActions";
import { useReadingVisit } from "../chat/newMessages";
import { useOnScreen } from "../chat/useChatViewLease";
import { useForeground } from "../useForeground";
import { OrchestratorChatContext } from "../chat/orchestratorChatContext";
import type { ResponseQuoteRequest } from "../chat/responseQuotes";
import { useExperiment } from "../experiments/store";
import { SettingUpPage } from "../orchestrator/SettingUpPage";
import { latestShownMessage } from "../orchestrator/latestMessage";
import { markCloudRepliesRead, readUntilOf } from "../orchestrator/unreadReplies";
import { useMarkChatRead } from "../chat/useMarkChatRead";
import { ORCHESTRATOR_V2_EXPERIMENT, useOrchestratorNames, useOrchestratorPresentation } from "../orchestrator/useOrchestratorPresentation";
import { queuedMessageActions } from "./queuedMessages";
import { ARCHIVE_CLOUD_SESSION_CONFIRM, cloudSessionMenuGroups, SHARE_FEATURE } from "./sessionMenu";
import { useCloudStartup } from "./startup";
import { cloudTurnLifecycle } from "./turnLifecycle";
import { useCloudConversation } from "./useCloudConversation";
import { ORCHESTRATOR_MENTIONS_FEATURE, useCloudComposerBots } from "./useCloudComposerBots";
import { useComposerLease } from "./useComposerLease";
import { SharedComposerNotice } from "./SharedComposerNotice";
import { SharedComposerStrip, SharedDraftReader } from "./SharedComposerStrip";
import { nameList } from "./sharedPeople";
import { useSentEarlier, useSharedComposer } from "./useSharedComposer";
import { SessionPeopleStack, showSessionPeople } from "./SessionPeopleStack";
import { readSessionPeople, useSessionPeople } from "./peopleStore";
import { listedWriterPlaceholder, sessionPeopleFromLive, sessionPeopleFromParticipants, sessionPeopleLabel } from "./sessionPeople";
import { useCloudPRSummaries } from "./useCloudPRSummaries";
import { useSessionContentShown } from "../telemetry/useSessionSurface";
import { trackMessageSent } from "../telemetry/messagesSent";
import { isAbortError } from "../request";

/** A Terminal UI session shows its agent's terminal or its conversation; the sandbox shell is its own page. */
type SessionView = "chat" | "agent";

/** How long the composer's height holds still before the timeline takes it: past its spring. */
const COMPOSER_SETTLE_MS = 120;

/**
 * The conversation runs on under a clear bar: iOS 26's glass, and on Android
 * the bar the frost lies behind. Older iOS keeps the stack's solid bar.
 */
const CLEAR_HEADER = SYSTEM_GLASS_HEADER || Platform.OS === "android";

/** The worker's Plan mode, as the composer's settings show a provider's switch. */
const PLAN_OPTION_ID = "plan";

type CloudSessionScreenProps = {
	sessionId: string;
	/** Opened from the page that made its orchestrator, still showing its face. */
	justMade?: boolean;
	/**
	 * The session's organization, when a link or list named it: a session
	 * someone in another organization shared with this person lives in theirs.
	 * Omitted, the shared list says, else the organization the phone works in.
	 */
	orgId?: string;
};

/**
 * An Orchestrator Cloud session, drawn with the local chat's own parts: the
 * glass header with the agent's name and state, the timeline, the floating
 * composer (model, effort, approvals and attachments), the request card in its
 * place, banners for what the sandbox is doing, and "⋯" opening the same
 * actions sheet. A Terminal UI session shows its agent's terminal instead, with
 * the composer's Chat switch to come back. "⋯" switches the session itself
 * between Chat and Terminal UI, as a machine session's screens do. Opening it
 * wakes a paused sandbox and keeps it awake while read.
 */
export function CloudSessionScreen(props: CloudSessionScreenProps) {
	const { account } = useCloud();
	return <CloudSessionChat key={account?.id ?? ""} {...props} />;
}

function CloudSessionChat({ sessionId, orgId: routeOrgId, justMade = false }: CloudSessionScreenProps) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const navigation = useNavigation();
	const router = useRouter();
	const openPage = useOpenPage();
	const focused = useIsFocused();
	const onScreen = useOnScreen();
	const foreground = useForeground();
	const cloud = useCloud();
	const cloudRetry = useRefreshActions(cloud.refresh, { scope: sessionId });
	const getAppState = useAppSnapshot();
	const { client, org, status, sessions, projects } = cloud;
	const where = useCloudSessionOrg(sessionId, routeOrgId);
	const orgId = where.orgId;
	// Shared with this person from another organization: the session is its
	// owner's, and what they may do in it is their share's role there.
	const isShared = where.shared;
	const sharedProject = where.sharedProject;
	const listed = useMemo(
		() => sessions.find((item) => item.id === sessionId) ?? sharedProject?.sessions.find((item) => item.id === sessionId),
		[sessionId, sessions, sharedProject],
	);
	// The free first hour, for a session of the organization the phone works
	// in (a shared one runs on its owner's plan).
	const ownOrgId = !isShared && orgId && orgId === org?.id ? orgId : undefined;
	const ownPlan = useCloudPlan(client, ownOrgId);
	const orgRole = isShared ? undefined : (orgId === org?.id ? org : cloud.me?.organizations.find((item) => item.id === orgId))?.role;
	const conversation = useCloudConversation({
		client, orgId, sessionId, initial: listed, active: focused && status === "ready", viewerUserId: cloud.me?.user.id,
		managesOrg: orgRole === "owner" || orgRole === "admin",
		entitled: ownPlan?.summary?.entitled === true,
	});
	// The session's live state: who else has it open, who holds its composer,
	// and the role the control plane gives this person in it right now.
	const live = conversation.live;
	const conversationRetry = useRefreshActions(conversation.refresh, { scope: sessionId });
	const me = live?.you || cloud.me?.user.id || "";
	const liveRole = live?.viewers.find((viewer) => viewer.userId === me)?.role;
	const sharedRole = liveRole === "viewer" || liveRole === "editor" ? liveRole : where.access?.role;
	// Only an editor writes to the agent. Until the role is read, the composer
	// stays locked, as the desktop's waits for the session's live role.
	const readOnly = isShared && sharedRole !== "editor";
	const accessLabel = isShared ? sharedAccessLabel({ ...where.access, ...(sharedRole ? { role: sharedRole } : {}) }) : undefined;
	// The lock on talking to the agent while someone else has the session open
	// (the desktop's composer lease); nothing at all while this person is alone.
	const { scheme } = useThemeState();
	const mayWrite = !readOnly && conversation.session?.isTerminated !== true;
	const together = useSharedComposer({ client, orgId, sessionId, live, canWrite: mayWrite, active: focused, scheme });
	const collaboration = together.collaboration;
	const lease = useComposerLease({ client, orgId, sessionId, userId: me, live, canWrite: mayWrite && !collaboration });
	const leaseRef = useRef(lease);
	leaseRef.current = lease;
	// Until the live state arrives (it follows the chat's first read), the
	// people the lists last read: whoever the board showed shows at once.
	const listedPeople = useSessionPeople(sessionId);
	const present = useMemo(() => live ? sessionPeopleFromLive(live) : listedPeople ? sessionPeopleFromParticipants(listedPeople) : [], [listedPeople, live]);
	const others = useMemo(() => present.filter((person) => person.userId !== me), [me, present]);
	// The lists' word on who holds the turn, until the live state says: someone
	// else writing keeps the field locked, as their ring above shows.
	const listedWriter = live ? undefined : listedWriterPlaceholder(present, me);
	// Fresh on every visit, and there for a session opened from a link before
	// any list read it; only a shared session has people to read.
	const peopleShared = isShared || listedPeople !== undefined;
	useEffect(() => {
		if (!focused || status !== "ready" || !orgId || !peopleShared) return;
		void readSessionPeople(client, new Map([[orgId, [sessionId]]]));
	}, [client, focused, orgId, peopleShared, sessionId, status]);
	// Who else is here, as a chip of their circles over the composer, beside
	// the session's other chips: the header keeps to the title.
	// The strip above the composer names them where people write in together.
	const presence = useMemo(() => others.length && !together.shared ? {
		accessibilityLabel: sessionPeopleLabel(present, me),
		onPress: () => showSessionPeople(present, me),
		// Ringed in the page's colour, as on a Workers row, so overlapping circles part.
		content: <SessionPeopleStack people={others} list={present} me={me} size={CHIP_PERSON_SIZE} interactive={false} />,
	} : undefined, [me, others, present, together.shared]);
	const session = conversation.session ?? listed ?? null;
	// The minutes left in the bar while the hour runs, on a sandbox the plan
	// bills (not the organization's own Coder), and why the session is paused
	// once the hour is used.
	const billed = Boolean(session) && cloudSessionBilled(projects.find((item) => item.id === session?.projectId)?.config.sandboxProvider, org?.offering);
	const freeHour = ownOrgId && session && !session.isTerminated && billed ? freeHourRunning(ownPlan?.summary) : undefined;
	const freeHourPaused = Boolean(ownOrgId && session && !session.isTerminated && (
		session.pausedReason === FREE_HOUR_PAUSED_REASON
		|| (conversation.wake.phase === "refused" && conversation.wake.code === FREE_HOUR_USED_CODE)
	));
	// The minutes only count while an agent works, so they are read again now
	// and then rather than counted down here; a session waiting on the hour
	// reads the plan too, so a plan chosen on the desktop wakes it.
	// A wake the plan's usage limit refused, on an organization with credits,
	// reads the plan too: credits turned on anywhere (here, the plan sheet,
	// Settings or the desktop) wake it again, and a limit that lifted brings
	// back Try again.
	const limitRefused = Boolean(ownOrgId) && conversation.wake.phase === "refused"
		&& (conversation.wake.code === "WINDOW_LIMIT_REACHED" || conversation.wake.code === "WEEKLY_LIMIT_REACHED");
	const watchPlan = focused && Boolean(ownOrgId) && (Boolean(freeHour) || freeHourPaused || (limitRefused && cloudCredits(ownPlan?.summary) !== undefined));
	// Still past the limit, with credits that could run past it: an owner or
	// admin turns running on credits on.
	const creditOverflow = useCreditOverflow(client, ownOrgId);
	const wakeOnCredits = limitRefused && planLimitReached(ownPlan?.summary) !== undefined
		&& canContinueOnCredits(ownPlan?.summary) && canManageCredits(org?.role);
	useWakeOnCredits(runsOnCredits(ownPlan?.summary), limitRefused, conversation.retryWake);
	useCloudPlanWatch(client, ownOrgId, watchPlan);
	const snapshot = conversation.snapshot;
	const startup = useCloudStartup(session, snapshot);
	// Which message runs (the only one Stop acts on) and which the worker takes next, from the control plane's record.
	const turnLifecycle = useMemo(() => session && snapshot ? cloudTurnLifecycle(session, snapshot.turns) : undefined, [session, snapshot]);
	const [view, setView] = useState<SessionView | null>(null);
	const [deciding, setDeciding] = useState(false);
	const [busyAction, setBusyAction] = useState<"restore" | "retry" | null>(null);
	const [jumpToSequence, setJumpToSequence] = useState<number>();
	const clearJumpToSequence = useCallback(() => setJumpToSequence(undefined), []);
	const [dismissedRequest, setDismissedRequest] = useState<number>();
	const restoreRequest = useCallback(() => setDismissedRequest(undefined), []);
	const chatKeyboard = useChatKeyboard({ underHeader: CLEAR_HEADER, floating: true });
	const headerHeight = useHeaderHeight();
	const headerOverlap = CLEAR_HEADER ? headerHeight : 0;
	const [bannersHeight, setBannersHeight] = useState(0);
	const [composerHeight, setComposerHeight] = useState(0);
	// The composer's open state, for the jump to the newest message alone (see Flag).
	const composerOpen = useFlag();
	// Padded for the composer fully open, as a local chat's is.
	const composerDeficit = useSharedValue(0);
	// Lines typed (and quotes or attachments over the field) move the
	// conversation up by a transform on the UI thread (ChatTimeline's
	// `composerGrowth`), so the padding leaves them out and typing changes no
	// React state of the conversation's: padding that followed the field put a
	// new line over the last message for a quarter second, then jumped.
	const composerFieldGrowth = useSharedValue(0);
	const cardGlide = useCardGlide();
	// Whether the composer has worked out `composerDeficit` (ChatComposer's `openDeficitMeasured`).
	const composerMeasured = useSharedValue(false);
	// Whether `composerHeight` is a padding to open the conversation with (see ChatSessionScreen).
	const [composerPadded, setComposerPadded] = useState(false);
	const [timelineShown, setTimelineShown] = useState(false);
	const [composerOpens] = useState(() => composerOpening("cloud"));
	// Whether the composer is a request card, read where it lays out (above the card's own state).
	const composerIsCard = useRef(false);
	const settleComposer = useComposerPadding(composerDeficit, composerFieldGrowth, composerMeasured, COMPOSER_SETTLE_MS, (padding, _drawn, measured) => {
		setComposerHeight(padding);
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

	const tui = session?.interfaceMode === "tui";
	const current: SessionView = view ?? (tui ? "agent" : "chat");
	const [agentOutputShown, setAgentOutputShown] = useState(false);
	const showAgentOutput = useCallback(() => setAgentOutputShown(true), []);
	// A switch of interface (from here or the desktop) shows the new one's own view.
	useEffect(() => { setView(null); }, [tui]);
	const terminated = Boolean(session?.isTerminated);
	const sessionProject = !session ? undefined
		: sharedProject?.project.id === session.projectId ? sharedProject.project
			: projects.find((item) => item.id === session.projectId);
	// A standalone agent's project is its own and hidden: the session reads as
	// standalone, with no project to open.
	const standaloneAgent = sessionProject?.standaloneAgent === true;
	const project = standaloneAgent ? undefined : sessionProject;
	const harness = session?.harness ?? "";
	// A V2 project's orchestrator, with the Orchestrator V2 experiment on: its own name and face, and a chat of its messages.
	const orchestratorOn = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const identity = useMemo(() => (session?.kind === "orchestrator" && sessionProject ? cloudOrchestratorIdentity(sessionProject) : undefined), [session?.kind, sessionProject]);
	const presentation = useOrchestratorPresentation(CLOUD_HOST_ID, sessionProject?.displayName ?? "", identity);
	const nameOf = useOrchestratorNames();
	const projectName = project ? nameOf({ hostId: CLOUD_HOST_ID, name: project.displayName, identity: cloudOrchestratorIdentity(project) }) : undefined;
	const orchestratorFace = presentation.kind === "orchestrator" ? presentation : undefined;
	const { name: faceName, look: faceLook, character: faceCharacter } = orchestratorFace ?? {};
	// A new orchestrator, until its hello: its face, not a workspace's checklist.
	const settingUp = useOrchestratorSetup(snapshot ?? undefined, { orchestrator: Boolean(orchestratorFace), starting: Boolean(startup), failed: terminated || Boolean(startup?.failed), justMade });
	const bots = useCloudComposerBots(client, orgId, sessionId, !isShared && !readOnly && !terminated && org?.offering?.features?.includes(ORCHESTRATOR_MENTIONS_FEATURE) === true);
	const orchestratorChat = useMemo(() => ({
		lookOf: (projectId: string) => bots?.find((bot) => bot.projectId === projectId)?.look,
		on: orchestratorOn,
		botReplies: true,
		v2: faceName !== undefined,
		tint: faceLook ? botBubbleHex(faceLook, scheme) : undefined,
		face: faceName !== undefined && faceLook && faceCharacter ? { name: faceName, look: faceLook, character: faceCharacter } : undefined,
		settingUp,
	}), [bots, faceCharacter, faceLook, faceName, orchestratorOn, scheme, settingUp]);
	// This phone remembers what it showed, so its own count clears at once.
	const shownReplyAt = useMemo(() => (orchestratorFace && snapshot ? Math.max(0, ...snapshot.items.map((item) => Date.parse(item.createdAt) || 0)) : 0), [orchestratorFace, snapshot]);
	const readingId = focused ? session?.id : undefined;
	const visit = useReadingVisit(orchestratorFace && snapshot ? `cloud.${sessionId}` : undefined, onScreen && foreground && current === "chat", snapshot?.latestSequence);
	useEffect(() => { if (readingId && shownReplyAt) void markCloudRepliesRead(readingId, shownReplyAt); }, [readingId, shownReplyAt]);
	// Cloud keeps the mark for the person's other devices.
	const newestReply = useMemo(() => {
		const newest = orchestratorFace && snapshot ? Math.max(0, ...(latestShownMessage(snapshot, true)?.replies ?? [])) : 0;
		return newest ? new Date(newest).toISOString() : undefined;
	}, [orchestratorFace, snapshot]);
	const reportRead = useCallback(async (id: string, upTo: string) => {
		if (!ownOrgId) return;
		// An older control plane has no read marks: nothing to try again.
		await client.markSessionRead(ownOrgId, id, upTo).catch((error: unknown) => { if (!(error instanceof CloudError && error.status === 404)) throw error; });
	}, [client, ownOrgId]);
	useMarkChatRead(
		timelineShown && onScreen && foreground && current === "chat",
		ownOrgId && session && newestReply && conversation.historySettled ? { id: session.id, unread: Date.parse(newestReply) > readUntilOf(session.readAt), replyAt: newestReply } : undefined,
		reportRead,
	);
	const title = orchestratorFace?.name || session?.displayName?.trim() || (session?.kind === "orchestrator" ? "Orchestrator" : cloudAgentLabel(harness));
	const headerState = snapshot?.controller.state ?? (terminated ? "stopped" : undefined);
	// Whether this view has seen the agent connected or working: after that, the
	// session row lagging the live chat on the runtime link is not a reconnect
	// worth a banner (cloudChatStageTitle).
	const agentWorking = snapshot?.controller.state === "busy";
	const reachedConnected = session ? cloudLifecycleStage(session) === "connected" : false;
	const [connectedOnce, setConnectedOnce] = useState(false);
	useEffect(() => {
		if (agentWorking || reachedConnected) setConnectedOnce(true);
	}, [agentWorking, reachedConnected]);

	const runAction = useCallback(async (key: "restore" | "retry", action: () => Promise<void>) => {
		setBusyAction(key);
		try { await action(); }
		catch (error) {
			haptics.error();
			Alert.alert(key === "restore" ? "Couldn't restore this session" : "Couldn't start this session", cloudErrorMessage(error));
		}
		finally { setBusyAction(null); }
	}, []);
	const restore = useCallback(() => {
		void runAction("restore", async () => {
			await getAppState().restore(sessionId, CLOUD_HOST_ID);
			await conversation.refresh();
		});
	}, [conversation, getAppState, runAction, sessionId]);
	const retryStart = useCallback(() => {
		// The list is read again whether or not the retry worked, so it never
		// keeps the state from before the retry.
		void runAction("retry", async () => {
			try { await conversation.retryStartup(); } finally { await cloud.refreshSessions(); }
		});
	}, [cloud, conversation, runAction]);

	// Switching the session between Chat and Terminal UI, as a machine
	// session's screens do and the desktop's switch asks Cloud. A finished
	// switch reads the session again, which moves this screen to the new view.
	// A guest is always refused a switch, so the desktop doesn't offer one.
	const interfaceBackend = useMemo(() => orgId && !terminated && !isShared ? cloudInterfaceTransitionBackend(client, orgId) : null, [client, isShared, orgId, terminated]);
	const { refresh: refreshConversation } = conversation;
	const { refreshSessions } = cloud;
	const readSwitchedSession = useCallback(async () => {
		await Promise.all([refreshConversation(), refreshSessions()]);
	}, [refreshConversation, refreshSessions]);
	const interfaceSwitch = useInterfaceTransitionWith(interfaceBackend, sessionId, readSwitchedSession);
	// The turn its agent's own usage limit holds: Resume runs it now, auto-resume at the reset.
	const heldLimit = Boolean(session?.agentUsageLimit) && !readOnly && !terminated;
	const switchTarget = tui ? "tui" as const : "chat" as const;
	const switchTo = tui ? "chat" as const : "tui" as const;
	// The same route switches the session's agent (a transition naming a
	// `targetHarness`), keeping its interface: that one reads as the
	// transcript's "Switching" line, so the interface switch's card, banner and
	// notice below are for a switch of interface only.
	const anyTransition = interfaceSwitch.transition;
	const agentSwitchRunning = runningAgentSwitch(anyTransition);
	const transition = agentSwitchTargetOf(anyTransition) ? undefined : anyTransition;
	const switchActive = mobileInterfaceTransitionIsActive(transition);
	// Holds the card until this screen shows the new interface (Cloud drops a finished switch from its status).
	const handoff = useCloudSwitchHandoff(transition, switchTarget, readSwitchedSession);
	const chatBusy = Boolean(snapshot?.turns.some((turn) => turn.state === "running" || turn.state === "queued"));
	// From the tap until Cloud answers with the switch, the card is already up.
	const [launchingSwitch, setLaunchingSwitch] = useState(false);
	const switchSourceBusy = tui ? Boolean(session && cloudTerminalBusy(session)) : chatBusy;
	// The card covers the screen from the tap; a banner says it only while a
	// drain waits on the agent's turn, with the conversation still readable.
	const switchCardShown = cloudSwitchCovers(transition, { launching: launchingSwitch, sourceBusy: switchSourceBusy }) || handoff.pending;
	// Opening the session is timed until its conversation or its agent's terminal
	// output shows, and is not covered by the switch card.
	useSessionContentShown((current === "agent" ? agentOutputShown : Boolean(snapshot)) && !switchCardShown);
	const switchRecovery = mobileInterfaceTransitionRecoveryMessage(transition);
	const notice = switchActive || !cloudSwitchNoticeShown(transition) ? undefined : switchNotice(transition);
	const canSwitch = !terminated && (Boolean(interfaceSwitch.status?.supported) || switchActive);
	const switching = interfaceSwitch.starting || launchingSwitch || switchActive || handoff.pending || Boolean(agentSwitchRunning);
	// Terminal UI starts on the model and effort chosen in the chat, as the desktop's switch sends them.
	const chosenModel = conversation.settings.model;
	const chosenEffort = conversation.settings.reasoningEffort;
	// `cover`: put the card up now. Not for "Finish, then switch", whose banner waits on the turn.
	const startSwitch = useCallback(async (policy: "drain" | "interrupt", cover = true) => {
		if (cover) setLaunchingSwitch(true);
		try {
			await interfaceSwitch.start(switchTo, policy, { model: chosenModel, reasoningEffort: chosenEffort });
		} catch (error) {
			Alert.alert("Couldn't switch interface", cloudErrorMessage(error));
		} finally {
			setLaunchingSwitch(false);
		}
	}, [chosenEffort, chosenModel, interfaceSwitch, switchTo]);
	// Work in flight is finished or stopped first, as the person chooses.
	const askSwitchPolicy = useCallback(() => {
		Alert.alert(`Switch to ${interfaceModeName(switchTo)}?`, "Keep the same Orchestrator session, worktree, and native agent conversation.", [
			{ text: `Keep ${interfaceModeName(switchTarget)}`, style: "cancel" },
			{ text: "Finish, then switch", onPress: () => void startSwitch("drain", false) },
			{ text: "Stop and switch", style: "destructive", onPress: () => void startSwitch("interrupt") },
		]);
	}, [startSwitch, switchTarget, switchTo]);
	const switchOrgId = orgId;
	const requestSwitch = useCallback(() => {
		if (switching || !switchOrgId) return;
		haptics.tap();
		if (switchTo === "tui") {
			if (chatBusy) askSwitchPolicy();
			else void startSwitch("drain");
			return;
		}
		// From Terminal UI the list can lag what was typed in the terminal: read
		// the session first. An idle terminal is stopped directly (cloudTerminalBusy).
		setLaunchingSwitch(true);
		void client.getSession(switchOrgId, sessionId).then(
			({ session: latest }) => {
				if (cloudTerminalBusy(latest)) {
					setLaunchingSwitch(false);
					askSwitchPolicy();
				} else void startSwitch("interrupt");
			},
			() => { setLaunchingSwitch(false); askSwitchPolicy(); },
		);
	}, [askSwitchPolicy, chatBusy, client, sessionId, startSwitch, switchOrgId, switchTo, switching]);
	const cancelSwitch = useCallback(() => void interfaceSwitch.cancel().catch(() => {}), [interfaceSwitch]);
	const [recheckingSwitch, setRecheckingSwitch] = useState(false);
	const recheckSwitch = useCallback(async () => {
		setRecheckingSwitch(true);
		try { await interfaceSwitch.refresh(); } finally { setRecheckingSwitch(false); }
	}, [interfaceSwitch]);
	// Switching the session's agent from the composer's model menu ("Other
	// agents"), as the desktop's Cloud chat does: only for its creator, to the
	// agents Cloud can switch to that run in Chat and that this person is signed
	// in to. A pick only records the agent; the next message starts the switch
	// (letting any turn finish first) and goes to the new agent, which answers it.
	const agentSwitchOffered = cloudAgentSwitchAllowed({
		createdByUserId: session?.createdByUserId,
		meUserId: cloud.me?.user.id,
		shared: isShared,
		terminated,
		chat: !tui,
	});
	const agentSwitchable = cloud.me?.agentSwitchHarnesses;
	const { chatHarnesses, connections } = cloud;
	const switchAgents = useMemo(
		() => agentSwitchOffered ? cloudAgentSwitchTargets({ switchable: agentSwitchable, chatHarnesses, connections, current: harness }) : undefined,
		[agentSwitchOffered, agentSwitchable, chatHarnesses, connections, harness],
	);
	const agentSwitchMenu = useCloudAgentSwitchMenu({ client, orgId, agents: switchAgents });
	const [chosenSwitch, setChosenSwitch] = useState<PendingAgentSwitch>();
	const pendingSwitch = pendingSwitchFor(chosenSwitch, harness || undefined);
	useEffect(() => {
		if (chosenSwitch && chosenSwitch.harness === harness) setChosenSwitch(undefined);
	}, [chosenSwitch, harness]);
	useEffect(() => { setChosenSwitch(undefined); }, [sessionId]);
	// The agent a started switch hands the session to, until the session reads
	// as that agent: Cloud drops a finished switch from its status before then,
	// and the old agent's settings still show.
	const [switchedTo, setSwitchedTo] = useState<string>();
	const runningSwitchTarget = agentSwitchTargetOf(agentSwitchRunning);
	useEffect(() => { if (runningSwitchTarget) setSwitchedTo(runningSwitchTarget); }, [runningSwitchTarget]);
	useEffect(() => {
		if (switchedTo && agentSwitchSettled(switchedTo, harness || undefined, anyTransition)) setSwitchedTo(undefined);
	}, [anyTransition, harness, switchedTo]);
	useEffect(() => { setSwitchedTo(undefined); }, [sessionId]);
	// Refused while the agent works or any switch runs, as on the desktop.
	const agentSwitchBlocked = Boolean(turnLifecycle?.runningTurnId) || Boolean(agentSwitchRunning) || Boolean(switchedTo)
		|| interfaceSwitch.starting || launchingSwitch || switchActive || handoff.pending;
	const otherAgents = useMemo(
		() => agentSwitchMenu ? { ...agentSwitchMenu, pending: pendingSwitch, disabled: agentSwitchBlocked, onPick: setChosenSwitch } : undefined,
		[agentSwitchBlocked, agentSwitchMenu, pendingSwitch],
	);
	const startAgentSwitch = useCallback(async (pick: PendingAgentSwitch) => {
		try {
			const model = requestedSwitchModel(pick.model);
			const catalog = model && orgId ? await agentModelCatalog(client, orgId, pick.harness).catch(() => undefined) : undefined;
			const unavailable = catalog && cloudCatalogModels(catalog).find((item) => item.id === model)?.unavailableReason;
			if (unavailable) throw new Error(unavailable);
			await interfaceSwitch.start("chat", "drain", { targetHarness: pick.harness, model });
			setSwitchedTo(pick.harness);
		} catch (error) {
			// Nothing was sent: the composer keeps the draft and says why.
			throw new AoError("CLOUD_AGENT_SWITCH_FAILED", `Couldn't switch to ${cloudAgentLabel(pick.harness)}. ${cloudErrorMessage(error)}`);
		} finally {
			setChosenSwitch(undefined);
		}
	}, [client, interfaceSwitch, orgId]);
	// A finished switch reads the session again: its agent, and that agent's models.
	const runningSwitchId = agentSwitchRunning?.id;
	const watchedSwitch = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (runningSwitchId) { watchedSwitch.current = runningSwitchId; return; }
		if (!watchedSwitch.current) return;
		watchedSwitch.current = undefined;
		void readSwitchedSession().catch(() => {});
	}, [readSwitchedSession, runningSwitchId]);
	const agentNotice = agentSwitchNotice(anyTransition);
	// A Switched line names each side's model from Cloud's catalog for that agent, not the paired machine's.
	const switchModels = useMemo<SwitchModelSource | null>(() => orgId
		? (agent) => agentModelCatalog(client, orgId, agent).then((catalog) => cloudModelCatalog(agent, catalog).models)
		: null, [client, orgId]);
	const shownSnapshot = useMemo(() => snapshot ? withRunningAgentSwitch(snapshot, agentSwitchRunning) : snapshot, [agentSwitchRunning, snapshot]);
	const [readingSwitched, setReadingSwitched] = useState(false);
	const retryHandoff = useCallback(async () => {
		setReadingSwitched(true);
		try { await readSwitchedSession(); } catch { /* the card stays with Retry */ } finally { setReadingSwitched(false); }
	}, [readSwitchedSession]);

	// Files go up to the session when the message is sent, where the
	// organization's plan takes them; a sent one shows from a copy kept on the phone.
	// A shared session takes no files, as the desktop offers none
	// (sessionAttachmentLimit says why).
	const attachmentLimit = sessionAttachmentLimit({ shared: isShared, orgId, activeOrg: org, organizations: cloud.me?.organizations });
	const fileSource = useMemo(() => orgId
		? (file: MessageFile) => cloudAttachmentUri(client, orgId, sessionId, file)
		: null, [client, orgId, sessionId]);
	const { send: sendMessage, steer: steerTurn } = conversation;
	const sendUntracked = useCallback(async (text: string, images?: ChatImage[], resources?: ChatResource[], excerpts?: ChatExcerpt[]) => {
		const sources = composerUploadSources(images, resources, cloudUploadDeps.readBytes);
		if (sources.length && (!attachmentLimit || !orgId)) throw new AoError("CLOUD_ATTACHMENTS_UNAVAILABLE", "This organization's plan doesn't take attachments.");
		if (sources.length > MAX_CLOUD_ATTACHMENTS) throw new AoError("CLOUD_ATTACHMENTS_TOO_MANY", `A message can carry up to ${MAX_CLOUD_ATTACHMENTS} files.`);
		refuseAmbiguousMention(text, bots);
		const mentions = mentionedBots(text, bots);
		if (mentions.length && (pendingSwitch || agentSwitchRunning || switchedTo)) throw new AoError("BOT_MENTION_DURING_SWITCH", BOT_MENTION_SWITCH_COPY);
		const attachmentIds: string[] = [];
		for (const source of sources) {
			const uploaded = await uploadCloudSource(client, { orgId: orgId!, sessionId }, source, attachmentLimit!, cloudUploadDeps.sha256);
			attachmentIds.push(uploaded.id);
		}
		// A picked agent takes over first; the message waits for it. One sent
		// while a switch still runs (a retry after its first send failed), or
		// before the switched session is read, is the new agent's too.
		const afterSwitch = Boolean(pendingSwitch) || Boolean(agentSwitchRunning) || Boolean(switchedTo);
		if (pendingSwitch) await startAgentSwitch(pendingSwitch);
		await sendMessage(text, attachmentIds, { ...leaseGrant(leaseRef.current), ...(afterSwitch ? { afterSwitch } : {}), ...(excerpts?.[0] ? { excerpt: excerpts[0] } : {}), ...(mentions.length ? { mentions } : {}) });
		leaseRef.current.sent();
		return `${Date.now()}`;
	}, [agentSwitchRunning, attachmentLimit, bots, client, orgId, pendingSwitch, sendMessage, sessionId, startAgentSwitch, switchedTo]);
	// Each message from the composer counts once, delivered or not (messagesSent.ts).
	const send = useCallback(
		(...args: Parameters<typeof sendUntracked>) => trackMessageSent("chat", () => sendUntracked(...args)),
		[sendUntracked],
	);
	// An orchestrator's chat shows a sent message before the Cloud has it, as a machine's does.
	const [sendAnchor, setSendAnchor] = useState<SendAnchor | undefined>(undefined);
	const sendClosesKeyboard = useRef(false);
	const beginLeaseSend = lease.beginSend;
	const noteSendStart = useCallback((closes: boolean) => {
		sendClosesKeyboard.current = closes;
		beginLeaseSend();
	}, [beginLeaseSend]);
	const hasFace = Boolean(orchestratorFace);
	const sendFromComposer = useCallback(async (...args: Parameters<typeof send>) => {
		if (!hasFace || !snapshot) return send(...args);
		const [text, images, resources, excerpts] = args;
		const shown = !images?.length && !resources?.length && !excerpts?.length && !sendWaitsInQueue(snapshot) ? text : undefined;
		const at = Date.now();
		const change = (next: (anchor: SendAnchor) => SendAnchor | undefined) => setSendAnchor((anchor) => anchor?.at === at ? next(anchor) : anchor);
		setSendAnchor({ conversationId: snapshot.conversationId, after: newestSequence(snapshot.items), at, kind: "send", text: shown, closesKeyboard: sendClosesKeyboard.current });
		try {
			const id = await send(...args);
			setTimeout(() => change((anchor) => ({ ...anchor, text: undefined })), OPTIMISTIC_SETTLED_MS);
			return id;
		} catch (error) {
			change(() => undefined);
			throw error;
		}
	}, [hasFace, send, snapshot]);
	const canAnswer = hasFace && Boolean(snapshot) && !terminated && !readOnly && !tui && !lease.locked && !mobileInterfaceTransitionIsBusy(transition);
	const reactTo = useCallback(async (emoji: string, excerpt: ChatExcerpt) => {
		try {
			const afterSwitch = Boolean(agentSwitchRunning) || Boolean(switchedTo);
			await trackMessageSent("chat", () => sendMessage(emoji, [], { ...leaseGrant(leaseRef.current), ...(afterSwitch ? { afterSwitch } : {}), excerpt }));
			leaseRef.current.sent();
		} catch (error) {
			if (!isAbortError(error)) Alert.alert("Couldn't react", cloudErrorMessage(error));
			throw error;
		}
	}, [agentSwitchRunning, sendMessage, switchedTo]);
	const [quoteRequest, setQuoteRequest] = useState<ResponseQuoteRequest>();
	const requestSequence = useRef<number | undefined>(undefined);
	const replyTo = useCallback(({ text, ...source }: ChatExcerpt) => {
		setDismissedRequest(requestSequence.current);
		setQuoteRequest({ id: source.id!, text, source, composerKey: sessionId });
	}, [sessionId]);
	const quoteHandled = useCallback((id: string) => setQuoteRequest((current) => current?.id === id ? undefined : current), []);
	const messageActions = useMessageActions({ on: hasFace, items: snapshot?.items, storageKey: `cloud.${sessionId}`, newId: Crypto.randomUUID, onReact: canAnswer ? reactTo : undefined, onReply: canAnswer ? replyTo : undefined });
	useSwipeToReply(canAnswer);
	const showMessage = useCallback((source: MessageSource) => messageActions?.finder.show?.(source), [messageActions?.finder]);
	const queuedActions = queuedMessageActions({ shared: isShared, orgId, activeOrg: org, organizations: cloud.me?.organizations, canWrite: !readOnly && !terminated });
	// A picked agent takes the next message, so a Continue to the running one would be left waiting.
	const again = useTurnsAgain(snapshot, queuedActions.retry || queuedActions.continue);
	const turnsAgain = useMemo<TurnsAgain>(() => ({
		retryable: queuedActions.retry ? again.retryable : new Set(),
		...(queuedActions.continue && !pendingSwitch ? { continuableId: again.continuableId } : {}),
	}), [again, pendingSwitch, queuedActions.continue, queuedActions.retry]);
	const againRef = useRef(conversation);
	againRef.current = conversation;
	const limitedTurnId = heldLimit && snapshot ? usageLimitedTurn(snapshot)?.id : undefined;
	const turnRecovery = useMemo<TurnRecovery | null>(() => orgId ? {
		limitedTurnId,
		resume: async (turnId) => {
			await client.resumeAgentUsageLimit(orgId, sessionId, turnId);
			await readSwitchedSession();
		},
		setAutoResume: async (turnId, enabled) => {
			await client.setAgentUsageLimitAutoResume(orgId, sessionId, turnId, enabled);
			await readSwitchedSession();
		},
		again: turnsAgain,
		retry: async (turnId) => {
			await againRef.current.retryTurn(turnId, leaseGrant(leaseRef.current));
			leaseRef.current.sent();
		},
		continueTurn: async (turnId) => {
			await againRef.current.continueTurn(turnId, leaseGrant(leaseRef.current));
			leaseRef.current.sent();
		},
		accountLabel: () => undefined,
	} : null, [client, limitedTurnId, orgId, readSwitchedSession, sessionId, turnsAgain]);
	const { promoteQueuedTurn: steerQueued, cancelQueuedTurn: deleteQueued } = conversation;
	const promoteQueuedTurn = useCallback(async (turnId: string) => {
		try {
			await steerQueued(turnId, leaseGrant(leaseRef.current));
			leaseRef.current.sent();
		} catch (error) {
			// A wait the chat's closing ended is no failure.
			if (!isAbortError(error)) Alert.alert("Couldn't steer the message", cloudErrorMessage(error));
			throw error;
		}
	}, [steerQueued]);
	const cancelQueuedTurn = useCallback(async (turnId: string) => {
		try {
			await deleteQueued(turnId);
		} catch (error) {
			// A wait the chat's closing ended is no failure.
			if (!isAbortError(error)) Alert.alert("Couldn't delete the message", cloudErrorMessage(error));
			throw error;
		}
	}, [deleteQueued]);
	// Whose turn is whose, where several people write: a message names its author unless it is the reader's own.
	const ownTurns = useMemo(() => new Set(collaboration ? snapshot?.items.flatMap((item) => item.kind === "message" && item.role === "user" && item.origin === "human" && item.turnId && !item.authorName ? [item.turnId] : []) : []), [collaboration, snapshot?.items]);
	const directsEveryTurn = !collaboration || collaboration.steer === "any";
	const steerable = Boolean(turnLifecycle?.runningTurnId) && Boolean(snapshot?.capabilities?.includes("steer"));
	const waitingInChat = together.shared;
	const besideComposer = collaboration && !waitingInChat ? { steer: mayWrite && collaboration.steer !== "none", delete: mayWrite } : queuedActions;
	const directsQueued = useCallback((turnId: string) => directsEveryTurn || ownTurns.has(turnId), [directsEveryTurn, ownTurns]);
	const sentTurnId = startup?.openingTurnId ?? turnLifecycle?.nextTurnId;
	const waitingTurns = JSON.stringify(waitingInChat ? snapshot?.turns.flatMap((turn) => {
		if (turn.state !== "queued" || turn.id === sentTurnId) return [];
		const mine = !readOnly && directsQueued(turn.id);
		return [[turn.id, { steering: Boolean(turn.steering), steer: mine && steerable && collaboration?.steer !== "none", delete: mine }]];
	}) : undefined);
	// Read back from its own text, so a reply streaming in leaves the rows alone.
	const waitingMessages = useMemo<WaitingMessages | undefined>(() => waitingTurns
		? { turns: new Map(JSON.parse(waitingTurns)), steer: promoteQueuedTurn, delete: cancelQueuedTurn }
		: undefined, [cancelQueuedTurn, promoteQueuedTurn, waitingTurns]);
	const steer = useCallback(async (text: string) => {
		// A picked agent takes the next message, so it starts the switch as a send does
		// (and is counted there).
		if (pendingSwitch) return send(text);
		refuseAmbiguousMention(text, bots);
		// A steer with no turn left to join is sent as a message: the new agent's, after a switch.
		const afterSwitch = Boolean(agentSwitchRunning) || Boolean(switchedTo);
		return trackMessageSent("chat", async () => {
			await steerTurn(text, { ...leaseGrant(leaseRef.current), ...(afterSwitch ? { afterSwitch } : {}) });
			leaseRef.current.sent();
			return `${Date.now()}`;
		});
	}, [agentSwitchRunning, bots, pendingSwitch, send, steerTurn, switchedTo]);

	// The worker's Plan mode (Claude Code), as a switch among the composer's settings.
	const planOn = Boolean(conversation.settings.plan);
	const configOptions = useMemo<ChatConfigOption[] | undefined>(() => conversation.planAvailable ? [{
		id: PLAN_OPTION_ID,
		name: "Plan mode",
		description: "The agent plans first and changes nothing",
		type: "boolean" as const,
		currentBoolean: planOn,
		choices: [],
	}] : undefined, [conversation.planAvailable, planOn]);
	const { chooseSettings, settings } = conversation;
	const chooseOption = useCallback(async (id: string, value: { value: string } | { enabled: boolean }) => {
		if (!("enabled" in value)) return configOptions ?? [];
		if (id === PLAN_OPTION_ID) await chooseSettings({ ...settings, plan: value.enabled });
		return (configOptions ?? []).map((option) => option.id === id ? { ...option, currentBoolean: value.enabled } : option);
	}, [chooseSettings, configOptions, settings]);
	const chooseTurnSettings = useCallback((next: TurnSettings) => chooseSettings({ ...settings, ...next }), [chooseSettings, settings]);

	const decide = useCallback(async (requestId: string, decisionId: string) => {
		if (readOnly) {
			Alert.alert("Only people who can write here answer", "This session was shared with you to watch.");
			return;
		}
		setDeciding(true);
		try { await conversation.decide(requestId, decisionId); }
		catch (error) { Alert.alert("Couldn't answer", cloudErrorMessage(error)); }
		finally { setDeciding(false); }
	}, [conversation, readOnly]);
	const { resolveInput: sendAnswer } = conversation;
	const resolveInput = useCallback(async (requestId: string, action: InputResponse["action"], content?: Record<string, unknown>) => {
		if (readOnly) throw new AoError("CLOUD_CHAT_INPUT_READ_ONLY", "Only people who can write here answer.");
		await sendAnswer(requestId, action, content);
	}, [readOnly, sendAnswer]);

	// The blocking request takes the composer's place until it is answered.
	const askedByOthers = (turnId: string | undefined) => Boolean(snapshot?.items.some((item) => item.kind === "message" && item.role === "user" && item.turnId === turnId));
	const isOwn = (turnId: string | undefined) => Boolean(turnId && ownTurns.has(turnId));
	const mayBeOwn = (turnId: string | undefined) => directsEveryTurn || isOwn(turnId) || !askedByOthers(turnId);
	const openRequests = snapshot?.items.filter((item) => item.kind === "activity" && item.status === "pending" && (item.activityKind === "approval" || item.activityKind === "user_input")) ?? [];
	const chatQuestion = questionInChat(snapshot ?? undefined, Boolean(orchestratorFace), new Set(openRequests.filter((item) => !mayBeOwn(askingTurn(item))).map((item) => item.sequence)));
	const requestAmong = (answerable: (turnId: string | undefined) => boolean) => requestDockModel(snapshot ? {
		...snapshot,
		items: snapshot.items.filter((item) => item.kind !== "activity" || item.status !== "pending" || answerable(askingTurn(item))),
	} : undefined, { approval: deciding, input: false, inputInChat: Boolean(chatQuestion) });
	// Someone else's request never hides one this person may answer, or may turn out to.
	const request = (directsEveryTurn ? null : requestAmong(isOwn) ?? requestAmong(mayBeOwn)) ?? requestAmong(() => true);
	requestSequence.current = request?.sequence;
	const requestDismissed = request ? dismissedRequest === request.sequence : false;
	// Only whoever sent a turn's message, and the owner, answer what it asks for.
	const requested = request ? snapshot?.items.find((item) => item.sequence === request.sequence) : undefined;
	const requestTurnId = askingTurn(requested);
	// A long turn's message can be above the loaded history: who sent it is read on its own.
	const directedTurnId = requestTurnId ?? askingTurn(chatQuestion) ?? turnLifecycle?.runningTurnId ?? undefined;
	const authorLoaded = snapshot?.items.some((item) => item.kind === "message" && item.role === "user" && item.turnId === directedTurnId);
	const sentEarlier = useSentEarlier({ client, orgId, sessionId, me, turnId: directsEveryTurn || authorLoaded ? undefined : directedTurnId, before: snapshot?.items.find((item) => item.turnId === directedTurnId)?.sequence ?? requested?.sequence });
	const directsTurn = (turnId: string) => directsEveryTurn || ownTurns.has(turnId) || (sentEarlier && turnId === directedTurnId);
	const othersRequestsKey = openRequests.filter((item) => !directsTurn(askingTurn(item) ?? "")).map((item) => item.sequence).join();
	const othersRequests = useMemo(() => othersRequestsKey ? new Set(othersRequestsKey.split(",").map(Number)) : undefined, [othersRequestsKey]);
	const waitingFor = request && !directsEveryTurn && !(requestTurnId && directsTurn(requestTurnId))
		? answererNames(snapshot?.items ?? [], requestTurnId, together.people.find((person) => person.userId === conversation.session?.createdByUserId)?.name)
		: undefined;
	const answeredBelow = request && (waitingFor || (!requestDismissed && request.canAnswerInline)) ? request.sequence : undefined;
	const cardShowing = Boolean(request && !requestDismissed && !waitingFor);
	useLayoutEffect(() => {
		composerIsCard.current = cardShowing;
		navigation.setOptions({ gestureEnabled: !cardShowing });
	}, [cardShowing, navigation]);

	// "41 free min left", the desktop's chip beside the title, short enough for the bar.
	const faceWorking = Boolean(orchestratorFace) && focused && agentWorking && !request && !chatQuestion;
	const freeHourLeft = freeHour && !freeHourPaused ? freeHourShortLabel(freeHour.minutesLeft) : undefined;
	useLayoutEffect(() => {
		navigation.setOptions({
			headerTitle: () => (
				<ConversationTitle
					title={title || "Cloud session"}
					// The project, as a local chat's bar reads; the logo names the agent
					// and the dot its state (the sandbox's own steps are banners below).
					// A shared session also says what this person may do in it, as the
					// desktop's access tag does ("Can watch · via Platform").
					subtitle={[standaloneAgent ? "Standalone" : orchestratorFace ? "Cloud" : projectName ?? "Cloud", accessLabel, freeHourLeft].filter(Boolean).join(" · ")}
					harness={harness || undefined}
					state={headerState}
					face={orchestratorFace?.look}
					working={faceWorking}
				/>
			),
		});
	}, [accessLabel, faceWorking, freeHourLeft, harness, headerState, navigation, orchestratorFace, projectName, standaloneAgent, title]);
	// The conversation scrolls up under a clear bar, as a local chat's does.
	useLayoutEffect(() => {
		if (!CLEAR_HEADER) return;
		navigation.setOptions({ headerTransparent: true, headerStyle: SYSTEM_GLASS_HEADER ? undefined : { backgroundColor: "transparent" } });
		return () => navigation.setOptions({ headerTransparent: false, headerStyle: stackScreenOptions(t).headerStyle });
	}, [navigation, t]);

	// What the actions sheet shows, as plain values, so a poll that changes
	// nothing it shows does not rebuild it.
	const pinned = (listed ?? session)?.pinned === true;
	const pr = session?.prs?.find((item) => item.state === "open" || item.state === "draft") ?? session?.prs?.[0];
	const prNumber = pr?.number;
	// Every PR the session raised, as a chip over the composer (one opens its
	// review, several a list), with each one's title and checks once Cloud has answered.
	const sessionRow = useMemo(() => session ? cloudSessionRow(session) : undefined, [session]);
	const hasPullRequests = Boolean(sessionRow && (sessionRow.prs?.length || sessionRow.pr));
	const reviewSummaries = useCloudPRSummaries(hasPullRequests && session ? [session.id] : NO_IDS);
	const pullRequests = useSessionPullRequests(sessionRow, (number) => session ? reviewSummaries.summaryFor(session.id, number) : undefined, CLOUD_HOST_ID);
	// The ⋯ menu's "Pull requests" asks the composer for the list. From the
	// agent's terminal, where there is no composer, it shows the chat first.
	const showChat = useCallback(() => setView("chat"), []);
	const pullRequestList = usePullRequestListRequest(current === "chat" && Boolean(snapshot), showChat);
	const hasSession = Boolean(session);
	// Its artifact files open from "⋯" where the organization has artifacts.
	// A shared session lists its artifact count only where its organization has artifacts.
	const artifactsOffered = isShared ? Boolean(session?.artifactCount) : Boolean((org?.offering ?? cloud.me?.offering)?.artifacts);
	const artifactCount = session?.artifactCount;
	// Share session, as the desktop offers it: only the session's own
	// organization shares it, once Cloud offers sharing there, and not an
	// orchestrator (whose sharing is its project's) nor an automation run
	// (shared only to watch): both still share from the desktop.
	const canShare = Boolean(session && orgId && !isShared && !terminated && org?.id === orgId &&
		org.offering?.features.includes(SHARE_FEATURE) && session.kind !== "orchestrator" && !session.automationRunId);
	const menuGroups = useMemo(() => hasSession ? cloudSessionMenuGroups({
		terminated,
		pinned,
		canShowAgentTerminal: tui && current === "chat",
		interfaceSwitch: canSwitch ? { to: switchTo, switching } : undefined,
		pullRequest: prNumber === undefined ? undefined : { number: prNumber },
		projectName,
		artifactCount: artifactsOffered ? artifactCount : undefined,
		shared: isShared,
		canShare,
	}) : undefined, [artifactCount, artifactsOffered, canShare, canSwitch, current, hasSession, isShared, pinned, prNumber, projectName, switchTo, switching, terminated, tui]);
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

	const archive = useCallback(() => {
		haptics.warning();
		Alert.alert(ARCHIVE_CLOUD_SESSION_CONFIRM.title, ARCHIVE_CLOUD_SESSION_CONFIRM.message, [
			{ text: ARCHIVE_CLOUD_SESSION_CONFIRM.cancel, style: "cancel" },
			// Leave first, as a local chat does: the board is where its row goes.
			{ text: ARCHIVE_CLOUD_SESSION_CONFIRM.confirm, style: "destructive", onPress: () => {
				backOr(router);
				void getAppState().kill(sessionId, CLOUD_HOST_ID).catch((error: unknown) => Alert.alert("Couldn't archive this session", cloudErrorMessage(error)));
			} },
		]);
	}, [getAppState, router, sessionId]);

	// Each item's work, read when it is chosen.
	const menuActions: Partial<Record<ConversationMenuAction, () => void>> = {
		shell: () => router.push({ pathname: "/cloud/terminal", params: { sessionId, kind: "workspace" } }),
		browser: () => router.push({ pathname: "/cloud/browser", params: { sessionId } }),
		share: () => {
			if (!orgId || !session) return;
			router.push({ pathname: "/cloud/share-session", params: { sessionId, orgId, projectId: session.projectId, title } });
		},
		agent_terminal: () => setView("agent"),
		project: () => {
			if (!project) return;
			router.push({ pathname: "/project/[id]", params: { id: project.id, hostId: CLOUD_HOST_ID, ...(isShared ? { orgId: project.orgId } : {}) } });
		},
		pin: () => void getAppState().setWorkerPinned(sessionId, !pinned, CLOUD_HOST_ID).then(() => haptics.success(), (error: unknown) => {
			haptics.error();
			Alert.alert("Couldn't update pin", cloudErrorMessage(error));
		}),
		artifacts: () => router.push({ pathname: "/artifacts/[sessionId]", params: { sessionId, title, hostId: CLOUD_HOST_ID } }),
		pull_requests: () => {
			const action = pullRequestMenuAction(pullRequests?.rows.length ?? 0);
			if (action === "review" && pullRequests) openPage(reviewRouteForPR(sessionId, pullRequests.lead, CLOUD_HOST_ID));
			else if (action === "list") pullRequestList.ask();
		},
		delete: archive,
		restore,
		switch_tui: requestSwitch,
		switch_chat: requestSwitch,
	};
	const menuActionsRef = useRef(menuActions);
	menuActionsRef.current = menuActions;
	const openActions = useCallback(() => {
		const groups = latestMenuGroups.current;
		if (!groups) return;
		// The sheet takes the keyboard's place rather than opening under it.
		Keyboard.dismiss();
		router.push(chatSheetRoute({ kind: "conversation-actions", title, groups, subscribeGroups: subscribeMenuGroups, onSelect: (action) => menuActionsRef.current[action]?.() }));
	}, [router, subscribeMenuGroups, title]);
	const headerItems = useMemo(() => hasSession ? (
		<Stack.Toolbar placement="right">
			<Stack.Toolbar.Button icon={toolbarIcon("more")} accessibilityLabel="Session actions" onPress={openActions} />
		</Stack.Toolbar>
	) : null, [hasSession, openActions]);

	// An `ao://sessions/…` link (an orchestrator naming the worker it spawned)
	// opens that session's chat here, as the local chat does; any other link
	// goes to the browser, or GitHub's app for a GitHub page.
	const beginLinkOpen = useFocusedRequest(sessionId, navigation);
	const openLink = useCallback((url: string) => {
		const current = beginLinkOpen();
		const target = sessionLink(url);
		if (target) {
			// A session a shared one names is its organization's too.
			router.push({ pathname: "/session/[id]", params: { id: target.sessionId, projectId: target.projectId, hostId: CLOUD_HOST_ID, ...(isShared && orgId ? { orgId } : {}) } });
			return;
		}
		const artifact = artifactLink(url);
		if (artifact) {
			const openArtifact = () => router.push({ pathname: "/artifact/[sessionId]", params: { sessionId: artifact.sessionId, path: artifact.path, hostId: CLOUD_HOST_ID } });
			if (!orgId || orgId === org?.id || artifact.sessionId === sessionId) {
				openArtifact();
				return;
			}
			void client.getSession(orgId, artifact.sessionId).then(
				() => {
					if (!current()) return;
					rememberSessionOrg(artifact.sessionId, orgId);
					openArtifact();
				},
				(cause) => {
					if (!current()) return;
					if (cause instanceof CloudError && (cause.status === 404 || cause.status === 403)) openArtifact();
					else Alert.alert("Couldn't open this artifact", cloudErrorMessage(cause));
				},
			);
			return;
		}
		void openGitHub(url);
	}, [beginLinkOpen, client, isShared, org?.id, orgId, router, sessionId]);
	// git's totals, re-read when a turn reports edits. Only while the sandbox
	// runs: the read goes to its worker, and would wake a paused one.
	const lastTurn = snapshot?.turns.at(-1);
	const changeSignal = `${changedPathCount(snapshot?.turns)}:${lastTurn?.id ?? ""}:${lastTurn?.state ?? ""}:${lastTurn?.diff?.files.length ?? 0}`;
	const filesBackend = useMemo(() => orgId ? cloudFilesBackend(client, orgId) : null, [client, orgId]);
	// Every surface that shows the agent changed files opens them, as a local
	// chat's does: the turn's changed-files card, the composer's chip, and a
	// reply's file links. Cloud has no route that places an absolute path, so
	// one is found by its name and matched to the worktree path it ends with;
	// it opens only if it is still the latest file action on this chat.
	const workspaceLive = Boolean(session?.runtimeConnected && !session.isTerminated);
	// A bare name in a reply (`README.md:3`) is a link only when the worktree has
	// that file: each name is searched once, while the sandbox runs (a search
	// would wake a paused one), and matched exactly or to the one file by that name.
	const [bareFiles, setBareFiles] = useState<Readonly<Record<string, string | null>>>({});
	const bareLookups = useRef(new Set<string>());
	const fileOpenRequest = useRef(0);
	const fileOpenStillHere = useStillHere(sessionId, () => navigation.isFocused?.() !== false);
	const filesNavigation = useMemo<FilesNavigation>(() => ({
		openChanges: () => {
			fileOpenRequest.current++;
			router.push(filesRoute(sessionId, CLOUD_HOST_ID, title));
		},
		openFile: (path, previousPath, line) => {
			const request = ++fileOpenRequest.current;
			if (!filesBackend || !isAbsoluteFileReference(path)) {
				router.push(fileRoute(sessionId, path, CLOUD_HOST_ID, previousPath, line));
				return;
			}
			const here = fileOpenStillHere();
			const current = () => request === fileOpenRequest.current && here();
			const name = path.slice(path.lastIndexOf("/") + 1);
			// The changed files too: a turn's card names files it deleted, which a
			// search of the worktree no longer finds.
			void Promise.all([
				filesBackend.search(sessionId, name),
				filesBackend.manifest(sessionId).catch(() => null),
			]).then(([{ results }, manifest]) => {
				if (!current()) return;
				const found = matchAbsoluteFile(path, [...results.map((result) => result.path), ...(manifest?.files.map((file) => file.path) ?? [])]);
				if (found) router.push(fileRoute(sessionId, found, CLOUD_HOST_ID, previousPath, line));
				else Alert.alert("Outside this session", `${path} isn't in this session's worktree.`);
			}, () => {
				if (current()) Alert.alert("Couldn't open this file", `${path} couldn't be found in this session.`);
			});
		},
		bareFile: (name) => workspaceLive && filesBackend ? bareFiles[name] : null,
		wantBareFile: (name) => {
			if (!workspaceLive || !filesBackend || bareLookups.current.has(name)) return;
			bareLookups.current.add(name);
			void filesBackend.search(sessionId, name).then(
				({ results, truncated }) => matchBareFile(name, results.map((result) => result.path), !truncated),
				() => null,
			).then((found) => setBareFiles((known) => ({ ...known, [name]: found })));
		},
	}), [bareFiles, fileOpenStillHere, filesBackend, router, sessionId, title, workspaceLive]);
	const changeSummary = useBackendChangeSummary(workspaceLive && snapshot ? filesBackend : null, sessionId, changeSignal);
	const nameOfSession = useCallback((id: string) => {
		const named = sessions.find((item) => item.id === id) ?? sharedProject?.sessions.find((item) => item.id === id);
		return named?.displayName?.trim() || (named ? cloudAgentLabel(named.harness) : undefined);
	}, [sessions, sharedProject]);

	if (status === "signed-out") return <CloudSignIn />;
	// Cloud failed before it chose an organization: no session can load, so its
	// own error, with Retry, rather than a session that never arrives.
	if (status === "error" && !org) {
		return (
			<View accessibilityRole="alert" style={[styles.center, { paddingTop: headerOverlap }]}>
				<EmptyState icon="warning" iconColor={t.red} title="Can't reach Orchestrator Cloud" message={cloud.error ?? "Try again in a moment."} action={<Button title="Retry" icon="refresh" loading={cloudRetry.retrying} onPress={cloudRetry.retry} />} />
			</View>
		);
	}
	if (!session || !orgId) {
		return (
			<View accessibilityRole={conversation.error ? "alert" : undefined} style={[styles.center, { paddingTop: headerOverlap }]}>
				{conversation.error ? (
					<EmptyState icon="warning" iconColor={t.red} title="Couldn't open this session" message={conversation.error} action={<Button title="Retry" icon="refresh" loading={conversationRetry.retrying} onPress={conversationRetry.retry} />} />
				) : <EmptyState busy title="Loading session…" />}
			</View>
		);
	}

	const stage = cloudLifecycleStage(session);
	const wake = conversation.wake;
	const stageTitle = cloudChatStageTitle(stage, {
		agentLive: connectedOnce || agentWorking,
		hasHistory: Boolean(snapshot?.turns.some((turn) => turn.state !== "queued" && turn.state !== "running")),
	});
	// The setup checklist lives in the conversation, so only the chat shows it.
	const checklist = current === "chat" && Boolean(startup);
	const timelineStartup: TimelineStartup | undefined = startup && !settingUp ? { view: startup, visible: startupVisible(startup, snapshot ?? undefined), onRetry: retryStart, retrying: busyAction === "retry" } : undefined;
	const startingAgentName = timelineStartup?.visible && !startup?.failed ? startup?.agentName : undefined;
	// One notice, in the order the desktop shows them (the shared model): Paused
	// or Waking up is never hidden by a failure, which the chat's checklist shows.
	const sessionNotice = cloudSessionNotice(session, { wake: wake.phase, checklistShowsWorkspaceFailure: checklist });
	// The agent is on its way (waking, being created, starting, or retrying its
	// start): as on the desktop, the composer shimmers and says a message waits
	// for it, rather than a banner over the conversation.
	// Only where the composer shows: the terminal, and a chat still loading, keep the banner.
	const composerShown = current === "chat" && Boolean(snapshot);
	const agentOnItsWay = sessionNotice?.kind === "waking" || sessionNotice?.kind === "retrying" || (sessionNotice?.kind === "stage" && Boolean(stageTitle));
	const queuePlaceholder = agentOnItsWay ? `Queued until ${cloudAgentLabel(harness)} is ready` : undefined;
	const retryProgress = busyAction === "retry" ? "Starting session…" : undefined;
	const failureBody = (message: string, detail: string | undefined) => [message, detail?.slice(-200)].filter(Boolean).join(" ");

	const banners = (
		<>
			{sessionNotice?.kind === "archived" && isShared ? (
				// Only the sharer's organization can restore it, as the composer says.
				<InlineBanner tone="muted" icon="archive" title="This session is archived" />
			) : sessionNotice?.kind === "archived" ? (
				<InlineBanner tone="muted" icon="archive" title="This session is archived" body="Restore it to continue where it left off." action={busyAction === "restore" ? "Restoring…" : "Restore"} onPress={busyAction ? undefined : restore} />
			) : sessionNotice?.kind === "wake_refused" && wake.phase === "refused" && !(freeHourPaused && wake.code === FREE_HOUR_USED_CODE) ? (
				// The plan refused the wake: say so and when it lifts, rather than spin.
				<InlineBanner tone="warning" icon="timer" title="Paused: usage limit reached"
					// A shared session runs on its owner's plan, which only they can change, as the desktop says.
					body={isShared ? "This session didn't start because the project owner's plan has no free running sessions." : [(wakeOnCredits ? creditOverflow.error : null) ?? wake.message, wake.reset].filter(Boolean).join(" ")}
					// Past the limit, Try again can't succeed before it resets: credits are the way on, and wake it again.
					{...(wakeOnCredits
						? { action: creditOverflow.pending ? "Turning on credits…" : "Continue on credits", onPress: creditOverflow.pending ? undefined : () => void creditOverflow.set(true) }
						: { action: "Try again", onPress: conversation.retryWake })} />
			) : sessionNotice?.kind === "wake_failed" && wake.phase === "failed" ? (
				<InlineBanner tone="danger" icon="warning" title="Couldn't wake this session" body={wake.message} action="Retry" onPress={conversation.retryWake} />
			) : freeHourPaused ? (
				// The free hour ran out: the work is kept, and it resumes once the
				// organization has a plan. A failed wake, or another
				// refusal, shows above it with its Retry. Facts only, no way to buy here (see plan.ts).
				// A wake it refused can be asked again (a plan chosen on the desktop
				// that this phone hasn't read yet).
				<InlineBanner tone="warning" icon="timer" title="Your free hour is used" body={FREE_HOUR_PAUSED_BODY}
					{...(wake.phase === "refused" && wake.code === FREE_HOUR_USED_CODE ? { action: "Try again", onPress: conversation.retryWake } : {})} />
			) : sessionNotice?.kind === "waking" && !composerShown ? (
				<InlineBanner tone="muted" icon="busy" title="Waking up" body="Starting its sandbox so the agent can continue." />
			) : sessionNotice?.kind === "paused" ? (
				<InlineBanner tone="muted" icon="idle" title="Paused" body="It wakes when you send a message." />
			) : sessionNotice?.kind === "unavailable" ? (
				// The runtime ended without failing to start (a sandbox that went away):
				// nothing to retry, as the desktop says.
				<InlineBanner tone="muted" icon="warning" title="This session isn't running" body={sessionNotice.problem.message ?? "Its cloud workspace is no longer running."} />
			) : sessionNotice?.kind === "start_failed" || sessionNotice?.kind === "workspace_failed" ? (
				checklist ? null : <InlineBanner accessibilityRole="alert" tone="danger" icon="warning" title="The session failed to start" body={failureBody(sessionNotice.problem.message, "detail" in sessionNotice.problem ? sessionNotice.problem.detail : undefined)} action="Retry" progress={retryProgress} onPress={busyAction ? undefined : retryStart} />
			) : sessionNotice?.kind === "retrying" ? (
				// A first start reads as the checklist; only a retry's reason joins it.
				checklist ? <InlineBanner tone="muted" icon="busy" title="Still starting" body={sessionNotice.problem.message} />
					: <InlineBanner tone="muted" icon="busy" title={stageTitle ?? "Starting"} body={sessionNotice.problem.message} />
			) : sessionNotice?.kind === "stage" && stageTitle && !checklist && !composerShown ? (
				<InlineBanner tone="muted" icon="busy" title={stageTitle} body="Messages you send now are delivered once the agent is ready." />
			) : null}
			{switchActive && !switchCardShown ? (
				<InlineBanner
					tone="warning"
					icon="busy"
					title={switchRecovery || `Switching to ${interfaceModeName(switchTo)} · ${switchPhaseShortLabel(transition?.phase)}`}
					body={interfaceSwitch.fetchFailed ? `Couldn't check on it${interfaceSwitch.error ? `: ${interfaceSwitch.error}` : "."}` : undefined}
					action={mobileInterfaceTransitionIsCancellable(transition) ? (interfaceSwitch.cancelling ? "Cancelling…" : "Cancel") : undefined}
					onPress={interfaceSwitch.cancelling ? undefined : cancelSwitch}
					secondary={interfaceSwitch.fetchFailed || switchRecovery ? (recheckingSwitch ? "Retrying…" : "Retry") : undefined}
					onSecondary={recheckingSwitch ? undefined : () => void recheckSwitch()}
				/>
			) : notice && transition ? (
				<InlineBanner
					tone={notice.recovered ? "warning" : "danger"}
					icon={notice.recovered ? "checkCircle" : "warning"}
					title={`${notice.text}${interfaceSwitch.acknowledgeNoticeError ? ` Couldn't dismiss: ${interfaceSwitch.acknowledgeNoticeError}` : ""}`}
					action={interfaceSwitch.acknowledgingNotice ? "Dismissing…" : "Dismiss"}
					onPress={interfaceSwitch.acknowledgingNotice ? undefined : () => void interfaceSwitch.acknowledgeNotice(transition.id).catch(() => {})}
				/>
			) : null}
			{agentNotice && anyTransition ? (
				<InlineBanner
					tone="danger"
					icon="warning"
					title={`${agentNotice}${interfaceSwitch.acknowledgeNoticeError ? ` Couldn't dismiss: ${interfaceSwitch.acknowledgeNoticeError}` : ""}`}
					action={interfaceSwitch.acknowledgingNotice ? "Dismissing…" : "Dismiss"}
					onPress={interfaceSwitch.acknowledgingNotice ? undefined : () => void interfaceSwitch.acknowledgeNotice(anyTransition.id).catch(() => {})}
				/>
			) : null}
			{tui && current === "chat" && !switchActive ? (
				<InlineBanner
					tone="muted"
					icon="terminal"
					title="This session runs in its terminal"
					body="Messages are typed into the agent's terminal."
					action="Terminal"
					onPress={() => setView("agent")}
					secondary={canSwitch ? "Switch to Chat" : undefined}
					onSecondary={canSwitch ? requestSwitch : undefined}
				/>
			) : null}
			{conversation.error && snapshot ? <InlineBanner tone="danger" icon="offline" title="Showing the last update" body={conversation.error} action="Retry" progress={conversationRetry.retrying ? "Refreshing conversation…" : undefined} onPress={conversationRetry.retrying ? undefined : conversationRetry.retry} /> : null}
		</>
	);

	// Over whichever view is showing, from the moment the current interface
	// starts stopping until this screen shows the new one.
	const switchCard = !switchCardShown ? null : handoff.stalled ? (
		<InterfaceSwitchCard
			title={`${interfaceModeName(switchTo)} is ready`}
			message="This screen hasn't switched over yet. Retry, or go back and open the session again."
			ready
			retryable
			retrying={readingSwitched}
			onRetry={() => void retryHandoff()}
		/>
	) : (
		<InterfaceSwitchCard
			title={switchRecovery ? "Interface recovery blocked" : `Switching to ${switchTo === "tui" ? "Terminal" : "Chat"}`}
			message={switchRecovery || switchPhaseLabel(switchTo, transition?.phase)}
			blocked={Boolean(switchRecovery)}
			cancellable={mobileInterfaceTransitionIsCancellable(transition)}
			cancelling={interfaceSwitch.cancelling}
			onCancel={cancelSwitch}
			error={interfaceSwitch.error}
			retryable={interfaceSwitch.fetchFailed || Boolean(switchRecovery)}
			retrying={recheckingSwitch}
			onRetry={() => void recheckSwitch()}
		/>
	);

	if (current === "agent") {
		return (
			<View style={[styles.screen, { paddingTop: headerOverlap }]}>
				{headerItems}
				{banners}
				<CloudTerminalView client={client} orgId={orgId} sessionId={session.id} kind="agent" workerEpoch={session.workerEpoch} onShowChat={() => setView("chat")} onOutputShown={showAgentOutput} />
				{switchCard}
			</View>
		);
	}

	if (orchestratorFace && settingUp && !snapshot) {
		return <SettingUpPage name={orchestratorFace.name} look={orchestratorFace.look} character={orchestratorFace.character} headerOverlap={headerOverlap}>{headerItems}</SettingUpPage>;
	}

	if (!snapshot) {
		return (
			<View style={[styles.screen, { paddingTop: headerOverlap }]}>
				{headerItems}
				{banners}
				{startup ? (
					<View style={styles.startupLoading}><SessionStartupStatus startup={startup} onRetry={retryStart} retrying={busyAction === "retry"} /></View>
				) : (
					<View style={styles.center}><LoadingState label="Loading conversation" /></View>
				)}
				{switchCard}
			</View>
		);
	}

	// One keyboard handler for the composer, its follower and the conversation
	// (see KeyboardMotionScope).
	return (
		<OrchestratorChatContext.Provider value={orchestratorChat}>
		{/* Not padded for the keyboard: the timeline makes its own room, and the
		    composer floats and rides the keys, as a local chat's do (FloatingComposerLayout). */}
		<FloatingComposerLayout
			keyboard={chatKeyboard}
			style={styles.screen}
			onComposerLayout={measureComposer}
			content={<>
				{headerItems}
				{CLEAR_HEADER ? null : banners}
				<View style={styles.conversation}>
					<FilesNavigationContext.Provider value={filesNavigation}>
					<ChatLinkProvider onLinkOpen={openLink} sessionName={nameOfSession}>
					<SwitchModelSourceContext.Provider value={switchModels}>
						<MessageFileSourceContext.Provider value={fileSource}>
							<TurnRecoveryContext.Provider value={turnRecovery}>
							<WaitingMessagesContext.Provider value={waitingMessages}>
							<OthersRequestsContext.Provider value={othersRequests}>
							<MessageActionsContext.Provider value={messageActions}>
							<CloudChatScope value>
							<ChatTimeline
								snapshot={shownSnapshot ?? snapshot}
								visit={visit}
								loadingOlder={conversation.loadingOlder}
								olderError={conversation.olderError}
								onLoadOlder={conversation.loadOlder}
								approvalPending={deciding}
								inputPending={false}
								onDecide={decide}
								onResolveInput={resolveInput}
								jumpToSequence={jumpToSequence}
								onJumpHandled={clearJumpToSequence}
								answeredBelow={answeredBelow}
								startup={timelineStartup}
								emptyHeading={orchestratorFace?.objective}
								nextTurnId={turnLifecycle?.nextTurnId}
								sendAnchor={sendAnchor}
								underHeader={headerOverlap}
								topInset={bannersHeight}
								bottomInset={composerHeight}
								insetsPending={!composerPadded}
								onShownChange={setTimelineShown}
								keyboardOffset={chatKeyboard.listKeyboardOffset}
								composerGrowth={composerFieldGrowth}
								cardGlide={cardGlide}
								composerDeficit={composerDeficit}
								jumpHidden={composerOpen}
							/>
							</CloudChatScope>
							</MessageActionsContext.Provider>
							</OthersRequestsContext.Provider>
							</WaitingMessagesContext.Provider>
							</TurnRecoveryContext.Provider>
						</MessageFileSourceContext.Provider>
					</SwitchModelSourceContext.Provider>
					</ChatLinkProvider>
					</FilesNavigationContext.Provider>
					{CLEAR_HEADER && !SYSTEM_GLASS_HEADER ? (
						<Frost from="top" stops={frostStops(headerOverlap)} style={[styles.headerFrost, { height: headerOverlap + FROST_TAIL }]} />
					) : null}
					{CLEAR_HEADER ? (
						<View pointerEvents="box-none" style={[styles.floatingBanners, { top: headerOverlap }]} onLayout={(event) => setBannersHeight(event.nativeEvent.layout.height)}>
							{banners}
						</View>
					) : null}
				</View>
			</>}
			composer={
				<ChatComposer
					key={session.id}
					onExpandedChange={composerOpen.set}
					sessionId={`cloud.${session.id}`}
					// Keys the unsent draft and attachments, as a machine's does, so a
					// cloud chat keeps what was typed across leaving it.
					machine={CLOUD_HOST_ID}
					// Desktop offers Ultracode on a machine's own chats only.
					cloud
					bots={bots}
					config={null}
					snapshot={shownSnapshot ?? snapshot}
					// The starting session's brief, else the message the worker takes
					// next, reads as sent in the timeline; told the same here, the queue
					// beside the composer leaves it out.
					openingTurnId={startup?.openingTurnId ?? turnLifecycle?.nextTurnId}
					request={waitingFor ? undefined : request}
					requestDismissed={requestDismissed}
					onRequestDecide={decide}
					onRequestResolveInput={resolveInput}
					onShowRequest={setJumpToSequence}
					onDismissRequest={() => setDismissedRequest(request?.sequence)}
					onRestoreRequest={restoreRequest}
					skills={NO_SKILLS}
					filePaths={NO_PATHS}
					onLoadSkills={loadNoSkills}
					onLoadFiles={loadNoFiles}
					// The owner sets what a shared session's turns run with: a guest never picks.
					configOptions={isShared ? undefined : configOptions}
					models={isShared && !live ? NO_MODELS : conversation.models}
					otherAgents={otherAgents}
					settingsLocked={isShared || conversation.settingsLocked}
					disabled={terminated || wake.phase === "refused" || tui}
					lockedPlaceholder={terminated && isShared ? "Only the owner can restore this session"
						: readOnly ? (sharedRole === "viewer" ? "You can only watch this session" : "Checking your access…")
							// The strip above names the writer and the place in line:
							// an empty placeholder keeps the field locked without repeating it.
							: lease.locked ? ""
							: listedWriter ?? (orchestratorFace && settingUp ? `Message ${orchestratorFace.name}…` : undefined)}
					notice={collaboration ? <SharedComposerStrip together={together} canWrite={mayWrite} waitingFor={waitingFor} settingsError={conversation.settingsShareError} />
						: live && me ? <SharedComposerNotice live={live} lease={lease} me={me} settingsError={conversation.settingsShareError} /> : undefined}
					reader={together.lookingAt ? <SharedDraftReader person={together.lookingAt} draft={together.readDraft} onBack={() => together.lookAt(undefined)} /> : undefined}
					queuedInChat={waitingInChat}
					presence={presence}
					onDraftChange={(text, caret, restored) => {
						// Noted before it is known whether others are here too, so that what was written until then stays private.
						together.draft.noteDraft(text, caret, restored);
						lease.noteDraft(text, caret, restored);
					}}
					onSendStart={noteSendStart}
					quoteRequest={quoteRequest?.composerKey === sessionId ? quoteRequest : undefined}
					onQuoteHandled={quoteHandled}
					onShowMessage={showMessage}
					// Held while the switch stops this interface: the next one takes the message.
					pending={conversation.sending || mobileInterfaceTransitionIsBusy(transition)}
					interrupting={conversation.stopping}
					onSend={sendFromComposer}
					onAcknowledgeSend={acknowledge}
					onSteer={steer}
					// Steer acts on a turn a worker took; a waiting message has none to steer.
					steerUnavailable={!turnLifecycle?.runningTurnId || collaboration?.steer === "none"}
					directsQueuedTurn={directsQueued}
					onPromoteQueuedTurn={besideComposer.steer ? promoteQueuedTurn : undefined}
					onCancelQueuedTurn={besideComposer.delete ? cancelQueuedTurn : undefined}
					// Only a turn a worker took can be stopped: cancelling a queued one
					// would withdraw the message, so a waiting message offers no Stop.
					onInterrupt={turnLifecycle?.runningTurnId && !readOnly && directsTurn(turnLifecycle.runningTurnId) ? () => void conversation.stop().catch((error: unknown) => Alert.alert("Couldn't stop the turn", cloudErrorMessage(error))) : undefined}
					onSettings={chooseTurnSettings}
					onConfigOption={chooseOption}
					restingInset={chatKeyboard.restingInset}
					openDeficit={composerDeficit}
					openDeficitMeasured={composerMeasured}
					fieldGrowth={composerFieldGrowth}
					cardGlide={cardGlide}
					dockRiseOverride={chatKeyboard.dockRiseOverride}
					startingAgentName={startingAgentName}
					starting={agentOnItsWay || settingUp}
					queuePlaceholder={queuePlaceholder}
					idlePlaceholder={orchestratorFace ? `Message ${orchestratorFace.name}…` : undefined}
					fileUploads={attachmentLimit ? { maxBytes: attachmentLimit } : undefined}
					attachmentsUnavailable={!attachmentLimit}
					changes={changeSummary?.files ? { ...changeSummary, onOpen: filesNavigation.openChanges } : undefined}
					pullRequests={pullRequests}
					onOpenPullRequest={(pr) => openPage(reviewRouteForPR(session.id, pr, CLOUD_HOST_ID))}
					pullRequestListRequest={pullRequestList.request}
				/>
			}
			overlay={switchCard}
		/>
		</OrchestratorChatContext.Provider>
	);
}

const NO_SKILLS: never[] = [];
const NO_MODELS: never[] = [];

/** The turn a request belongs to; an async question only remembers the one that asked it. */
function askingTurn(item: ConversationItem | undefined): string | undefined {
	return item?.turnId ?? (item?.kind === "activity" ? item.detail?.askedInTurnId : undefined);
}

/** Who may answer what a turn's agent asks for: whoever sent its message, and the owner while they are here. */
function answererNames(items: readonly ConversationItem[], turnId: string | undefined, owner: string | undefined): string {
	const asked = items.find((item) => item.kind === "message" && item.turnId === turnId && item.authorName);
	const names = [...new Set([asked?.kind === "message" ? asked.authorName : undefined, owner].filter((name) => name !== undefined))];
	return names.length > 0 ? nameList(names, "or") : "the owner";
}

/** A mention that could mean another orchestrator sends nothing until one is picked. */
function refuseAmbiguousMention(text: string, bots: readonly ComposerBot[] | undefined) {
	const name = ambiguousMention(text, bots);
	if (name) throw new AoError("BOT_MENTION_AMBIGUOUS", `It isn't clear which orchestrator @${name} is. Pick it again from the @ list.`);
}

/** What a send or steer presents: the lease's grant while holding it, which the server asks for even once a guest has left. */
function leaseGrant(lease: { epoch?: number }): { composerEpoch?: number } {
	return lease.epoch !== undefined ? { composerEpoch: lease.epoch } : {};
}
const NO_IDS: string[] = [];
const NO_PATHS: string[] = [];
async function acknowledge() {}
async function loadNoSkills() { return NO_SKILLS; }
async function loadNoFiles() { return { paths: NO_PATHS, truncated: false }; }

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, justifyContent: "center", backgroundColor: t.bgBase },
	conversation: { flex: 1 },
	floatingBanners: { position: "absolute", left: 0, right: 0, backgroundColor: t.bgBase },
	headerFrost: { position: "absolute", top: 0, left: 0, right: 0 },
	// Where the timeline will draw the checklist, so the handoff to it does not move it.
	startupLoading: { flex: 1, paddingHorizontal: space.xl, paddingTop: space.md },
});

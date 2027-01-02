import { type ComponentProps, type CSSProperties, type Dispatch, type ReactNode, type RefObject, type SetStateAction, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { agentAccountProviderFor } from "../../hooks/useAgentAccounts";
import { useBrowserActivityReveal } from "../../hooks/useBrowserActivityReveal";
import { useBrowserView } from "../../hooks/useBrowserView";
import { CLOUD_ACCOUNT_SWITCH_HARNESSES } from "../../hooks/useCloudAgentAccounts";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useHostConnection } from "../../hooks/useHostConnection";
import type { NeedsYouItem } from "../../hooks/useNeedsYou";
import { workspaceQueryKey } from "../../hooks/useWorkspaceQuery";
import { sessionPreviewUnavailable } from "../../lib/artifact-preview";
import { nextArtifactRequestKey } from "../../lib/artifact-requests";
import { LOCAL_HOST, sessionUiKey } from "../../lib/hosts";
import { scrollParent } from "../../lib/scroll-parent";
import { requestSessionSearchReveal } from "../../lib/session-search-reveal";
import { type SideChatTabs, useSideChatsAvailable, useSideChatTab } from "../../lib/side-chats";
import { inspectorIsOpen, isBrowserInspectorView, type InspectorView, shownInspectorView, useUiStore } from "../../stores/ui-store";
import { sessionDeliverables, sessionIsActive, type WorkspaceSession, type WorkspaceSummary } from "../../types/workspace";
import { useBrowserAnnotationQueue } from "../BrowserPanel";
import { useFullscreenArtifact, type ArtifactOpenRequest } from "../SessionArtifactsView";
import { SessionFiles } from "../SessionFiles";
import { SessionInspector, subagentTabId, subagentTabView } from "../SessionInspector";
import {
	QUICK_DETAILS_DOCK_MIN_WIDTH_PX,
	QUICK_DETAILS_INSET_PX,
	QUICK_DETAILS_RESERVE_PX,
	SessionQuickDetailsFloatingPanel,
	SessionQuickDetailsPanel,
	SessionQuickDetailsTrigger,
} from "../SessionQuickDetails";
import { ComposerBrowserControl } from "../chat/ComposerBrowserControl";
import { isUnfinished, type SubagentEntry } from "../chat/subagent-team";
import { SessionTabChat } from "../SessionTabChat";
import { BotMascot } from "./BotMascot";
import { BOT_PANEL_FOLLOW_UPS_ID, BotPanel } from "./BotPanel";
import { type BotView, useBotOps } from "./bot-ops";
import { sessionNavigateTarget } from "../../lib/navigate-to-session";
import { SessionLinkFallbackContext } from "../../lib/use-session-link-navigation";
import { opensInPanel, sessionTabView, type SessionOpenOptions } from "../../lib/session-panel";

const NO_SESSIONS: WorkspaceSession[] = [];
const NO_SUBAGENTS: SubagentEntry[] = [];
const NO_NEEDS: NeedsYouItem[] = [];

type BotBrowserControlState = {
	uiKey: string;
	viewId: string;
	personControl?: { holdId: string };
};

/**
 * A bot's page uses the inspector on the bot's home session
 * (closable tabs, the + menu, Browser, Side chat and Subagents while the chat
 * has some, and Summary, named after the bot, with the bot's details on top),
 * and the overview card stands in for it while it is closed, its rows opening
 * their tabs. The page's ?panel=true says whether the rail is open; the inspector
 * opens and closes itself through the store (its last tab closed, a background
 * task opened), so each follows the other. Until the home session is
 * read, `enabled` is false and the page keeps the bot panel alone.
 */
export function useBotInspector({ bot, home, hostId, panelOpen, onPanelOpenChange, setupActive, settledClosed, splitRef }: {
	bot: BotView;
	home?: WorkspaceSession;
	hostId?: string;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
	/** The setup questions are open or the bot is starting: no overview card. */
	setupActive: boolean;
	settledClosed: boolean;
	splitRef: RefObject<HTMLDivElement | null>;
}) {
	const enabled = home !== undefined;
	const uiKey = home ? sessionUiKey(home.id, hostId ?? home.hostId) : "";
	const storeOpen = useUiStore((state) => (enabled ? inspectorIsOpen(state.inspectorSessions, uiKey) : false));
	const quickDetailsOpen = useUiStore((state) => state.isQuickDetailsOpen);
	const connectorsOn = useUiStore((state) => state.developerMode);
	// The chat reports whether it has subagents to list, as a session's chat does.
	const subagentsAvailable = useUiStore((state) => (enabled ? Boolean(state.inspectorSessions[uiKey]?.subagentsAvailable) : false));
	const sessionsPending = useBotOps().sessions.data === undefined;
	const botSessions = useBotOps().sessions.data ?? NO_SESSIONS;
	const prSessions = useBotOps().prSessions ?? botSessions;
	const routines = useBotOps().routines;
	const needsYou = useBotOps().needsYou ?? NO_NEEDS;
	const botRoutines = routines?.data;
	const navigate = useNavigate();
	// A worker opens on the host the orchestrator runs on, not on this machine.
	const sessionHost = hostId ?? home?.hostId;
	const openSessionPage = useCallback((sessionId: string) => {
		const cloudSession = botSessions.find((session) => session.id === sessionId && session.cloud);
		void navigate(sessionNavigateTarget(cloudSession?.workspaceId, sessionId, sessionHost ?? LOCAL_HOST));
	}, [botSessions, navigate, sessionHost]);

	const panelOpenChange = useRef(onPanelOpenChange);
	panelOpenChange.current = onPanelOpenChange;
	// The page opens and closes the rail; the store hears it. On the way in, a rail left open opens the page's.
	const enteredKey = useRef<string>(undefined);
	useLayoutEffect(() => {
		if (!enabled) return;
		const entering = enteredKey.current !== uiKey;
		enteredKey.current = uiKey;
		const store = useUiStore.getState();
		if (entering && !panelOpen && inspectorIsOpen(store.inspectorSessions, uiKey)) panelOpenChange.current(true);
		else store.setInspectorOpen(uiKey, panelOpen);
	}, [enabled, uiKey, panelOpen]);
	useLayoutEffect(() => () => { enteredKey.current = undefined; }, []);
	// The inspector's own opens and closes reach the page. Only a change in the
	// store counts, so the page's own change, which the store follows a render
	// later, is not undone; a home session read late, or a new one, starts afresh.
	const lastStoreOpen = useRef({ key: uiKey, open: storeOpen });
	useEffect(() => {
		const was = lastStoreOpen.current;
		lastStoreOpen.current = { key: uiKey, open: storeOpen };
		if (enabled && was.key === uiKey && was.open !== storeOpen && storeOpen !== panelOpen) onPanelOpenChange(storeOpen);
	}, [enabled, uiKey, storeOpen, panelOpen, onPanelOpenChange]);

	// Docked beside the chat where it fits, as on a session's page; floating over it where it doesn't.
	const [canDock, setCanDock] = useState(() => typeof window === "undefined" || window.innerWidth >= QUICK_DETAILS_DOCK_MIN_WIDTH_PX + 240);
	useEffect(() => {
		const split = splitRef.current;
		if (!enabled || !split) return;
		const apply = (width: number) => {
			if (width > 0) setCanDock(width >= QUICK_DETAILS_DOCK_MIN_WIDTH_PX);
		};
		apply(split.clientWidth);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => apply(entries[0]?.contentRect.width ?? split.clientWidth));
		observer.observe(split);
		return () => observer.disconnect();
	}, [enabled, splitRef]);

	// The rail's Browser opens the chat's links and reports live takeover holds;
	// the rail holds the view, so the chat reaches it through here.
	const browserLink = useRef<((uri: string) => Promise<void>) | undefined>(undefined);
	const openLinkInBrowser = useCallback(async (uri: string) => { await browserLink.current?.(uri); }, []);
	const setBrowserLink = useCallback((open: ((uri: string) => Promise<void>) | undefined) => { browserLink.current = open; }, []);
	const [browserControl, setBrowserControl] = useState<BotBrowserControlState>({ uiKey: "", viewId: "" });
	// Stable, so the chat's Subagents and Browser hookups are not rebuilt on every render.
	const panelOpenRef = useRef(panelOpen);
	panelOpenRef.current = panelOpen;
	const openView = useCallback((next: InspectorView) => {
		useUiStore.getState().setInspectorView(uiKey, next);
		panelOpenChange.current(true);
	}, [uiKey]);
	const revealBrowser = useCallback(() => {
		const ui = useUiStore.getState();
		ui.setBrowserContentRevealed(uiKey, true);
		ui.setBrowserUnseen(uiKey, false);
		if (panelOpenRef.current && isBrowserInspectorView(shownInspectorView(ui.inspectorSessions, uiKey))) return;
		openView("browser");
	}, [openView, uiKey]);
	// A cloud or remote-host session's browser is not this app's panel to hand over.
	const homeActive = home ? sessionIsActive(home) : false;
	const isCloudHome = Boolean(home?.cloud);
	const browserHandoff = useMemo(
		() =>
			homeActive && !hostId && !isCloudHome && browserControl.uiKey === uiKey ? (
				<ComposerBrowserControl
					viewId={browserControl.viewId}
					personControl={browserControl.personControl}
					onReveal={revealBrowser}
				/>
			) : null,
		[browserControl.personControl, browserControl.uiKey, browserControl.viewId, homeActive, hostId, isCloudHome, revealBrowser, uiKey],
	);
	const [revealingFollowUps, setRevealingFollowUps] = useState(false);
	const revealFollowUps = useCallback(() => {
		openView("summary");
		setRevealingFollowUps(true);
	}, [openView]);
	useEffect(() => {
		if (!revealingFollowUps || !panelOpen) return;
		setRevealingFollowUps(false);
		const section = splitRef.current?.querySelector(`#${BOT_PANEL_FOLLOW_UPS_ID}`);
		if (!section) return;
		const scroller = scrollParent(section);
		const [box, view] = [section.getBoundingClientRect(), scroller.getBoundingClientRect()];
		if (box.top < view.top || box.bottom > view.bottom) scroller.scrollTop += box.top - view.top;
	}, [panelOpen, revealingFollowUps, splitRef]);
	const revealSubagents = useCallback(() => openView("subagents"), [openView]);
	// A session with a chat opens beside the bot's own; a terminal needs its page.
	const panelSessions = useMemo(() => botSessions.filter(opensInPanel), [botSessions]);
	const queryClient = useQueryClient();
	const fallback = useContext(SessionLinkFallbackContext);
	const openSessionInPanel = useCallback((sessionId: string) => {
		const otherChat = !hostId && sessionId !== home?.id && (queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey) ?? [])
			.some((workspace) => workspace.sessions.some((session) => session.id === sessionId && opensInPanel(session)));
		if (!otherChat && !panelSessions.some((session) => session.id === sessionId)) return false;
		openView(sessionTabView(sessionId));
		fallback?.cancel();
		return true;
	}, [fallback, home?.id, hostId, openView, panelSessions, queryClient]);
	const openSession = useCallback((sessionId: string, options?: SessionOpenOptions) => {
		if (options?.mainView || !openSessionInPanel(sessionId)) openSessionPage(sessionId);
	}, [openSessionInPanel, openSessionPage]);
	const openNeedsYou = useCallback((item: NeedsYouItem, options?: SessionOpenOptions) => {
		if (item.activityId) requestSessionSearchReveal(sessionUiKey(item.sessionId, sessionHost), { messageId: item.activityId, text: "", docked: true });
		openSession(item.sessionId, options);
	}, [openSession, sessionHost]);
	const sessionTabs = useMemo(() => ({
		sessions: panelSessions,
		pending: sessionsPending,
		render: (session: WorkspaceSession) => <SessionTabChat hostId={hostId} key={session.id} session={session} />,
		onOpenPage: (session: WorkspaceSession) => openSessionPage(session.id),
	}), [hostId, openSessionPage, panelSessions, sessionsPending]);
	// A Cloud chat does not report its subagents here yet, so only a local one opens them in tabs.
	const subagentsInTabs = bot.orchestrator === true && home !== undefined && !home.cloud;
	const [subagents, setSubagents] = useState<SubagentEntry[]>();
	const openSubagent = useCallback((id: string) => openView(subagentTabView(id)), [openView]);
	const openSubagentId = useUiStore((state) => (enabled ? subagentTabId(shownInspectorView(state.inspectorSessions, uiKey)) : undefined));
	const chatSubagentTabs = useMemo(
		() => (subagentsInTabs ? { openId: openSubagentId, open: openSubagent, onChange: setSubagents } : undefined),
		[openSubagent, openSubagentId, subagentsInTabs],
	);
	// The chat's Changes card opens Files on what changed.
	const openFiles = useCallback(() => {
		useUiStore.getState().setFilesChangedOnly(uiKey, true);
		openView("files");
	}, [openView, uiKey]);
	const toggleFiles = useCallback(() => {
		const current = useUiStore.getState().inspectorSessions[uiKey];
		if (panelOpen && (current?.fallbackView ?? current?.view) === "files" && (current?.filesChangedOnly ?? true)) panelOpenChange.current(false);
		else openFiles();
	}, [openFiles, panelOpen, uiKey]);
	// The chat draws its Subagents list and side chats into their tabs' boxes once the tabs are open.
	const [subagentContainer, setSubagentContainer] = useState<HTMLDivElement | null>(null);
	const [connectorsContainer, setConnectorsContainer] = useState<HTMLDivElement | null>(null);
	const [quickDetailsCardVisible, setQuickDetailsCardVisible] = useState(false);
	const [sideChatContainer, setSideChatContainer] = useState<HTMLDivElement | null>(null);
	const sideChatsAvailable = useSideChatsAvailable(home, hostId);
	const { showTab: showSideChatTab, sideChatTabs, onSideChatTabsChange, onSideChatsChange } = useSideChatTab(uiKey, sideChatsAvailable);

	// An artifact opened from Summary or the card opens in the Artifacts tab.
	const [artifactRequests, setArtifactRequests] = useState<Record<string, ArtifactOpenRequest>>({});
	const { fullscreenArtifact, openFullscreenArtifact } = useFullscreenArtifact(home, hostId);
	const openArtifact = useCallback((target: { feedback?: boolean; fullscreen?: boolean; path: string }) => {
		if (target.fullscreen) {
			openFullscreenArtifact(target.path);
			return;
		}
		setArtifactRequests((current) => ({ ...current, [uiKey]: { feedback: target.feedback, path: target.path, key: nextArtifactRequestKey() } }));
		openView("artifacts");
	}, [openFullscreenArtifact, openView, uiKey]);

	// A file another page asked this chat to show ("Open in session", an artifact link, a file search hit).
	const fileRequest = useUiStore((state) => state.workspaceFileOpenRequest);
	const requestedHere = enabled && fileRequest !== null && sessionUiKey(fileRequest.sessionId, fileRequest.hostId) === uiKey;
	useEffect(() => {
		if (!requestedHere || !fileRequest) return;
		if (fileRequest.source === "artifact") {
			openArtifact({ path: fileRequest.path });
		} else {
			// This page has no viewer for a workspace file, so its Files tab opens on all of them.
			useUiStore.getState().setFilesChangedOnly(uiKey, false);
			openView("files");
		}
		useUiStore.getState().clearWorkspaceFileOpenRequest(fileRequest.nonce);
	}, [fileRequest, openArtifact, openView, requestedHere, uiKey]);

	// A card with only the bot's name says nothing: it shows once there is something to list.
	const accountRow = Boolean(home && !home.isTerminated
		&& (home.cloud ? CLOUD_ACCOUNT_SWITCH_HARNESSES.includes(home.provider) : agentAccountProviderFor(home.provider)));
	const cardHasRows = needsYou.length > 0 || Boolean(subagents?.some(isUnfinished)) || Boolean(botRoutines?.length) || accountRow
		|| Boolean(home && (sessionDeliverables(home).length > 0 || home.artifactFiles?.length));
	const quickDetailsWanted = enabled && quickDetailsOpen && !setupActive && cardHasRows;
	const quickDetailsShown = quickDetailsWanted && !panelOpen;
	const closeQuickDetails = () => useUiStore.getState().setQuickDetailsOpen(false);

	// The bot's face and name head the overview card and name the Summary tab.
	const identity = useMemo(() => ({ icon: <BotMascot color={bot.color} className="size-icon-sm" />, label: bot.name }), [bot.color, bot.name]);
	if (!home) return { enabled: false as const };
	const showConnectors = connectorsOn && !home.cloud;
	return {
		enabled: true as const,
		openSessionInPanel,
		revealFollowUps,
		toggleFiles,
		fullscreenArtifact,
		// Beside the panel toggle while the rail is closed, as on a session's page.
		trigger: panelOpen || setupActive || !cardHasRows ? null : (
			<SessionQuickDetailsTrigger isOpen={quickDetailsShown} onToggle={() => useUiStore.getState().toggleQuickDetails(uiKey, { closeInspector: true })} />
		),
		// For the chat's column: a docked card makes room beside it (styles.css).
		contentProps: {
			"data-slot": "session-content",
			"data-session-content": "",
			"data-quick-details-docked": quickDetailsWanted && canDock ? "" : undefined,
			"data-quick-details-shown": quickDetailsShown ? "" : undefined,
			style: { "--quick-details-reserve": `${QUICK_DETAILS_RESERVE_PX}px` } as CSSProperties,
		},
		// For the chat: its subagents, side chats, browser handoff and changed files open in the rail's tabs.
		chat: { browserHandoff, connectorsContainer: quickDetailsShown || quickDetailsCardVisible ? connectorsContainer : null, subagentContainer, onRevealSubagents: revealSubagents, subagentTabs: chatSubagentTabs, sideChatContainer, onSideChatTabsChange, onSideChatsChange, onOpenFiles: openFiles, onOpenArtifact: openArtifact, onOpenLinkInBrowser: openLinkInBrowser },
		quickDetails: (
			<SessionQuickDetailsFloatingPanel
				embedded
				inspectorOpen={panelOpen}
				isOpen={quickDetailsShown}
				onDismiss={closeQuickDetails}
				onVisibleChange={showConnectors ? setQuickDetailsCardVisible : undefined}
				reserveSpace={canDock}
				sessionKey={uiKey}
				// Under the top bar, whose band the rail shares, as on a session's page.
				maxHeight={`calc(100% - var(--size-toolbar) - ${QUICK_DETAILS_INSET_PX * 2}px)`}
				topOffset={`calc(var(--size-toolbar) + ${QUICK_DETAILS_INSET_PX}px)`}
			>
				<SessionQuickDetailsPanel
					// A Cloud chat has no connectors row, so the card holds no room for one.
					connectorsRef={showConnectors ? setConnectorsContainer : undefined}
					heading={identity}
					hostId={hostId}
					key={uiKey}
					onOpenArtifact={openArtifact}
					onOpenInspectorView={openView}
					orchestrator
					session={home}
					needsYou={needsYou}
					botRoutines={botRoutines}
					onOpenNeedsYou={openNeedsYou}
					botSubagents={subagents}
					onOpenSubagent={openSubagent}
					subagentsAvailable={false}
				/>
			</SessionQuickDetailsFloatingPanel>
		),
		rail: (
			<BotInspectorRail
				artifactRequest={artifactRequests[uiKey] ?? null}
				home={home}
				hostId={hostId}
				onArtifactRequestConsumed={(key) => setArtifactRequests((current) => {
					const request = current[uiKey];
					return request?.key === key && request.feedback ? { ...current, [uiKey]: { ...request, feedback: undefined } } : current;
				})}
				onOpenArtifact={openArtifact}
				onRevealBrowser={revealBrowser}
				onBrowserControl={setBrowserControl}
				onBrowserLink={setBrowserLink}
				prSessions={prSessions}
				sessionTabs={sessionTabs}
				subagentTabs={subagentsInTabs ? {
					items: subagents ?? NO_SUBAGENTS,
					pending: subagents === undefined,
					view: <div className="h-full min-h-0 flex-1" key={uiKey} ref={setSubagentContainer} />,
				} : undefined}
				panelOpen={panelOpen}
				settledClosed={settledClosed}
				sideChatTabs={sideChatTabs}
				sideChatView={showSideChatTab ? <div className="h-full min-h-0 flex-1" key={uiKey} ref={setSideChatContainer} /> : undefined}
				subagentsView={subagentsAvailable ? <div className="h-full min-h-0 flex-1" key={uiKey} ref={setSubagentContainer} /> : undefined}
				// Inset like Summary's own sections.
				summaryTab={{ ...identity, lead: <BotPanel bot={bot} className="px-3" open={panelOpen} subagents={subagents} onOpenSubagent={openSubagent} /> }}
			/>
		),
	};
}

/**
 * The inspector on the bot's home session. Its Browser is that session's own
 * view, the one its session page shows, so what the bot opens with
 * `ao preview`, `ao browser`, or `browser_run` reveals or badges the tab and
 * surfaces takeover handoff controls above the composer, as on the session page.
 */
function BotInspectorRail({ home, hostId, panelOpen, settledClosed, summaryTab, sideChatTabs, sideChatView, subagentsView, artifactRequest, onArtifactRequestConsumed, onOpenArtifact, onRevealBrowser, onBrowserControl, onBrowserLink, prSessions, sessionTabs, subagentTabs }: {
	home: WorkspaceSession;
	hostId?: string;
	panelOpen: boolean;
	settledClosed: boolean;
	summaryTab: { label: string; icon: ReactNode; lead: ReactNode };
	sideChatTabs?: SideChatTabs;
	sideChatView?: ReactNode;
	subagentsView?: ReactNode;
	artifactRequest: ArtifactOpenRequest | null;
	onArtifactRequestConsumed: (key: number) => void;
	onOpenArtifact: (target: { feedback?: boolean; path: string }) => void;
	onRevealBrowser: () => void;
	onBrowserControl: Dispatch<SetStateAction<BotBrowserControlState>>;
	onBrowserLink: (open: ((uri: string) => Promise<void>) | undefined) => void;
	prSessions: readonly WorkspaceSession[];
	sessionTabs: ComponentProps<typeof SessionInspector>["sessionTabs"];
	subagentTabs: ComponentProps<typeof SessionInspector>["subagentTabs"];
}) {
	const uiKey = sessionUiKey(home.id, hostId ?? home.hostId);
	const view = useUiStore((state) => state.inspectorSessions[uiKey]?.view) ?? "summary";
	const shownView = useUiStore((state) => shownInspectorView(state.inspectorSessions, uiKey));
	const { baseUrl: remoteBase } = useHostConnection(hostId);
	const previewUrl = home.previewUrl?.trim() || undefined;
	const previewUnavailable = sessionPreviewUnavailable(home, hostId);
	const cloudCp = useCloudCp();
	const active = sessionIsActive(home);
	const browserView = useBrowserView({
		sessionId: uiKey,
		origin: hostId ? { hostId, sessionId: home.id, proxyBase: remoteBase ?? "" } : undefined,
		cloudAgentBrowser: home.cloud && cloudCp.ready ? { baseUrl: cloudCp.baseUrl, orgId: home.cloud.orgId, sessionId: home.id } : undefined,
		isCloudSession: Boolean(home.cloud),
		active: panelOpen && isBrowserInspectorView(shownView),
		poppedOut: false,
		previewUnavailable,
		sessionEnded: !active,
		previewUrl,
		previewRevision: home.previewRevision,
	});
	const openBrowserLink = browserView.openLink;
	useEffect(() => {
		onBrowserLink(openBrowserLink);
		return () => onBrowserLink(undefined);
	}, [onBrowserLink, openBrowserLink]);
	const personHoldId = browserView.agentBrowserActivity?.personControl?.holdId;
	useEffect(() => {
		onBrowserControl((current) => {
			if (current.uiKey === uiKey && current.viewId === browserView.viewId && current.personControl?.holdId === personHoldId) {
				return current;
			}
			return {
				uiKey,
				viewId: browserView.viewId,
				personControl: personHoldId ? { holdId: personHoldId } : undefined,
			};
		});
	}, [browserView.viewId, onBrowserControl, personHoldId, uiKey]);
	useEffect(() => () => onBrowserControl((current) => (current.uiKey === uiKey ? { uiKey: "", viewId: "" } : current)), [onBrowserControl, uiKey]);
	const browserVisible = panelOpen && isBrowserInspectorView(shownView);
	const isBrowserVisible = useCallback(() => {
		const { inspectorSessions } = useUiStore.getState();
		return panelOpen && inspectorIsOpen(inspectorSessions, uiKey) && isBrowserInspectorView(shownInspectorView(inspectorSessions, uiKey));
	}, [panelOpen, uiKey]);
	useBrowserActivityReveal({
		enabled: active,
		clearUnseenOnVisible: true,
		uiSessionId: uiKey,
		viewId: browserView.viewId,
		agentBrowserActive: browserView.agentBrowserActive,
		agentBrowserActivity: browserView.agentBrowserActivity,
		lastUserMessageAt: home.lastUserMessageAt,
		browserVisible,
		isBrowserVisible,
		onReveal: onRevealBrowser,
	});
	const browserAnnotationQueue = useBrowserAnnotationQueue({
		sessionId: home.id,
		hostId,
		sourcePreviewUrl: home.previewUrl,
		navUrl: browserView.navState.url,
	});
	// Only a preview that arrives while the page is open counts; one from before, or another home's, does not.
	const previewKey = !previewUrl ? "" : typeof home.previewRevision === "number" ? `revision:${home.previewRevision}` : `url:${previewUrl}`;
	const previewBaseline = useRef({ key: uiKey, preview: previewKey });
	useEffect(() => {
		const was = previewBaseline.current;
		previewBaseline.current = { key: uiKey, preview: previewKey };
		if (was.key !== uiKey || was.preview === previewKey) return;
		if (previewKey && !previewUnavailable && active) onRevealBrowser();
	}, [active, onRevealBrowser, previewKey, previewUnavailable, uiKey]);
	return (
		<SessionInspector
			orchestrator
			session={home}
			hostId={hostId}
			browserView={browserView}
			browserAnnotationQueue={browserAnnotationQueue}
			isInspectorVisible={panelOpen || !settledClosed}
			view={view}
			onViewChange={(next) => useUiStore.getState().setInspectorView(uiKey, next)}
			artifactRequest={artifactRequest}
			onArtifactRequestConsumed={onArtifactRequestConsumed}
			onOpenArtifact={onOpenArtifact}
			filesView={<SessionFiles hostId={hostId} session={home} />}
			sideChatTabs={sideChatTabs}
			sideChatView={sideChatView}
			subagentsView={subagentsView}
			summaryTab={summaryTab}
			prSessions={prSessions}
			sessionTabs={sessionTabs}
			subagentTabs={subagentTabs}
		/>
	);
}

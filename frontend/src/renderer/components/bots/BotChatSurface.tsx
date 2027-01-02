import { PanelRight } from "@/components/app-icons";
import { type CSSProperties, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSessionMenuAvailable } from "../../hooks/useAppMenuCommand";
import { useSessionShortcut } from "../../hooks/useAppShortcut";
import { useBotLastMessage } from "../../hooks/useBotLastMessage";
import { useCloudSessionPresence } from "../../hooks/useCloudSessionPresence";
import { SESSION_HOLD_LIMIT_MS } from "../../hooks/useHeldSession";
import { readsSessionChatHistory, useHistoryReadHold } from "../../hooks/useSwitchHistoryRead";
import { useWorkspaceSession } from "../../hooks/useWorkspaceQuery";
import { OpenSessionInPanel } from "../../lib/bot-navigation";
import { isUnansweredSetup, MADE_ELSEWHERE, useBotSetupRecord } from "../../lib/bot-setup";
import { aoBridge } from "../../lib/bridge";
import { cloudStartupProblem } from "../../lib/cloud-lifecycle";
import { openComposerModelPicker, toggleComposerDictation } from "../../lib/composer-shortcuts";
import { useBotChatStyle, useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { inspectorMaxWidthCss } from "../../lib/inspector-width";
import { noDragStyle, PageTopbar, PageTopbarTrailingAction } from "../PageTopbar";
import { INSPECTOR_SPRING_EASING, INSPECTOR_SPRING_MS, SessionInspectorRail, inspectorSizing } from "../SessionInspectorRail";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { STALLED_SETUP_MS } from "../chat/ChatTimelineItems";
import { TimelineStartTime } from "../chat/chatTimeStamps";
import { BotChatReader } from "./BotChatReader";
import { TurnFollowUpsProvider } from "./OrchestratorFollowUpLine";
import { MainViewVisibleContext, useMainViewVisible } from "../../lib/main-view-visibility";
import { useBotInspector } from "./BotInspector";
import { BotMascot } from "./BotMascot";
import { BotPanel } from "./BotPanel";
import { BotSetup, BotSetupGreeting, BotSetupReady, BotSetupRecords, BotSetupStack } from "./BotSetup";
import { type BotView, useOptionalBotOps } from "./bot-ops";

// The bot panel uses a session panel's rail, but keeps a width of its own.
// Narrower than a session panel's 500px by default.
const SIZING = { ...inspectorSizing("summary"), defaultWidth: 380, storageKey: "ao.bots.panelWidthPx" };

export function BotNotice({ children, alert, action }: { children: ReactNode; alert?: boolean; action?: ReactNode }) {
	return (
		<div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
			<p role={alert ? "alert" : "status"} className={alert ? "text-sm text-error" : "text-sm text-muted-foreground"}>{children}</p>
			{action}
		</div>
	);
}

/** The orchestrator's mascot in the middle of its page while it is being set up. */
export function BotSettingUp({ bot }: { bot: Pick<BotView, "name" | "color"> }) {
	const { t } = useTranslation();
	return (
		<div role="status" className="flex h-full flex-col items-center justify-center gap-5 p-6 text-center">
			<BotMascot color={bot.color} working className="h-28 w-32" />
			<p className="max-w-md text-subtitle font-semibold text-foreground">{t("projectBots.chat.settingUp", { name: bot.name })}</p>
		</div>
	);
}

/**
 * A bot's page, the same for a standalone bot and for a project Orchestrator
 * V2 shows as its orchestrator: the ordinary chat view on the bot's home
 * session, under a header with the bot's mascot and name. A new bot (no
 * messages, no repos) opens on its chat, which asks the setup questions as the
 * bot's first message: answered in place and saved to the bot, never sent to
 * it. Once setup is done the page is the chat, with the answers at the top of
 * the thread and the details in the same rail a session's panel uses. Only the
 * user's messages and the bot's replies are drawn; worker reports and other
 * messages the user did not write are hidden by origin. The bot's changes go
 * through its BotOpsProvider. Until it has a home session, `noHome` shows.
 * One just made in the New orchestrator pop-up keeps its mascot over all of
 * that until its chat has something to read, or its start fails.
 */
export function BotChatSurface({ bot, hostId, headerBadge, headerAction, cover, arrival, movedAt, held, noHome, noHomeFailed, noHomeSettingUp, panelOpen, onPanelOpenChange }: {
	bot: BotView;
	hostId?: string;
	/** Beside the name in the header, such as a remote host's label. */
	headerBadge?: ReactNode;
	/** At the end of the header, before the panel's controls. */
	headerAction?: ReactNode;
	/** A page over the chat, which stays as it is under it. */
	cover?: { title: string; content: ReactNode };
	/** The home session is still moving out of its terminal (see SessionChatSurface). */
	arrival?: () => Promise<void>;
	/** When the home session left its terminal: its chat shows only what came after. */
	movedAt?: string;
	/** Where the chat starts is still being read. */
	held?: boolean;
	/** What shows while the bot has no home session yet (it is starting). */
	noHome?: ReactNode;
	/** `noHome` says why the start failed, so no loader covers it. */
	noHomeFailed?: boolean;
	/** `noHome` is the "Setting up…" loader. */
	noHomeSettingUp?: boolean;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const homeSessionId = bot.homeSessionId ?? "";
	const homeQuery = useWorkspaceSession(homeSessionId, hostId, Boolean(homeSessionId));
	const home = homeQuery.data;
	const [savedSetup, setSetupRecord] = useBotSetupRecord(bot.id);
	// Held for the visit: its first-open pop-up marks an orchestrator set up while its question may still be open.
	const [setUpBefore] = useState(bot.setUp === true);
	const setupRecord = setUpBefore && savedSetup && isUnansweredSetup(savedSetup) ? undefined : savedSetup;
	const homeUnlisted = Boolean(homeSessionId) && !home && !homeQuery.isLoading;
	const [homeWaitedOut, setHomeWaitedOut] = useState<string>();
	const awaitingHomeListing = homeUnlisted && Boolean(setupRecord?.starting) && homeWaitedOut !== homeSessionId;
	useEffect(() => {
		if (!awaitingHomeListing) return;
		const timer = window.setTimeout(() => setHomeWaitedOut(homeSessionId), STALLED_SETUP_MS);
		return () => window.clearTimeout(timer);
	}, [awaitingHomeListing, homeSessionId]);
	// The home session's read is done and found nothing (it failed, or the session is gone).
	const homeMissing = homeUnlisted && !awaitingHomeListing;
	const lastMessage = useBotLastMessage(homeSessionId || undefined, hostId, home?.cloud?.orgId, home?.cloud?.orchestratorV2);
	const chatStyle = useBotChatStyle(bot.id);
	// The chat opens on its whole history: a cached copy that changed while the page
	// was away (a reply that landed meanwhile) is caught up before it mounts, instead
	// of drawing the old copy and filling in under the reader. A host's or Cloud
	// bot's chat reads through its own path.
	// One that arrives here from its terminal is on screen already, and keeps what is typed in it.
	const [arrivedId, setArrivedId] = useState("");
	if (arrival && arrivedId !== homeSessionId) setArrivedId(homeSessionId);
	const historyHold = useHistoryReadHold(home && !hostId && arrivedId !== home.id && readsSessionChatHistory(home) ? home.id : undefined, SESSION_HOLD_LIMIT_MS);
	// A bot with no messages and no repos is new: it is set up on its page. One
	// with a setup record follows that record until its setup is done.
	// Someone else's orchestrator is theirs to set up.
	const ops = useOptionalBotOps();
	const readOnly = ops?.readOnly === true;
	const followUps = ops?.followUps;
	const sessions = ops?.prSessions;
	const workerName = useCallback((id: string) => sessions?.find((session) => session.id === id)?.title, [sessions]);
	const refetchFollowUps = followUps?.refetch;
	const homeActivity = home?.activity?.state;
	useEffect(() => {
		if (homeActivity !== "active") refetchFollowUps?.();
	}, [homeActivity, refetchFollowUps]);
	// A chat someone wrote to is not new, whatever its last-message read finds.
	const writtenTo = Boolean(home?.lastUserMessageAt);
	const isNew = !readOnly && !writtenTo && bot.repos.length === 0 && lastMessage.isSuccess && !lastMessage.data;
	// A project that came with its own repos has nothing to answer.
	const asksRepos = !bot.reposPending && !bot.repos.some((repo) => repo.fixed);
	const setupActive = asksRepos && (setupRecord && !readOnly ? !setupRecord.done : isNew);
	const setupUnknown = !setupRecord && !writtenTo && lastMessage.isPending && Boolean(homeSessionId);
	useEffect(() => {
		if (setupActive && !setupRecord) setSetupRecord(setUpBefore ? MADE_ELSEWHERE : { done: false });
	}, [setUpBefore, setupActive, setupRecord, setSetupRecord]);
	// A bot nobody has written to yet shows its greeting at once: the chat's
	// "Setting up session" row stays out of the way unless the start fails. The
	// session's own last-sent time ends that at once when the first message goes,
	// so the row is back for it without waiting for the last-message poll. A read
	// still out or failed says nothing, so a restarting bot still shows its start.
	// One made in the New orchestrator pop-up writes its own hello, so nothing stands
	// in for the row: it shows the start until that hello arrives. In Orchestrator Cloud
	// only one in Orchestrator V2 does, and none on a host whose daemon predates that hello.
	const greetsItself = Boolean(setupRecord?.done && setupRecord.page && !setupRecord.quiet && (!home?.cloud || home.cloud.orchestratorV2));
	const timelineStart = useMemo(() => {
		if (setupActive && setupRecord) return <BotSetup bot={bot} record={setupRecord} onRecord={setSetupRecord} />;
		if (greetsItself || !setupRecord?.done) return undefined;
		return (
			<BotSetupStack>
				<BotSetupGreeting bot={bot} plain={Boolean(setupRecord.page)} />
				{!setupRecord.page && <BotSetupRecords bot={bot} record={setupRecord} />}
				<BotSetupReady bot={bot} />
			</BotSetupStack>
		);
	}, [bot, greetsItself, setupActive, setupRecord, setSetupRecord]);
	const hideStartup = setupActive || (!greetsItself && lastMessage.isSuccess && !lastMessage.data && !home?.lastUserMessageAt);
	const startFailed = noHomeFailed || homeMissing || home?.provisionState === "failed" || home?.isTerminated === true ||
		Boolean(home?.cloud && ((home.cloud.desiredState ?? "running") !== "running" || ["failed", "unavailable"].includes(cloudStartupProblem(home)?.phase ?? "")));
	const settingUp = Boolean(setupRecord?.starting) && greetsItself && !readOnly && !startFailed;
	const finishSettingUp = useCallback((quiet = Boolean(setupRecord?.quiet)) => {
		if (!setupRecord || (!setupRecord.starting && Boolean(setupRecord.quiet) === quiet)) return;
		setSetupRecord({ ...setupRecord, starting: false, quiet });
	}, [setupRecord, setSetupRecord]);
	// Until someone writes, a hello that comes late takes the stand-in's place.
	const awaitsHello = settingUp || Boolean(setupRecord?.page && !readOnly && !writtenTo);
	// The chat is not drawn while its history is read, and that read may never answer.
	const [historyWaitedOut, setHistoryWaitedOut] = useState<string>();
	const awaitingHistory = settingUp && historyHold !== "none";
	useEffect(() => {
		if (!awaitingHistory) return;
		const timer = window.setTimeout(() => setHistoryWaitedOut(homeSessionId), STALLED_SETUP_MS);
		return () => window.clearTimeout(timer);
	}, [awaitingHistory, homeSessionId]);
	const covered = settingUp && historyWaitedOut !== homeSessionId;
	const starting = covered || (!homeSessionId && noHomeSettingUp === true);
	// A panel that is already open keeps its toggle, so it can still be closed.
	const panelToggleHidden = setupActive || (starting && !panelOpen);
	// Reading its chat counts as using it, so it is not idle-paused under the reader.
	useCloudSessionPresence(home?.cloud?.orgId, home?.cloud ? home.id : undefined, Boolean(home?.cloud));
	const splitRef = useRef<HTMLDivElement | null>(null);
	const [settledClosed, setSettledClosed] = useState(!panelOpen);
	useLayoutEffect(() => {
		if (panelOpen) setSettledClosed(false);
	}, [panelOpen]);
	const mainViewVisible = useMainViewVisible();
	const inspector = useBotInspector({ bot, home, hostId, panelOpen, onPanelOpenChange, setupActive: setupActive || starting, settledClosed, splitRef });
	useBotChatShortcuts({ home, covered: covered || Boolean(cover), hostId, panelOpen, onPanelOpenChange, setupActive, panelToggleHidden, splitRef, toggleFiles: inspector.enabled ? inspector.toggleFiles : undefined });

	return (
		<MainViewVisibleContext.Provider value={mainViewVisible && !(inspector.enabled && inspector.fullscreenArtifact)}>
		<OpenSessionInPanel.Provider value={inspector.enabled ? inspector.openSessionInPanel : undefined}>
		<div className="flex h-full min-h-0 flex-col" data-bot-id={bot.id}>
			<div
				ref={splitRef}
				className="session-split relative flex min-h-0 flex-1 overflow-hidden"
				style={{
					"--session-inspector-max-width": inspectorMaxWidthCss(SIZING.maxPercent, SIZING.chatMinWidth),
					"--session-inspector-motion-duration": `${INSPECTOR_SPRING_MS}ms`,
					"--session-inspector-motion-easing": INSPECTOR_SPRING_EASING,
				} as CSSProperties}
			>
				{/* As on a session's page, the top bar heads the chat's column and the rail runs up beside it, its tabs in the bar's band. */}
				<div data-panel="" className="relative flex min-w-0 flex-1 flex-col" {...(inspector.enabled ? inspector.contentProps : {})}>
					<PageTopbar
						lead={
							<div className="flex min-w-0 items-center gap-2" style={noDragStyle}>
								<BotMascot color={bot.color} size="sm" />
								<h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{cover?.title ?? bot.name}</h1>
								{headerBadge}
							</div>
						}
						actions={homeSessionId && !covered ? headerAction : null}
					/>
					<div className="relative min-h-0 min-w-0 flex-1" data-setup-open={setupActive || undefined} data-slot="session-panel-body">
						<div className="h-full min-h-0" inert={covered || Boolean(cover)}>
							{!homeSessionId ? (
								covered ? null : noHome ?? <BotNotice alert>{t("bots.noHome")}</BotNotice>
							) : (setupActive && !setupRecord) || setupUnknown ? (
								<BotNotice>{t("orchestratorView.loading")}</BotNotice>
							) : home && held ? null : home && historyHold !== "none" ? (
								historyHold === "loading" ? <BotNotice>{t("orchestratorView.loading")}</BotNotice> : null
							) : home ? (
								// Every setup stack opens on the greeting, stamped with when the bot was made.
								<TimelineStartTime.Provider value={bot.createdAt || undefined}>
									<TurnFollowUpsProvider ops={followUps} workerName={workerName} onManage={inspector.enabled ? inspector.revealFollowUps : undefined}>
									<BotChatReader
										style={chatStyle}
										bot={bot}
										hostId={hostId}
										home={home}
										arrival={arrival}
										movedAt={movedAt}
										covered={covered || Boolean(cover)}
										assistantMessageTimes={lastMessage.data?.assistantMessageTimes}
										hideStartup={covered ? "all" : hideStartup}
										onSetUp={awaitsHello ? finishSettingUp : undefined}
										setupActive={setupActive}
										{...(inspector.enabled ? inspector.chat : {})}
										timelineStart={timelineStart}
									/>
									</TurnFollowUpsProvider>
								</TimelineStartTime.Provider>
							) : homeMissing && setupActive && setupRecord ? (
								// Without its chat the setup still shows on its own, so a new bot can
								// always pick its repos or choose Add later instead of loading forever.
								<div className="h-full overflow-y-auto px-6 py-6">
									<div className="mx-auto w-full max-w-3xl">
										<BotSetup bot={bot} record={setupRecord} onRecord={setSetupRecord} />
									</div>
								</div>
							) : homeMissing ? (
								<BotNotice alert>{t("bots.noHome")}</BotNotice>
							) : (
								<BotNotice>{t("orchestratorView.loading")}</BotNotice>
							)}
						</div>
						{covered ? (
							<div className="absolute inset-0 z-chrome bg-background">
								<BotSettingUp bot={bot} />
							</div>
						) : cover ? (
							<div className="absolute inset-0 z-chrome bg-background">{cover.content}</div>
						) : null}
					</div>
				</div>
				<SessionInspectorRail
					sessionKey={bot.id}
					isOpen={panelOpen}
					onCloseAnimationComplete={() => setSettledClosed(true)}
					quickDetails={inspector.enabled ? inspector.quickDetails : undefined}
					sizing={SIZING}
					settledClosed={!panelOpen && settledClosed}
					splitRef={splitRef}
				>
					{inspector.enabled ? inspector.rail : (
						<aside aria-label={t("orchestratorView.details")} className="h-full min-h-0 overflow-y-auto pt-toolbar">
							<BotPanel bot={bot} />
						</aside>
					)}
				</SessionInspectorRail>
				{inspector.enabled ? inspector.fullscreenArtifact : null}
			</div>
			<PageTopbarTrailingAction>
				{inspector.enabled ? inspector.trigger : null}
				{panelToggleHidden ? null : (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								variant="quiet"
								size="icon-sm"
								aria-label={t("orchestratorView.details")}
								aria-pressed={panelOpen}
								onClick={() => onPanelOpenChange(!panelOpen)}
							>
								<PanelRight aria-hidden="true" />
							</Button>
						</TooltipTrigger>
						<TooltipContent side="bottom">{t("orchestratorView.details")}</TooltipContent>
					</Tooltip>
				)}
			</PageTopbarTrailingAction>
		</div>
		</OpenSessionInPanel.Provider>
		</MainViewVisibleContext.Provider>
	);
}

function useBotChatShortcuts({ home, covered, hostId, panelOpen, onPanelOpenChange, setupActive, panelToggleHidden, splitRef, toggleFiles }: {
	home?: WorkspaceSession;
	covered: boolean;
	hostId?: string;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
	setupActive: boolean;
	panelToggleHidden: boolean;
	splitRef: RefObject<HTMLDivElement | null>;
	toggleFiles?: () => void;
}) {
	const { t } = useTranslation();
	const hasHome = Boolean(home);
	const composerShown = hasHome && !covered && !setupActive;
	useSessionShortcut("dictate", toggleComposerDictation, composerShown);
	useSessionShortcut("model-picker", () => {
		const form = document.activeElement?.closest("form");
		if (!form || !openComposerModelPicker(form)) openComposerModelPicker(splitRef.current ?? document);
	}, composerShown);
	useSessionShortcut("toggle-inspector", () => onPanelOpenChange(!panelOpen), !panelToggleHidden);
	useSessionMenuAvailable("toggle-inspector", !panelToggleHidden);
	useSessionShortcut("toggle-diff", () => toggleFiles?.(), Boolean(toggleFiles) && !panelToggleHidden);
	useSessionShortcut("copy-session-path", () => {
		if (!home) return;
		const showGlobalToast = useUiStore.getState().showGlobalToast;
		aoBridge.editorHandoff.copyWorkspacePath(home.id).then(
			() => showGlobalToast(t("shortcut.sessionPathCopied")),
			(error: unknown) => showGlobalToast(t("shortcut.sessionPathCopyFailed"), error instanceof Error ? error.message : undefined, "error"),
		);
	}, hasHome && !home?.cloud && !hostId);
}

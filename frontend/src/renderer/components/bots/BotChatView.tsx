import { useNavigate } from "@tanstack/react-router";
// ListTodo is the overview toggle's icon, off for now.
// Settings is the bot settings button's icon, off for now.
import { /* ListTodo, Settings, */ PanelRight } from "@/components/app-icons";
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLeaveBot } from "../../hooks/useBotReturnPlace";
import { type Bot, isBotNotFound, useBot, useBotLastMessage, useUpdateBot } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { useSettings } from "../../hooks/useSettings";
import { useWorkspaceSession } from "../../hooks/useWorkspaceQuery";
import { isBotChatItemVisible } from "../../lib/bot-chat";
import { useBotSetupRecord } from "../../lib/bot-setup";
import { apiErrorMessage } from "../../lib/api-client";
import { cn } from "../../lib/utils";
import { LiveWorkingMarkOverride, TurnActionsCopyOnly } from "../chat/ChatTimelineItems";
import { SessionChatSurface } from "../chat/SessionChatSurface";
import { noDragStyle, PageTopbar } from "../PageTopbar";
import { inspectorMaxWidthCss } from "../../lib/inspector-width";
import { INSPECTOR_SPRING_EASING, INSPECTOR_SPRING_MS, SessionInspectorRail, inspectorSizing } from "../SessionInspectorRail";
import { Button } from "../ui/button";
import { BotLookPopover } from "./BotLookPopover";
import { BotMascot } from "./BotMascot";
import { /* BotOverviewCard, */ type BotPanelSection } from "./BotOverviewCard";
import { BotPanel } from "./BotPanel";
import { BotRepoTray } from "./BotRepoTray";
// Bot settings button off for now: import { BotSettingsDialog } from "./BotSettingsDialog";
import { BotSetup, BotSetupGreeting, BotSetupReady, BotSetupRecords } from "./BotSetup";

// The bot panel uses a session panel's rail, but keeps a width of its own.
// Narrower than a session panel's 500px by default.
const SIZING = { ...inspectorSizing("summary"), defaultWidth: 380, storageKey: "ao.bots.panelWidthPx" };
// Overview box off for now; its hidden state comes back with it.
// const OVERVIEW_HIDDEN_KEY = "ao.bots.overviewHidden";
//
// function readOverviewHidden() {
// 	try {
// 		return window.localStorage.getItem(OVERVIEW_HIDDEN_KEY) === "true";
// 	} catch {
// 		return false;
// 	}
// }
//
// /** Whether the overview card is hidden: once hidden it stays hidden, across reloads. */
// function useOverviewHidden(): [boolean, (hidden: boolean) => void] {
// 	const [hidden, setHidden] = useState(readOverviewHidden);
// 	const set = (next: boolean) => {
// 		setHidden(next);
// 		try {
// 			window.localStorage.setItem(OVERVIEW_HIDDEN_KEY, String(next));
// 		} catch {
// 			// Storage may be unavailable; the choice still holds for this run.
// 		}
// 	};
// 	return [hidden, set];
// }

function BotHeader({ bot }: { bot: Bot }) {
	return (
		<div className="flex min-w-0 items-center gap-2" style={noDragStyle}>
			<BotMascot color={bot.color} size="sm" />
			<h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{bot.name}</h1>
		</div>
	);
}

function Notice({ children, alert }: { children: string; alert?: boolean }) {
	return (
		<div className="flex h-full items-center justify-center p-6">
			<p role={alert ? "alert" : "status"} className={alert ? "text-sm text-error" : "text-sm text-muted-foreground"}>{children}</p>
		</div>
	);
}

/**
 * A bot's chat: the ordinary chat view on the bot's home session, under a
 * header with the bot's mascot and name. A new bot (no messages, no
 * repos) opens on its chat, which asks the setup questions as the bot's first
 * message: answered in place and saved to
 * the bot, never sent to it. Once
 * setup is done the page is the chat, with the answers at the top of the
 * thread, a small overview card at the right, and the details in the same
 * rail a session's panel uses. Only the user's messages and the bot's replies
 * are drawn; worker reports and other messages the user did not write are
 * hidden by origin. Renders nothing, and goes home, while the Bots Experience is off.
 */
export function BotChatView({ botId, panelOpen, onPanelOpenChange }: {
	botId: string;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const enabled = useBotsExperience();
	const { settings } = useSettings();
	const settingsLoaded = Boolean(settings);
	useEffect(() => {
		if (settingsLoaded && !enabled) void navigate({ to: "/" });
	}, [enabled, navigate, settingsLoaded]);

	const { data: bot, error, isLoading } = useBot(enabled ? botId : undefined);
	// A bot that is gone (deleted, or a stale link) sends the user back where they were.
	const gone = !bot && isBotNotFound(error);
	const leaveBot = useLeaveBot();
	useEffect(() => {
		if (gone) void leaveBot();
		// eslint-disable-next-line react-hooks/exhaustive-deps -- leave once when the bot turns out to be gone
	}, [gone]);
	const homeSessionId = bot?.homeSessionId ?? "";
	const { data: home } = useWorkspaceSession(homeSessionId, undefined, Boolean(homeSessionId));
	const lastMessage = useBotLastMessage(enabled && homeSessionId ? homeSessionId : undefined);
	const update = useUpdateBot();
	const [setupRecord, setSetupRecord] = useBotSetupRecord(bot?.id);
	// A bot with no messages and no repos is new: it is set up on its page. One
	// with a setup record follows that record until its setup is done.
	const isNew = Boolean(bot && bot.repos.length === 0) && lastMessage.isSuccess && !lastMessage.data;
	const setupActive = Boolean(bot) && (setupRecord ? !setupRecord.done : isNew);
	const setupUnknown = Boolean(bot) && !setupRecord && lastMessage.isPending;
	useEffect(() => {
		if (setupActive && !setupRecord) setSetupRecord({});
	}, [setupActive, setupRecord, setSetupRecord]);
	// Overview box off for now: const [overviewHidden, setOverviewHidden] = useOverviewHidden();
	const [focus, setFocus] = useState<BotPanelSection>();
	// Bot settings button off for now: const [settingsOpen, setSettingsOpen] = useState(false);
	// A bot nobody has written to yet shows its greeting at once: the chat's
	// "Setting up session" row stays out of the way unless the start fails.
	const hideStartup = setupActive || (lastMessage.isSuccess && !lastMessage.data);
	const splitRef = useRef<HTMLDivElement | null>(null);
	const [settledClosed, setSettledClosed] = useState(!panelOpen);
	useLayoutEffect(() => {
		if (panelOpen) setSettledClosed(false);
	}, [panelOpen]);

	if (!enabled) return null;
	if (!bot) {
		if (gone) return null;
		if (isLoading) return <Notice>{t("bots.loading")}</Notice>;
		return <Notice alert>{error ? apiErrorMessage(error, t("bots.loadFailed")) : t("bots.loadFailed")}</Notice>;
	}
	// Overview box off for now: const showOverview = !setupActive && !panelOpen && !overviewHidden;
	return (
		<div className="flex h-full min-h-0 flex-col" data-bot-id={bot.id}>
			{/* Bot settings button off for now: <BotSettingsDialog bot={bot} open={settingsOpen} onOpenChange={setSettingsOpen} /> */}
			<PageTopbar
				lead={<BotHeader bot={bot} />}
				actions={
					<div className="flex items-center gap-1" style={noDragStyle}>
						{/* Overview box turned off for now, with its toggle.
						{setupActive || panelOpen ? null : (
							<Button
								variant="quiet"
								size="icon-sm"
								aria-label={overviewHidden ? t("bots.overview.show") : t("bots.overview.hide")}
								title={overviewHidden ? t("bots.overview.show") : t("bots.overview.hide")}
								aria-pressed={!overviewHidden}
								onClick={() => setOverviewHidden(!overviewHidden)}
							>
								<ListTodo aria-hidden="true" />
							</Button>
						)}
						*/}
						{/* Hidden, with the composer, while the setup questions are open. */}
						{setupActive ? null : (
						<>
						{/* Bot settings button off for now.
						<Button
							variant="quiet"
							size="icon-sm"
							aria-label={t("bots.settings.title")}
							title={t("bots.settings.title")}
							onClick={() => setSettingsOpen(true)}
						>
							<Settings aria-hidden="true" />
						</Button>
						*/}
						<Button
							variant="quiet"
							size="icon-sm"
							aria-label={t("bots.togglePanel")}
							title={t("bots.togglePanel")}
							aria-pressed={panelOpen}
							onClick={() => {
								setFocus(undefined);
								onPanelOpenChange(!panelOpen);
							}}
						>
							<PanelRight aria-hidden="true" />
						</Button>
						</>
						)}
					</div>
				}
			/>
			<div
				ref={splitRef}
				className="session-split relative flex min-h-0 flex-1 overflow-hidden"
				style={{
					"--session-inspector-max-width": inspectorMaxWidthCss(SIZING.maxPercent, SIZING.chatMinWidth),
					"--session-inspector-motion-duration": `${INSPECTOR_SPRING_MS}ms`,
					"--session-inspector-motion-easing": INSPECTOR_SPRING_EASING,
				} as CSSProperties}
			>
				<div data-panel="" className="relative flex min-w-0 flex-1">
					{/* No composer while the setup questions are open; it comes back once they are answered. */}
					<div className={cn("relative min-w-0 flex-1", setupActive && "[&_.cursor-chat-composer-dock]:hidden", hideStartup && "[&_[data-live-startup]]:hidden")} data-setup-open={setupActive || undefined}>
						{!homeSessionId ? (
							<Notice alert>{t("bots.noHome")}</Notice>
						) : (setupActive && !setupRecord) || setupUnknown ? (
							<Notice>{t("bots.loading")}</Notice>
						) : home ? (
							// The bot's face stands in for the chat's loader ("Setting up session", "Thinking").
							<LiveWorkingMarkOverride.Provider value={<BotMascot color={bot.color} size="sm" />}>
							{/* The bot's replies offer Copy only: no Roll back or Fork. */}
							<TurnActionsCopyOnly.Provider value>
							<SessionChatSurface
								key={home.id}
								session={home}
								itemFilter={isBotChatItemVisible}
								welcomeHeading={t("bots.page.title")}
								welcomeLead={<BotLookPopover name={bot.name} look={bot.color} disabled={update.isPending} onChange={(color) => update.mutate({ botId: bot.id, color })} />}
								welcomePrompts={false}
								composerTray={<BotRepoTray bot={bot} />}
								// The setup is asked in the chat itself, at the top of the thread, as soon
								// as the chat opens; afterwards its answers stay there.
								timelineStart={setupActive && setupRecord ? (
									<BotSetup bot={bot} record={setupRecord} onRecord={setSetupRecord} />
								) : setupRecord?.done ? (
									<div className="flex flex-col gap-3.5">
										<BotSetupGreeting bot={bot} />
										<BotSetupRecords bot={bot} record={setupRecord} />
										{bot.repos.length > 0 ? <BotSetupReady bot={bot} /> : null}
									</div>
								) : undefined}
								openDocked
								// Nothing can be sent while the setup questions are open.
								composerLockedPlaceholder={setupActive ? t("bots.setup.composerLocked") : undefined}
							/>
							</TurnActionsCopyOnly.Provider>
							</LiveWorkingMarkOverride.Provider>
						) : (
							<Notice>{t("bots.loading")}</Notice>
						)}
					</div>
					{/* Overview box turned off for now.
					{showOverview ? (
						<div className="w-[17rem] shrink-0 overflow-y-auto pt-3 pr-3 pb-3">
							<BotOverviewCard
								bot={bot}
								onOpen={(section) => {
									setFocus(section);
									onPanelOpenChange(true);
								}}
							/>
						</div>
					) : null}
					*/}
				</div>
				<SessionInspectorRail
					sessionKey={bot.id}
					isOpen={panelOpen}
					onCloseAnimationComplete={() => setSettledClosed(true)}
					sizing={SIZING}
					settledClosed={!panelOpen && settledClosed}
					splitRef={splitRef}
				>
					<aside aria-label={t("bots.panel")} className="h-full min-h-0 overflow-y-auto">
						<BotPanel bot={bot} focus={focus} />
					</aside>
				</SessionInspectorRail>
			</div>
		</div>
	);
}

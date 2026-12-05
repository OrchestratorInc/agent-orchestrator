import { useNavigate } from "@tanstack/react-router";
import { PanelRight } from "@/components/app-icons";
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
import { HideLiveStartup, LiveWorkingMarkOverride, TurnActionsCopyOnly } from "../chat/ChatTimelineItems";
import { SessionChatSurface } from "../chat/SessionChatSurface";
import { noDragStyle, PageTopbar } from "../PageTopbar";
import { inspectorMaxWidthCss } from "../../lib/inspector-width";
import { INSPECTOR_SPRING_EASING, INSPECTOR_SPRING_MS, SessionInspectorRail, inspectorSizing } from "../SessionInspectorRail";
import { Button } from "../ui/button";
import { BotLookPopover } from "./BotLookPopover";
import { BotMascot } from "./BotMascot";
import { BotPanel } from "./BotPanel";
import { BotRepoTray } from "./BotRepoTray";
import { BotSetup, BotSetupGreeting, BotSetupReady, BotSetupRecords } from "./BotSetup";

// The bot panel uses a session panel's rail, but keeps a width of its own.
// Narrower than a session panel's 500px by default.
const SIZING = { ...inspectorSizing("summary"), defaultWidth: 380, storageKey: "ao.bots.panelWidthPx" };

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
 * thread and the details in the same rail a session's panel uses. Only the user's messages and the bot's replies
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
	const homeQuery = useWorkspaceSession(homeSessionId, undefined, Boolean(homeSessionId));
	const home = homeQuery.data;
	// The home session's read is done and found nothing (it failed, or the session is gone).
	const homeMissing = Boolean(homeSessionId) && !home && !homeQuery.isLoading;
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
	// A bot nobody has written to yet shows its greeting at once: the chat's
	// "Setting up session" row stays out of the way unless the start fails. The
	// session's own last-sent time ends that at once when the first message goes,
	// so the row is back for it without waiting for the last-message poll. A read
	// still out or failed says nothing, so a restarting bot still shows its start.
	const hideStartup = setupActive || (lastMessage.isSuccess && !lastMessage.data && !home?.lastUserMessageAt);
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
	return (
		<div className="flex h-full min-h-0 flex-col" data-bot-id={bot.id}>
			<PageTopbar
				lead={<BotHeader bot={bot} />}
				actions={
					<div className="flex items-center gap-1" style={noDragStyle}>
						{/* Hidden, with the composer, while the setup questions are open. */}
						{setupActive ? null : (
							<Button
								variant="quiet"
								size="icon-sm"
								aria-label={t("bots.togglePanel")}
								title={t("bots.togglePanel")}
								aria-pressed={panelOpen}
								onClick={() => onPanelOpenChange(!panelOpen)}
							>
								<PanelRight aria-hidden="true" />
							</Button>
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
					// This split starts under the page's top bar, not at the window's top
					// like a session's, so its panels' fills start at its own top edge.
					// Without this the floating frame drops them one more bar height.
					"--floating-panel-top": "0px",
				} as CSSProperties}
			>
				<div data-panel="" className="relative flex min-w-0 flex-1">
					<div className="relative min-w-0 flex-1" data-setup-open={setupActive || undefined}>
						{!homeSessionId ? (
							<Notice alert>{t("bots.noHome")}</Notice>
						) : (setupActive && !setupRecord) || setupUnknown ? (
							<Notice>{t("bots.loading")}</Notice>
						) : home ? (
							// The bot's face stands in for the chat's loader ("Setting up session", "Thinking").
							<LiveWorkingMarkOverride.Provider value={<BotMascot color={bot.color} size="sm" />}>
							{/* The bot's replies offer Copy only: no Roll back or Fork. */}
							<TurnActionsCopyOnly.Provider value>
							<HideLiveStartup.Provider value={hideStartup}>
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
										{/* Ready once setup is done, even with Add later: a bot with no repo still takes work. */}
										<BotSetupReady bot={bot} />
									</div>
								) : undefined}
								// An open setup question shows even while older messages are still unread.
								timelineStartWithOlder={setupActive}
								openDocked
								// No composer while the setup questions are open; it comes back once they are answered.
								hideComposer={setupActive}
							/>
							</HideLiveStartup.Provider>
							</TurnActionsCopyOnly.Provider>
							</LiveWorkingMarkOverride.Provider>
						) : homeMissing && setupActive && setupRecord ? (
							// Without its chat the setup still shows on its own, so a new bot can
							// always pick its repos or choose Add later instead of loading forever.
							<div className="h-full overflow-y-auto px-6 py-6">
								<div className="mx-auto w-full max-w-3xl">
									<BotSetup bot={bot} record={setupRecord} onRecord={setSetupRecord} />
								</div>
							</div>
						) : homeMissing ? (
							<Notice alert>{t("bots.noHome")}</Notice>
						) : (
							<Notice>{t("bots.loading")}</Notice>
						)}
					</div>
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
						<BotPanel bot={bot} />
					</aside>
				</SessionInspectorRail>
			</div>
		</div>
	);
}

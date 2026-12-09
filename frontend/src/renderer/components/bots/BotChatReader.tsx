import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isBotChatItemVisible } from "../../lib/bot-chat";
import type { BotChatStyle } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { BubbleReplies, HideLiveStartup, LiveWorkingMarkOverride, TurnActionsCopyOnly } from "../chat/ChatTimelineItems";
import { CloudSessionChatSurface } from "../chat/CloudSessionChatSurface";
import { SessionChatSurface } from "../chat/SessionChatSurface";
import { BotLookPopover } from "./BotLookPopover";
import { BotMascot } from "./BotMascot";
import { BotRepoTray } from "./BotRepoTray";
import { type BotView, useBotOps } from "./bot-ops";

export type BotChatReaderProps = {
	bot: BotView;
	/** The host the home session runs on, for a self-hosted project's orchestrator. */
	hostId?: string;
	/** The bot's home session: the conversation every style reads. */
	home: WorkspaceSession;
	/** Setup's question or answers, drawn at the top of the thread. */
	timelineStart?: ReactNode;
	setupActive: boolean;
	hideStartup: boolean;
};

/**
 * A bot's chat, drawn in the style chosen in its settings. Every style reads the
 * same home session through the same chat: a style only sets what the chat shows
 * (Bubbles: replies in bubbles, no "Worked for"), so switching keeps the chat,
 * its scroll and its draft where they are instead of mounting a new one.
 */
export function BotChatReader({ style, bot, hostId, home, timelineStart, setupActive, hideStartup }: BotChatReaderProps & { style: BotChatStyle }) {
	const { t } = useTranslation();
	const ops = useBotOps();
	// What a bot's chat changes in a session chat, local or Cloud alike.
	const chat = {
		itemFilter: isBotChatItemVisible,
		welcomeHeading: bot.objective || t("bots.page.title"),
		welcomeLead: <BotLookPopover name={bot.name} look={bot.color} disabled={ops.updating} onChange={(color) => ops.update({ color })} />,
		welcomePrompts: false,
		composerTray: <BotRepoTray bot={bot} />,
		timelineStart,
		// An open setup question shows even while older messages are still unread.
		timelineStartWithOlder: setupActive,
		openDocked: true,
		// No composer while the setup questions are open; it comes back once they are answered.
		hideComposer: setupActive,
	};
	return (
		// The bot's face stands in for the chat's loader ("Setting up session", "Thinking").
		<LiveWorkingMarkOverride.Provider value={<BotMascot color={bot.color} size="sm" />}>
			{/* The bot's replies offer Copy only: no Roll back or Fork. */}
			<TurnActionsCopyOnly.Provider value>
				<BubbleReplies.Provider value={style === "bubbles"}>
					<HideLiveStartup.Provider value={hideStartup}>
						{home.cloud ? (
							// An orchestrator in Orchestrator Cloud: the Cloud chat, changed the same way.
							<CloudSessionChatSurface key={home.id} session={home} {...chat} />
						) : (
							<SessionChatSurface key={home.id} session={home} hostId={hostId} {...chat} />
						)}
					</HideLiveStartup.Provider>
				</BubbleReplies.Provider>
			</TurnActionsCopyOnly.Provider>
		</LiveWorkingMarkOverride.Provider>
	);
}

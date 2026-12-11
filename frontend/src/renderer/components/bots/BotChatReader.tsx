import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { botChatItems } from "../../lib/bot-chat";
import type { BotChatStyle } from "../../stores/ui-store";
import type { SideChatsState } from "../../lib/side-chats";
import type { WorkspaceSession } from "../../types/workspace";
import { BubbleReplies, ChatBotIdentity, HideLiveStartup, LiveWorkingMarkOverride, TurnActionsCopyOnly } from "../chat/ChatTimelineItems";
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
	/** While setup waits for a typed answer (a repo link), the composer shows and its message goes here, not to the bot. */
	setupAnswer?: (text: string) => void;
	hideStartup: boolean;
	/** The box in the rail's Subagents tab, where the chat lists its subagents. */
	subagentContainer?: HTMLDivElement | null;
	onRevealSubagents?: () => void;
	/** The box in the rail's Side chat tab, where the chat draws its side chats. */
	sideChatContainer?: HTMLDivElement | null;
	onSideChatsChange?: (state: SideChatsState) => void;
};

/**
 * A bot's chat, drawn in the style chosen in its settings. Every style reads the
 * same home session through the same chat: a style only sets what the chat shows
 * (Bubbles: replies in bubbles, no "Worked for"), so switching keeps the chat,
 * its scroll and its draft where they are instead of mounting a new one.
 */
export function BotChatReader({ style, bot, hostId, home, timelineStart, setupActive, setupAnswer, hideStartup, subagentContainer, onRevealSubagents, sideChatContainer, onSideChatsChange }: BotChatReaderProps & { style: BotChatStyle }) {
	const { t } = useTranslation();
	const ops = useBotOps();
	return (
		// The bot's face stands in for the chat's loader ("Setting up session", "Thinking").
		<LiveWorkingMarkOverride.Provider value={<BotMascot color={bot.color} size="sm" />}>
			{/* Named on the line where its orchestrator became a bot. */}
			<ChatBotIdentity.Provider value={{ name: bot.name, face: <BotMascot color={bot.color} className="size-icon-md" /> }}>
			{/* The bot's replies offer Copy only: no Roll back or Fork. */}
			<TurnActionsCopyOnly.Provider value>
				<BubbleReplies.Provider value={style === "bubbles"}>
					<HideLiveStartup.Provider value={hideStartup}>
						<SessionChatSurface
							key={home.id}
							session={home}
							hostId={hostId}
							itemFilter={botChatItems}
							welcomeHeading={bot.objective || (bot.orchestrator ? t("orchestratorView.pageTitle") : t("bots.page.title"))}
							welcomeLead={<BotLookPopover name={bot.name} look={bot.color} disabled={ops.updating} onChange={(color) => ops.update({ color })} />}
							welcomePrompts={false}
							composerTray={<BotRepoTray bot={bot} />}
							subagentContainer={subagentContainer}
							onRevealSubagents={onRevealSubagents}
							sideChatContainer={sideChatContainer}
							onSideChatsChange={onSideChatsChange}
							timelineStart={timelineStart}
							// An open setup question shows even while older messages are still unread.
							timelineStartWithOlder={setupActive}
							openDocked
							// No composer while the setup questions are open, unless one waits for a typed answer; it comes back once they are answered.
							hideComposer={setupActive && !setupAnswer}
							claimSend={setupActive ? setupAnswer : undefined}
						/>
					</HideLiveStartup.Provider>
				</BubbleReplies.Provider>
			</TurnActionsCopyOnly.Provider>
			</ChatBotIdentity.Provider>
		</LiveWorkingMarkOverride.Provider>
	);
}

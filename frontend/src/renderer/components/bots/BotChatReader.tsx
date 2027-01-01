import { type CSSProperties, type DragEvent, type ReactNode, Suspense, lazy, memo, useContext, useMemo } from "react";
import { ChatPROwners, useChatPROwners } from "../../hooks/usePullRequestPreview";
import { useTranslation } from "react-i18next";
import { useHostConnection } from "../../hooks/useHostConnection";
import { useReportSessionRead } from "../../hooks/useReportSessionRead";
import { botChatItems } from "../../lib/bot-chat";
import { botBubbleColorVar } from "../../lib/bot-palette";
import { botFaceKey, useShareBotFace } from "../../stores/bot-face-store";
import { useMarkBotChatRead } from "../../stores/session-read-store";
import type { BotChatStyle } from "../../stores/ui-store";
import type { SideChatTabs, SideChatsState } from "../../lib/side-chats";
import type { WorkspaceSession } from "../../types/workspace";
import { BubbleReplies, ChatBotIdentity, HideLiveStartup, HideTurnChanges, LiveWorkingMarkOverride, ReportChatSetUp, TurnActionsCopyOnly } from "../chat/ChatTimelineItems";
import type { SubagentTabsHost } from "../chat/SubagentPanel";
import { SendsDirectly } from "../chat/chatBubble";
import { CloudSessionChatSurface } from "../chat/CloudSessionChatSurface";
import { SessionChatSurface } from "../chat/SessionChatSurface";
import { NewChatOffer } from "../chat/WorkerUpdates";
import { BotLookPopover } from "./BotLookPopover";
import { BotMascot } from "./BotMascot";
import { BotRepoTray } from "./BotRepoTray";
import { type BotView, useBotOps } from "./bot-ops";
import { WorkingMascot } from "./useMascotPose";

const SlackInvite = lazy(() => import("../chat/SlackOffer").then((module) => ({ default: module.SlackInvite })));

export type BotChatReaderProps = {
	bot: BotView;
	/** The host the home session runs on, for a self-hosted project's orchestrator. */
	hostId?: string;
	/** The bot's home session: the conversation every style reads. */
	home: WorkspaceSession;
	arrival?: () => Promise<void>;
	movedAt?: string;
	/** Something is drawn over the chat, so its replies are not being read. */
	covered?: boolean;
	assistantMessageTimes?: readonly number[];
	/** Setup's question or answers, drawn at the top of the thread. */
	timelineStart?: ReactNode;
	setupActive: boolean;
	hideStartup: boolean | "all";
	/** Called once a new orchestrator's loader can go (see ReportChatSetUp). */
	onSetUp?: (quiet?: boolean) => void;
	/** The box in the rail's Subagents tab, where the chat lists its subagents. */
	connectorsContainer?: HTMLDivElement | null;
	subagentContainer?: HTMLDivElement | null;
	onRevealSubagents?: () => void;
	/** An orchestrator's page: each subagent opens in a tab of its own there. */
	subagentTabs?: SubagentTabsHost;
	/** The box in the rail's Side chat tab, where the chat draws its side chats. */
	sideChatContainer?: HTMLDivElement | null;
	onSideChatTabsChange?: (tabs: SideChatTabs) => void;
	onSideChatsChange?: (state: SideChatsState) => void;
	/** Opens the rail's Files tab on what changed. */
	onOpenFiles?: () => void;
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void;
	/** Opens a web link in the rail's Browser tab. */
	onOpenLinkInBrowser?: (uri: string) => Promise<void>;
	/** Browser takeover handoff control rendered above the local composer. */
	browserHandoff?: ReactNode;
};

/**
 * A bot's chat, drawn in the style chosen in its settings. Every style reads the
 * same home session through the same chat: a style only sets what the chat shows
 * (Bubbles: replies in bubbles, no "Worked for"), so switching keeps the chat,
 * its scroll and its draft where they are instead of mounting a new one.
 */
export const BotChatReader = memo(function BotChatReader({ style, bot, hostId, home, arrival, movedAt, covered = false, assistantMessageTimes, timelineStart, setupActive, hideStartup, onSetUp, connectorsContainer, subagentContainer, onRevealSubagents, subagentTabs, sideChatContainer, onSideChatTabsChange, onSideChatsChange, onOpenFiles, onOpenArtifact, onOpenLinkInBrowser, browserHandoff }: BotChatReaderProps & { style: BotChatStyle }) {
	const { t } = useTranslation();
	const ops = useBotOps();
	const chatPROwners = useChatPROwners(home, ops.prSessions ?? ops.sessions.data);
	// A host's chat reads through the host's own address; without it the chat shows as offline.
	const { baseUrl: hostBase } = useHostConnection(hostId);
	useMarkBotChatRead(home, assistantMessageTimes);
	useReportSessionRead(home, hostId);
	const offersSlack = !setupActive && !ops.readOnly && !home.lastUserMessageAt;
	const newChatOffer = useMemo(() => (offersSlack ? <Suspense fallback={null}><SlackInvite projectId={home.workspaceId} hostId={hostId} /></Suspense> : null), [offersSlack, home.workspaceId, hostId]);
	// What a bot's chat changes in a session chat, local or Cloud alike.
	const chat = {
		itemFilter: botChatItems,
		movedAt,
		welcomeHeading: bot.objective || t("orchestratorView.pageTitle"),
		welcomeLead: <BotLookPopover name={bot.name} look={bot.color} disabled={ops.updating || ops.readOnly} onChange={(color) => ops.update({ color })} />,
		welcomePrompts: false,
		composerTray: ops.readOnly ? undefined : <BotRepoTray bot={bot} />,
		timelineStart,
		// An open setup question shows even while older messages are still unread.
		timelineStartWithOlder: setupActive,
		openDocked: true,
		// No composer while the setup questions are open; it comes back once they are answered.
		hideComposer: setupActive,
		sideChatContainer,
		onSideChatsChange,
		onSideChatTabsChange,
		onOpenFiles,
		onOpenArtifact,
		subagentContainer,
		onRevealSubagents,
	};
	return (
		// The bot's face stands in for the chat's loader ("Setting up session", "Thinking").
		<LiveWorkingMarkOverride.Provider value={<WorkingRowFace color={bot.color} shareKey={botFaceKey(hostId, home.id)} />}>
			<NewChatOffer.Provider value={newChatOffer}>
			{/* Named on the line where its orchestrator became a bot. */}
			<ChatBotIdentity.Provider value={{ name: bot.name, face: <BotMascot color={bot.color} className="size-icon-md" /> }}>
			{/* The bot's replies offer Copy only: no Roll back or Fork. */}
			<TurnActionsCopyOnly.Provider value>
			<HideTurnChanges.Provider value>
				<BubbleReplies.Provider value={style === "bubbles"}>
					<HideLiveStartup.Provider value={hideStartup}>
					<ReportChatSetUp.Provider value={onSetUp}>
					{/* Every message goes straight to the bot: none waits in a queue. */}
					<SendsDirectly.Provider value>
						{/* Text here can be selected, but nothing is picked up and dragged: not a selection, a link or a worker's card. A row made to be dragged, such as a queued message, still is. */}
						<div className="contents" data-testid="bot-chat-no-drag" data-bot-bubbles={style === "bubbles" && botBubbleColorVar(bot.color) ? "" : undefined} style={{ "--bot-bubble": botBubbleColorVar(bot.color) } as CSSProperties} onDragStart={keepInPlace}>
						<ChatPROwners.Provider value={chatPROwners}>
						{home.cloud ? (
							// An orchestrator in Orchestrator Cloud: the Cloud chat, changed the same way.
							<CloudSessionChatSurface key={home.id} session={home} {...chat} reportsRead={!covered} arrival={arrival} onOpenLinkInBrowser={onOpenLinkInBrowser} />
						) : (
							<SessionChatSurface
								key={home.id}
								session={home}
								hostId={hostId}
								assetBaseUrl={hostBase}
								daemonReady={hostId ? Boolean(hostBase) : undefined}
								{...chat}
								arrival={arrival}
								pullRequestPanelSessions={ops.prSessions ?? ops.sessions.data}
								connectorsContainer={connectorsContainer}
								subagentTabs={subagentTabs}
								browserHandoff={browserHandoff}
							/>
						)}
						</ChatPROwners.Provider>
						</div>
					</SendsDirectly.Provider>
					</ReportChatSetUp.Provider>
					</HideLiveStartup.Provider>
				</BubbleReplies.Provider>
			</HideTurnChanges.Provider>
			</TurnActionsCopyOnly.Provider>
			</ChatBotIdentity.Provider>
			</NewChatOffer.Provider>
		</LiveWorkingMarkOverride.Provider>
	);
});

function keepInPlace(event: DragEvent<HTMLDivElement>) {
	const from = event.target instanceof Element ? event.target : (event.target as Node).parentElement;
	if (!from?.closest('[draggable="true"]')) event.preventDefault();
}

/** The face in the bot's working row. Its other faces (the sidebar's) think and rest with it. */
function WorkingRowFace({ color, shareKey }: { color: string; shareKey: string }) {
	useShareBotFace(shareKey, useContext(WorkingMascot));
	return <BotMascot color={color} className="size-6" />;
}

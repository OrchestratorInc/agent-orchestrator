import { type ReactNode, useMemo } from "react";
import { BOT_COLORS } from "../../../../../packages/shared/orchestrator/bot-look";
import { useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { useBotChatStyle } from "../../stores/ui-store";
import { isOrchestratorSession, type WorkspaceSession } from "../../types/workspace";
import { BotEraLook, ChatBotIdentity } from "../chat/ChatTimelineItems";
import { BotMascot } from "./BotMascot";

/**
 * Around the orchestrator's own chat (Orchestrator V2 off) of a project that
 * has been a bot: the stretch of the chat written as the bot keeps the bot's
 * name, face and chat style, between its "moved to Orchestrator V2" and "Switched back" lines.
 */
export function OrchestratorBotEra({ session, children }: { session: WorkspaceSession; children: ReactNode }) {
	// A remote host's chat reads that host's projects, never this machine's.
	const local = useWorkspaceQuery({ enabled: !session.hostId });
	const remote = useRemoteHostWorkspacesQuery(session.hostId ?? "", { enabled: Boolean(session.hostId) && isOrchestratorSession(session) });
	const workspaces = (session.hostId ? remote.data : local.data) ?? [];
	const bot = isOrchestratorSession(session) ? workspaces.find((workspace) => workspace.id === session.workspaceId)?.identity : undefined;
	const style = useBotChatStyle(session.workspaceId);
	const name = bot?.name;
	const color = bot ? bot.color || BOT_COLORS[0] : undefined;
	const identity = useMemo(
		() => (name && color ? { name, face: <BotMascot color={color} className="size-icon-md" /> } : undefined),
		[name, color],
	);
	const look = useMemo(
		() => (color ? { face: <BotMascot color={color} size="sm" />, bubbles: style === "bubbles" } : undefined),
		[color, style],
	);
	if (!identity || !look) return <>{children}</>;
	return (
		<ChatBotIdentity.Provider value={identity}>
			<BotEraLook.Provider value={look}>{children}</BotEraLook.Provider>
		</ChatBotIdentity.Provider>
	);
}

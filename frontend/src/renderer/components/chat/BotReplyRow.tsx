import { useTranslation } from "react-i18next";
import { useCloudProjectsQuery } from "../../hooks/useWorkspaceQuery";
import { CLOUD_LINK_HOST, sessionLink } from "../../lib/session-links";
import { cn } from "../../lib/utils";
import type { BotReplyDetail } from "../../types/conversation";
import { BotMascot, type BotMascotSize } from "../bots/BotMascot";
import { BubbleCopyMenu } from "./BubbleCopyMenu";
import { REPLY_BUBBLE_CLASS, tightBubbleRef } from "./chatBubble";
import { SessionLabelLink, useChatLinkWorkspaces } from "./ChatMarkdown";
import { formatTime } from "./ChatTimelineItems";
import { AgentProse } from "./WorkerUpdates";

function ReplyMascot({ reply, color, size }: { reply: BotReplyDetail; color: string; size: BotMascotSize }) {
	return reply.cloudOrgId ? <CloudMascot projectId={reply.projectId} size={size} /> : <BotMascot color={color} size={size} />;
}

function CloudMascot({ projectId, size }: { projectId: string; size: BotMascotSize }) {
	const { data } = useCloudProjectsQuery();
	return <BotMascot color={data?.find((project) => project.id === projectId)?.identity?.color ?? ""} size={size} />;
}

/** A mentioned orchestrator in this chat: its message in a bubble under its name, or one line when none came. */
export function BotReplyRow({ reply, createdAt }: { reply: BotReplyDetail; createdAt: string }) {
	const { t } = useTranslation();
	const workspace = useChatLinkWorkspaces().find((candidate) => candidate.id === reply.projectId);
	const look = workspace?.identity?.color ?? "";
	const href = (workspace || reply.cloudOrgId) && reply.sessionId ? sessionLink(reply.projectId, reply.sessionId, reply.cloudOrgId && CLOUD_LINK_HOST) : undefined;
	if (reply.status === "failed" || reply.private) {
		const line = reply.private ? "chat.botReply.private"
			: reply.reason === "not_delivered" || reply.reason === "awaiting_user" ? "chat.botReply.notDelivered"
			: reply.reason === "unconfirmed" ? "chat.botReply.unconfirmed"
			: "chat.botReply.noAnswer";
		return (
			<div data-bot-reply={reply.private ? "private" : "failed"} className="flex min-w-0 items-center gap-3 py-2 text-caption text-muted-foreground">
				<span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
				<div className="flex min-w-0 items-center gap-1.5">
					<ReplyMascot reply={reply} color={look} size="xs" />
					<span className="truncate">{t(line, { name: reply.name })}</span>
					{reply.reason === "awaiting_user" ? (
						<>
							<span aria-hidden="true">·</span>
							<span className="shrink-0 text-warning">{t("chat.botReply.needsInput")}</span>
						</>
					) : null}
					{href ? (
						<>
							<span aria-hidden="true">·</span>
							<SessionLabelLink href={href} className="shrink-0 text-foreground underline underline-offset-2">
								{t(reply.reason && reply.reason !== "awaiting_user" ? "chat.botReply.checkChat" : "chat.botReply.openChat")}
							</SessionLabelLink>
						</>
					) : null}
				</div>
				<span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
			</div>
		);
	}
	const bubble = (
		<div ref={tightBubbleRef} className={cn(REPLY_BUBBLE_CLASS, "min-w-0 self-start")}>
			<div className="mb-1 flex items-center gap-2">
				<ReplyMascot reply={reply} color={look} size="sm" />
				{href ? (
					<SessionLabelLink href={href} className="min-w-0 truncate font-medium text-foreground decoration-foreground/40 underline-offset-2 hover:underline">
						{reply.name}
					</SessionLabelLink>
				) : <span className="min-w-0 truncate font-medium text-foreground">{reply.name}</span>}
				<span className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatTime(createdAt)}</span>
				{reply.status === "needs_input" ? <span className="shrink-0 text-xs text-warning">{t("chat.botReply.needsInput")}</span> : null}
			</div>
			{reply.status === "working" ? <span className="text-muted-foreground">{t("chat.botReply.working")}</span> : <AgentProse text={reply.text} />}
		</div>
	);
	return (
		<div data-bot-reply={reply.status} className="flex min-w-0 flex-col py-0.75">
			{reply.status === "working" ? bubble : <BubbleCopyMenu text={reply.text}>{bubble}</BubbleCopyMenu>}
		</div>
	);
}

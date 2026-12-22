import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import type { BotReplyDetail, ConversationMessage } from "../../types/conversation";
import type { WorkspaceSummary } from "../../types/workspace";
import { BotMascot } from "../bots/BotMascot";

/** What an orchestrator the user mentioned here answered, under its own name. */
export function BotReplyRow({ reply, message, render }: { reply: BotReplyDetail; message: Omit<ConversationMessage, "text">; render: (message: ConversationMessage) => React.ReactNode }) {
	const { t } = useTranslation();
	const select = useCallback((projects: WorkspaceSummary[]) => projects.find((project) => project.id === reply.projectId)?.identity?.color ?? "", [reply.projectId]);
	const { data: look = "" } = useQuery<WorkspaceSummary[], Error, string>({ queryKey: workspaceQueryKeyForHost(undefined), enabled: false, select });
	return (
		<div data-bot-reply={reply.status} className="flex min-w-0 flex-col gap-1">
			<div className="flex min-w-0 items-center gap-2">
				<BotMascot color={look} size="sm" />
				<span className="truncate text-sm font-medium text-foreground">{reply.name}</span>
				{reply.status === "failed" ? <span className="text-xs text-destructive">{t("chat.botReply.failed")}</span> : null}
				{reply.status === "needs_input" ? <span className="text-xs text-warning">{t("chat.botReply.needsInput")}</span> : null}
			</div>
			{render({ ...message, text: reply.text })}
		</div>
	);
}

import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import type { QuickReply } from "../../types/conversation";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

/** The replies the orchestrator's latest message offers, and the message they sit under. */
export const QuickReplies = createContext<{
	messageId: string;
	replies: readonly QuickReply[];
	disabled: boolean;
	onPick: (index: number) => void;
} | undefined>(undefined);

export function QuickReplyStrip() {
	const { t } = useTranslation();
	const offer = useContext(QuickReplies);
	if (!offer) return null;
	return (
		<div role="group" aria-label={t("chat.quickReplies.label")} className="chat-reply-enter mt-2 flex max-w-xl flex-wrap gap-1.5" data-quick-replies="">
			{offer.replies.map((reply, index) => {
				const chip = (
					<Pressable
						key={reply.label}
						disabled={offer.disabled}
						onClick={() => offer.onPick(index)}
						className={cn(
							"chat-quick-reply min-w-0 max-w-full break-words rounded-full px-3 py-1 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50",
							!reply.recommended && "text-foreground",
						)}
						data-recommended={reply.recommended ? "" : undefined}
					>
						{reply.label}
						{reply.recommended ? <span className="sr-only">{`, ${t("chat.quickReplies.recommended")}`}</span> : null}
					</Pressable>
				);
				const sends = reply.text === reply.label ? null : reply.text;
				if (!sends && !reply.recommended) return chip;
				return (
					<Tooltip key={reply.label}>
						<TooltipTrigger asChild>{chip}</TooltipTrigger>
						<TooltipContent side="bottom" className="max-w-80">
							{reply.recommended ? <div aria-hidden="true" className="text-muted-foreground">{t("chat.quickReplies.recommended")}</div> : null}
							{sends}
						</TooltipContent>
					</Tooltip>
				);
			})}
		</div>
	);
}

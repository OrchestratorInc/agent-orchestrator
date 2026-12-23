import { createContext, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { Reply, SmilePlus } from "@/components/app-icons";
import type { ConversationItem, ConversationMessage } from "../../types/conversation";
import { Button } from "../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

const REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🤔", "🔥"];

export interface BotMessageTarget {
	message: ConversationMessage;
	text: string;
	start: number;
}

export const BotMessageAction = createContext<((target: BotMessageTarget, emoji?: string) => void) | undefined>(undefined);

export const BotReactions = createContext<ReadonlyMap<string, string> | undefined>(undefined);

export function botReactions(items: readonly ConversationItem[]) {
	const reactions = new Map<string, string>();
	for (const item of items) {
		if (item.kind !== "message" || item.role !== "user" || !REACTIONS.includes(item.text) || item.content?.length !== 1) continue;
		const ref = item.content[0];
		if (ref.type !== "excerpt" || !ref.sourceMessageId || !ref.snapshot?.sourceRange) continue;
		const key = JSON.stringify([ref.sourceMessageId, ref.sourceRevision ?? 0, ref.snapshot.sourceRange.start]);
		const previous = reactions.get(key) ?? "";
		if (!previous.includes(item.text)) reactions.set(key, previous + item.text);
	}
	return reactions;
}

export function BotReactionMarker({ message, start }: Pick<BotMessageTarget, "message" | "start">) {
	const reactions = useContext(BotReactions);
	const emojis = reactions?.get(JSON.stringify([message.id, message.revision, start]));
	return emojis ? <span className="shrink-0 text-label">{emojis}</span> : null;
}

export function BotMessageActions(target: BotMessageTarget) {
	const action = useContext(BotMessageAction);
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	if (!action || !target.text.trim() || target.message.streaming) return null;
	return (
		<>
			<Tooltip>
				<TooltipTrigger asChild>
					<Button type="button" variant="quiet" size="icon-sm" aria-label={t("chat.botReply")} onClick={() => action(target)}>
						<Reply aria-hidden="true" className="size-icon-sm" />
					</Button>
				</TooltipTrigger>
				<TooltipContent>{t("chat.botReply")}</TooltipContent>
			</Tooltip>
			{target.message.role === "assistant" ? (
				<Popover open={open} onOpenChange={setOpen}>
					<PopoverTrigger asChild>
						<Button type="button" variant="quiet" size="icon-sm" aria-label={t("chat.botReact")} title={t("chat.botReact")}>
							<SmilePlus aria-hidden="true" className="size-icon-sm" />
						</Button>
					</PopoverTrigger>
					<PopoverContent side="top" className="flex gap-0.5 p-1" aria-label={t("chat.botReact")}>
						{REACTIONS.map(emoji => (
							<Button key={emoji} type="button" variant="quiet" size="icon-sm" onClick={() => {
								setOpen(false);
								action(target, emoji);
							}}>
								<span className="text-subtitle">{emoji}</span>
							</Button>
						))}
					</PopoverContent>
				</Popover>
			) : null}
		</>
	);
}

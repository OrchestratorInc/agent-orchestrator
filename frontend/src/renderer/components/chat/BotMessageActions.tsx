import { REACTION_PREFIX } from "../../../../../packages/shared/chat/reaction";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Smile, Undo2, X } from "@/components/app-icons";
import type { ConversationLocalEcho } from "../../hooks/useConversation";
import type { ConversationItem, ConversationSnapshot, ConversationMessage } from "../../types/conversation";
import { markdownPreviewLines } from "./AsideMarker";
import type { ChatAnnotationSummaryItem } from "./ChatAnnotationSummary";
import { Pressable } from "../ui/pressable";
import { Button } from "../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

/** The bot a chat belongs to (a bot's chat): its name and face, for the line where its orchestrator became a bot. */
export const ChatBotIdentity = createContext<{ name: string; face: ReactNode } | undefined>(undefined);

export const REPLY_PREFIX = "bot-reply:";

export function BotReplyPreview({ quote, onSelect, onClose, disabled }: {
	quote: ChatAnnotationSummaryItem;
	onSelect?: (quote: ChatAnnotationSummaryItem) => void;
	onClose?: () => void;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const bot = useContext(ChatBotIdentity);
	const own = quote.id?.startsWith(REPLY_PREFIX + "user:");
	const sender = own ? t("chat.botYou") : bot?.name ?? t("chat.excerpt.fromAgent");
	const preview = useMemo(() => {
		const snippet = quote.text.slice(0, 512);
		return markdownPreviewLines(snippet).join(" ") || snippet;
	}, [quote.text]);
	return (
		<div className="flex min-w-0 items-center gap-2 rounded-lg bg-muted/60 px-2.5 py-2" data-bot-reply="">
			<Pressable
				className="min-w-0 flex-1 border-l-2 border-primary/70 pl-2 text-left"
				disabled={!onSelect}
				onClick={() => onSelect?.(quote)}
			>
				<span className="block truncate text-xs font-medium text-foreground">{sender}</span>
				<span className="block truncate text-control text-muted-foreground">{preview}</span>
			</Pressable>
			{onClose ? (
				<Button type="button" size="icon-sm" variant="quiet" aria-label={t("chat.cancelReply")} disabled={disabled} onClick={onClose}>
					<X aria-hidden="true" className="size-icon-sm" />
				</Button>
			) : null}
		</div>
	);
}

const REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🤔", "🔥"];

export interface BotMessageTarget {
	message: ConversationMessage;
	text: string;
	start: number;
}

export const BotMessageAction = createContext<((target: BotMessageTarget, emoji?: string) => void) | undefined>(undefined);

export interface BotReaction {
	id: string;
	emoji: string;
}

export const BotReactions = createContext<{
	entries: ReadonlyMap<string, BotReaction>;
	remove: (id: string) => void;
} | undefined>(undefined);

/** The reactions that joined running work, which the transcript leaves out but what a wake shows depends on. */
export const JoinedReactions = createContext<readonly ConversationItem[]>([]);

export function readRemovedReactions(storageKey: string): Set<string> {
	try {
		const ids: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
		if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === "string"));
	} catch {
		return new Set();
	}
	return new Set();
}

export { REACTION_PREFIX };

export function reactionKey(messageId: string, revision: number, start: number) {
	return JSON.stringify([messageId, revision, start]);
}

export function botReactionOf(item: ConversationItem) {
	if (item.kind === "activity" && item.detail?.event === "steer") {
		const ref = item.detail.content?.find(block => block.excerpt?.reference?.id?.startsWith(REACTION_PREFIX))?.excerpt?.reference;
		if (ref?.id) return { id: ref.id, text: item.detail.text ?? item.summary, messageId: ref.messageId, revision: ref.revision, start: ref.snapshot?.sourceRange?.start };
	}
	const sent = item.kind === "message"
		? item.role === "user" ? item : undefined
		: item.detail?.event === "steer" ? { content: item.detail.content, text: item.detail.text ?? item.summary } : undefined;
	const ref = sent?.content?.find(block => block.type === "excerpt" && block.annotationId?.startsWith(REACTION_PREFIX));
	if (sent && ref?.annotationId) return { id: ref.annotationId, text: sent.text, messageId: ref.sourceMessageId, revision: ref.sourceRevision, start: ref.snapshot?.sourceRange?.start };
	return undefined;
}

export function botTranscript(source: ConversationSnapshot, echoes: ConversationLocalEcho[] | undefined, carriesReports: (item: ConversationItem) => boolean) {
	const reactions = new Map<string, BotReaction>();
	function recordReaction(id: string, text: string, messageId?: string, revision = 0, start?: number) {
		const firstLine = text.replace(/^Ultracode:\r?\n/, "").split("\n", 1)[0]?.trim();
		const emoji = REACTIONS.find(value => value === firstLine);
		if (emoji && messageId && start !== undefined) {
			reactions.set(reactionKey(messageId, revision, start), { id, emoji });
		}
	}

	const joinedReactions: ConversationItem[] = [];
	const items = source.items.filter(item => {
		const reaction = botReactionOf(item);
		if (!reaction) return true;
		if (item.kind === "activity") joinedReactions.push(item);
		recordReaction(reaction.id, reaction.text, reaction.messageId, reaction.revision, reaction.start);
		return carriesReports(item);
	});
	const localEchos = echoes?.filter(echo => {
		const ref = echo.excerpts?.find(block => block.id?.startsWith(REACTION_PREFIX));
		if (!ref?.id) return true;
		recordReaction(ref.id, echo.text, ref.messageId, ref.revision, ref.snapshot?.sourceRange?.start);
		return false;
	});
	return {
		snapshot: items.length === source.items.length ? source : { ...source, items },
		localEchos: localEchos?.length === echoes?.length ? echoes : localEchos,
		reactionEntries: Array.from(reactions),
		joinedReactions,
	};
}

export function BotReactionMarker({ message, start }: Pick<BotMessageTarget, "message" | "start">) {
	const reactions = useContext(BotReactions);
	const { t } = useTranslation();
	const reaction = reactions?.entries.get(reactionKey(message.id, message.revision, start));
	if (!reactions || !reaction) return null;
	const label = t("chat.removeReaction", { emoji: reaction.emoji });
	return (
		<span className="chat-bot-reaction" data-bot-reaction="" contentEditable={false}>
			<Tooltip key={reaction.id}>
				<TooltipTrigger asChild>
					<Button
						type="button"
						variant="quiet"
						size="icon-sm"
						aria-label={label}
						onClick={() => reactions.remove(reaction.id)}
					>
						{reaction.emoji}
					</Button>
				</TooltipTrigger>
				<TooltipContent>{label}</TooltipContent>
			</Tooltip>
		</span>
	);
}

export function BotMessageActions(target: BotMessageTarget) {
	const action = useContext(BotMessageAction);
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	if (!action || !target.text.trim() || target.message.streaming) return null;
	return (
		<>
			{target.message.role === "assistant" ? (
				<Popover open={open} onOpenChange={setOpen}>
					<PopoverTrigger asChild>
						<Button type="button" variant="quiet" size="icon-sm" aria-label={t("chat.botReact")} title={t("chat.botReact")}>
							<Smile aria-hidden="true" className="size-icon-md" />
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
			<Tooltip>
				<TooltipTrigger asChild>
					<Button type="button" variant="quiet" size="icon-sm" aria-label={t("chat.botReply")} onClick={() => action(target)} data-swipe-reply-action="">
						<Undo2 aria-hidden="true" className="size-icon-md" />
					</Button>
				</TooltipTrigger>
				<TooltipContent>{t("chat.botReply")}</TooltipContent>
			</Tooltip>
		</>
	);
}

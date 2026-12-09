import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, ChevronDown } from "@/components/app-icons";
import { formatTimeCompact } from "../../lib/format-time";
import { cn } from "../../lib/utils";
import type { ConversationActivity, ConversationLastRequest, ConversationMessage } from "../../types/conversation";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { humanVisibleText } from "./ChatTimelineItems";
import { stagedAttachmentParts } from "./messageAttachments";

export type SentHumanItem = ConversationMessage | ConversationActivity;

export interface LastRequest {
	text: string;
	at: string;
	opening: boolean;
	truncated?: boolean;
	target?: { messageId: string } | { activitySequence: number };
}

export function sentItemText(item: SentHumanItem): string {
	return item.kind === "message" ? item.text : item.detail?.text ?? item.summary;
}

export function userRequestBody(text: string): string {
	return stagedAttachmentParts(humanVisibleText(text)).body;
}

export function pickLastRequest({ sent, pendingEcho, server, wholeHistoryLoaded }: {
	sent: readonly SentHumanItem[];
	pendingEcho?: { text: string; createdAt: string; opening?: boolean; continuation?: boolean };
	server?: ConversationLastRequest;
	wholeHistoryLoaded: boolean;
}): LastRequest | undefined {
	const echoText = pendingEcho && !pendingEcho.continuation ? userRequestBody(pendingEcho.text) : "";
	if (pendingEcho && echoText.trim()) return { text: echoText, at: pendingEcho.createdAt, opening: Boolean(pendingEcho.opening) };
	const requests = sent.filter((item) => !(item.kind === "message" ? item.continuation : item.detail?.continuation) && userRequestBody(sentItemText(item)).trim());
	const loaded = requests.at(-1);
	const serverText = server ? userRequestBody(server.text) : "";
	if (server && serverText.trim() && (!loaded || server.sequence > loaded.sequence)) {
		return {
			text: serverText,
			at: server.createdAt,
			opening: Boolean(server.opening),
			truncated: server.truncated,
			target: server.kind === "steer" ? { activitySequence: server.sequence } : { messageId: server.id },
		};
	}
	if (!loaded) return undefined;
	return {
		text: userRequestBody(sentItemText(loaded)),
		at: loaded.createdAt,
		opening: server ? server.id === loaded.id && Boolean(server.opening) : wholeHistoryLoaded && requests.length === 1 && loaded.kind === "message",
		target: loaded.kind === "message" ? { messageId: loaded.id } : { activitySequence: loaded.sequence },
	};
}

export function LastRequestBar({ request, onShow }: { request: LastRequest; onShow?: (request: LastRequest) => void }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const textId = useId();
	const showLabel = t("chat.lastRequest.show");
	const label = t(request.opening ? "chat.lastRequest.startedWith" : "chat.lastRequest.yours");
	return (
		<div data-testid="last-request" className="flex shrink-0 border-b border-border px-4 py-1.5">
			<div className="mx-auto flex w-full min-w-0 max-w-3xl items-start gap-1">
				<Pressable
					aria-expanded={expanded}
					aria-label={label}
					aria-describedby={textId}
					onClick={() => setExpanded((open) => !open)}
					className="group flex min-w-0 flex-1 items-start gap-1.5 rounded-(--radius-control) py-0.5 text-xs text-muted-foreground transition-colors duration-fast hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
				>
					<ChevronDown
						aria-hidden="true"
						className={cn("mt-0.5 size-icon-xs shrink-0 transition-transform duration-fast ease-out motion-reduce:transition-none", !expanded && "-rotate-90")}
					/>
					<span id={textId} data-testid="last-request-text" className={cn("min-w-0 flex-1 whitespace-pre-wrap break-words", expanded ? "max-h-48 overflow-y-auto" : "line-clamp-2")}>
						<span className="font-medium text-foreground">{label}</span>
						<span className="text-passive">{` · ${formatTimeCompact(request.at)}`}</span>
						{`: ${request.text}${request.truncated ? "…" : ""}`}
					</span>
				</Pressable>
				{onShow && request.target ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button type="button" variant="quiet" size="icon-xs" aria-label={showLabel} onClick={() => onShow(request)}>
								<ArrowUp aria-hidden="true" className="size-icon-xs" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{showLabel}</TooltipContent>
					</Tooltip>
				) : null}
			</div>
		</div>
	);
}

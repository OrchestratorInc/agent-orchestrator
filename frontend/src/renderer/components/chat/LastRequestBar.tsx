import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, ChevronDown } from "@/components/app-icons";
import { formatTimeCompact } from "../../lib/format-time";
import { cn } from "../../lib/utils";
import type { ConversationActivity, ConversationLastRequest, ConversationMessage, ConversationRequestItem } from "../../types/conversation";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { humanVisibleText } from "./ChatTimelineItems";
import { stagedAttachmentParts } from "./messageAttachments";

export type SentHumanItem = ConversationMessage | ConversationActivity;

export type ExchangeTarget = { messageId: string } | { activitySequence: number };

export interface ExchangeLine {
	text: string;
	at: string;
	truncated?: boolean;
	target?: ExchangeTarget;
}

export interface LastRequest {
	requests: ExchangeLine[];
	repliedTo?: ExchangeLine;
	opening: boolean;
}

const RUN_LIMIT = 5;
const COLLAPSED_REQUESTS = 3;
const REPLY_TAIL_CHARS = 160;

export function sentItemText(item: SentHumanItem): string {
	return item.kind === "message" ? item.text : item.detail?.text ?? item.summary;
}

export function userRequestBody(text: string): string {
	return stagedAttachmentParts(humanVisibleText(text)).body;
}

export function replyTail(text: string, truncated = false): string {
	const lines = text.trimEnd().split("\n").filter((line) => line.trim());
	let tail = lines.slice(-2).join("\n");
	let cut = truncated || lines.length > 2;
	if (tail.length > REPLY_TAIL_CHARS) {
		tail = tail.slice(tail.length - REPLY_TAIL_CHARS);
		const space = tail.indexOf(" ");
		if (space > 0 && space < 40) tail = tail.slice(space + 1);
		cut = true;
	}
	return cut ? `…${tail.trimStart()}` : tail;
}

type Candidate = ExchangeLine & { id?: string; sequence: number };

const targetOf = (item: Pick<ConversationRequestItem, "id" | "kind" | "sequence">): ExchangeTarget =>
	item.kind === "steer" ? { activitySequence: item.sequence } : { messageId: item.id };

const fromDaemon = (item: ConversationRequestItem): Candidate =>
	({ id: item.id, sequence: item.sequence, text: userRequestBody(item.text), at: item.createdAt, truncated: item.truncated, target: targetOf(item) });

const line = ({ text, at, truncated, target }: Candidate): ExchangeLine => ({ text, at, truncated, target });

export function pickLastRequest({ sent, replies, pendingEcho, server, wholeHistoryLoaded }: {
	sent: readonly SentHumanItem[];
	replies: readonly ConversationMessage[];
	pendingEcho?: { text: string; createdAt: string; opening?: boolean; continuation?: boolean };
	server?: ConversationLastRequest;
	wholeHistoryLoaded: boolean;
}): LastRequest | undefined {
	const requests: Candidate[] = [];
	for (const item of sent) {
		if (item.kind === "message" ? item.continuation : item.detail?.continuation) continue;
		const text = userRequestBody(sentItemText(item));
		if (!text.trim()) continue;
		requests.push({ id: item.id, sequence: item.sequence, text, at: item.createdAt, target: targetOf({ id: item.id, kind: item.kind === "message" ? "message" : "steer", sequence: item.sequence }) });
	}
	const echoText = pendingEcho && !pendingEcho.continuation ? userRequestBody(pendingEcho.text) : "";
	if (pendingEcho && echoText.trim()) requests.push({ sequence: Number.POSITIVE_INFINITY, text: echoText, at: pendingEcho.createdAt });
	const serverRequests = (server?.requests ?? []).map(fromDaemon).filter((request) => request.text.trim());
	const serverReply = server?.repliedTo ? { text: server.repliedTo.text, at: server.repliedTo.createdAt, truncated: server.repliedTo.truncated, target: targetOf(server.repliedTo) } : undefined;
	const newest = requests.at(-1);
	if (!newest) {
		return serverRequests.length > 0
			? { requests: serverRequests.map(line), repliedTo: serverReply, opening: Boolean(server?.opening) }
			: undefined;
	}
	const reply = replies.findLast((message) => message.sequence < newest.sequence);
	const run = requests.filter((request) => !reply || request.sequence > reply.sequence);
	if (reply || wholeHistoryLoaded || serverRequests.length === 0) {
		const opening = !reply && run.length === 1 && (newest.id === undefined
			? Boolean(pendingEcho?.opening)
			: serverRequests.length > 0
				? Boolean(server?.opening) && serverRequests.at(-1)?.id === newest.id
				: wholeHistoryLoaded && requests.length === 1 && "messageId" in (newest.target ?? {}));
		return {
			requests: run.slice(-RUN_LIMIT).map(line),
			repliedTo: reply ? { text: reply.text, at: reply.createdAt, target: { messageId: reply.id } } : undefined,
			opening,
		};
	}
	const merged = [...serverRequests.filter((request) => !run.some((loaded) => loaded.id === request.id)), ...run]
		.sort((a, b) => a.sequence - b.sequence);
	return { requests: merged.slice(-RUN_LIMIT).map(line), repliedTo: serverReply, opening: Boolean(server?.opening) && merged.length === 1 };
}

export function LastRequestBar({ request, agentName, onShow }: { request: LastRequest; agentName: string; onShow?: (line: ExchangeLine) => void }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const textId = useId();
	const showLabel = t("chat.lastRequest.show");
	const label = t(request.opening ? "chat.lastRequest.startedWith" : "chat.lastRequest.yours");
	const newest = request.requests.at(-1);
	const destination = request.repliedTo ?? request.requests[0];
	const shown = expanded ? request.requests : request.requests.slice(-COLLAPSED_REQUESTS);
	const earlier = request.requests.length - shown.length;
	const reply = request.repliedTo;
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
					<span id={textId} data-testid="last-request-text" className={cn("flex min-w-0 flex-1 flex-col whitespace-pre-wrap break-words", expanded && "max-h-64 overflow-y-auto")}>
						{reply ? (
							<span data-testid="last-request-reply" className={cn(!expanded && "line-clamp-2")}>
								<span className="font-medium text-foreground">{agentName}</span>
								{/* oxlint-disable-next-line ao/no-ellipsis-copy -- marks text the daemon cut, which CSS cannot see */}
								{`: ${expanded ? `${reply.truncated ? "…" : ""}${reply.text}` : replyTail(reply.text, reply.truncated)}`}
							</span>
						) : null}
						{earlier > 0 ? <span className="text-passive">{t("chat.lastRequest.earlier", { count: earlier })}</span> : null}
						{shown.map((item, index) => (
							<span key={`${item.at}:${index}`} data-testid="last-request-line" className={cn(!expanded && (reply || shown.length > 1 ? "line-clamp-1" : "line-clamp-2"))}>
								<span className="font-medium text-foreground">{request.opening ? label : t("chat.lastRequest.you")}</span>
								{item === newest ? <span className="text-passive">{` · ${formatTimeCompact(item.at)}`}</span> : null}
								{/* oxlint-disable-next-line ao/no-ellipsis-copy -- marks text the daemon cut, which CSS cannot see */}
								{`: ${item.text}${item.truncated ? "…" : ""}`}
							</span>
						))}
					</span>
				</Pressable>
				{onShow && destination?.target ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button type="button" variant="quiet" size="icon-xs" aria-label={showLabel} onClick={() => onShow(destination)}>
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

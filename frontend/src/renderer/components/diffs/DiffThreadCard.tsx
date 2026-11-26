import { useMutation } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Loader2, MoreHorizontal, Reply } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight } from "@/components/app-icons";
import { usePRCommentWrites } from "../../hooks/usePRCommentWrites";
import { useAddTextToChat } from "../../lib/chat-context-bus";
import { threadLocation, type DiffThread } from "../../lib/diff-threads";
import { formatTimeCompact } from "../../lib/format-time";
import { cn } from "../../lib/utils";
import type { WorkspaceSession } from "../../types/workspace";
import { PRAvatar, PRCommentBody, quoteForChat } from "../PRComments";
import { PRCommentComposer } from "../PRCommentComposer";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import type { DiffThreadState } from "./useDiffThreads";

function IconAction({ disabled, icon, label, onClick }: { disabled?: boolean; icon: ReactNode; label: string; onClick?: () => void }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex">
					<Button aria-label={label} disabled={disabled} onClick={onClick} size="icon-xs" variant="quiet">{icon}</Button>
				</span>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

/** The start of a comment as one line of plain text, for the folded row. */
export function threadSnippet(body: string): string {
	return body.replace(/```[\s\S]*?```/g, " ").replace(/[`*_>#~]/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
}

/**
 * A PR review thread under the line it is about. It sits in a band across the
 * diff and starts folded to one row (who, the start of the comment, how many);
 * opened, it is a rounded card with Reply, Resolve and Send to agent on one
 * row, and arrows to the thread before or after it. A resolved thread folds
 * back to one row. The card can scroll out of the virtualized diff and back, so
 * what must survive that (open or folded, an open reply and its text, what was
 * sent or resolved from here) lives in `state`, not here.
 */
export function DiffThreadCard({ entry, highlighted, hostId, onNext, onPrevious, session, state }: {
	entry: DiffThread;
	/** Just jumped to. */
	highlighted: boolean;
	hostId?: string;
	/** Jumps to the thread after this one in the diff; absent on the last. */
	onNext?: () => void;
	onPrevious?: () => void;
	session: WorkspaceSession;
	state: DiffThreadState;
}) {
	const { t } = useTranslation();
	const { key, pr, thread } = entry;
	const { canWrite, refresh, postComment, resolveThread, sendComment } = usePRCommentWrites(pr, session, hostId);
	const addToChat = useAddTextToChat(session.id, hostId);
	const [error, setError] = useState<string | null>(null);
	const first = thread.comments[0];
	const author = first?.author ?? "";
	const location = threadLocation(thread);
	const resolved = thread.resolved || state.resolvedHere.has(key);
	const sent = state.sent.has(key);
	const draft = state.replies.get(key);
	const open = state.expanded.has(key) || draft !== undefined;
	const fail = (reason: unknown, fallback: string) => setError(reason instanceof Error ? reason.message : fallback);

	const send = useMutation({
		mutationFn: () => sendComment({
			author,
			body: thread.comments.map((comment) => `@${comment.author}: ${comment.body}`).join("\n\n"),
			url: first?.url,
			location,
		}),
		onMutate: () => setError(null),
		onSuccess: () => state.markSent(key),
		onError: (reason) => fail(reason, t("pr.comments.sendFailed")),
	});
	const resolve = useMutation({
		mutationFn: () => resolveThread(first?.url ?? ""),
		onMutate: () => setError(null),
		onSuccess: async () => { state.markResolved(key); await refresh(); },
		onError: (reason) => fail(reason, t("pr.comments.resolveFailed")),
	});
	const post = useMutation({
		mutationFn: (body: string) => postComment({ body, threadId: thread.id }),
		onSuccess: async () => { state.closeReply(key); await refresh(); },
	});
	const quote = () => thread.comments.map((comment, index) => quoteForChat(
		comment.author,
		comment.body,
		index === 0 ? t("pr.comments.quoteOnFile", { location, number: pr.number }) : t("pr.comments.quoteReplied"),
		index === 0 ? comment.url : undefined,
	)).join("\n>\n");
	const authors = [...new Set(thread.comments.map((comment) => comment.author))].slice(0, 2);
	const label = t("files.threadOn", { location });

	return (
		<div
			className="w-full whitespace-normal border-y border-border/60 bg-muted/35 px-2.5 py-1.5 font-sans [contain:inline-size]"
			data-diff-thread={key}
			data-state={open ? "open" : "folded"}
			data-testid="diff-thread"
		>
			{!open ? (
				<Pressable
					aria-expanded={false}
					aria-label={t("files.threadShow", { name: author, location })}
					className={cn(
						"flex h-8 w-full min-w-0 items-center gap-2 rounded-lg border border-border bg-background pl-1.5 pr-1.5 text-xs transition-colors hover:bg-interactive-hover/40 focus-visible:ring-2 focus-visible:ring-ring/60",
						resolved && "text-muted-foreground",
						highlighted && "ring-2 ring-ring/60",
					)}
					onClick={() => state.toggle(key)}
				>
					<span className="flex shrink-0">
						{authors.map((name, index) => (
							<span className={cn("rounded-full ring-2 ring-background", index > 0 && "-ml-1.5")} key={name}>
								<PRAvatar bot={thread.comments.find((comment) => comment.author === name)?.isBot} name={name} size="md" />
							</span>
						))}
					</span>
					<span className={cn("shrink-0 font-semibold", resolved ? "text-muted-foreground" : "text-foreground")}>{author}</span>
					{resolved ? (
						<span className="inline-flex shrink-0 items-center gap-1 font-medium text-success">
							<Check aria-hidden="true" className="size-icon-xs" />
							{t("files.threadResolved")}
						</span>
					) : null}
					<span className="min-w-0 flex-1 truncate text-muted-foreground">{threadSnippet(first?.body ?? "")}</span>
					{thread.comments.length > 1 ? <span className="shrink-0 rounded-full bg-foreground/10 px-1.5 text-micro font-medium text-muted-foreground">{thread.comments.length}</span> : null}
					<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				</Pressable>
			) : (
				<article
					aria-label={label}
					className={cn(
						"flex min-w-0 max-w-[44rem] flex-col rounded-lg border border-border bg-background px-3 pb-1.5 pt-2 text-xs",
						highlighted && "ring-2 ring-ring/60",
					)}
				>
					<div className="flex min-w-0 items-center gap-2">
						<PRAvatar bot={first?.isBot} name={author} size="md" />
						<span className="min-w-0 truncate font-semibold text-foreground">{author}</span>
						{first?.isBot ? <span className="shrink-0 rounded-sm border border-border px-1 text-micro font-medium text-muted-foreground">{t("pr.comments.bot")}</span> : null}
						{first?.createdAt ? <span className="shrink-0 text-muted-foreground" title={first.createdAt}>{formatTimeCompact(first.createdAt)}</span> : null}
						{resolved ? <span className="shrink-0 font-medium text-success">{t("files.threadResolved")}</span> : null}
						<span className="ml-auto" />
						<IconAction disabled={!onPrevious} icon={<ArrowUp aria-hidden="true" className="size-icon-sm" />} label={t("files.threadPrevious")} onClick={onPrevious} />
						<IconAction disabled={!onNext} icon={<ArrowDown aria-hidden="true" className="size-icon-sm" />} label={t("files.threadNext")} onClick={onNext} />
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button aria-label={t("pr.comments.actionsFor", { name: label })} size="icon-xs" variant="quiet">
									<MoreHorizontal aria-hidden="true" className="size-icon-sm" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="min-w-40">
								<DropdownMenuItem onSelect={() => state.toggle(key)}>{t("files.threadHide")}</DropdownMenuItem>
								{(addToChat && !resolved) || first?.url ? <DropdownMenuSeparator /> : null}
								{addToChat && !resolved ? <DropdownMenuItem onSelect={() => { if (!addToChat(quote())) setError(t("pr.comments.addToChatFailed")); }}>{t("pr.comments.addToChat")}</DropdownMenuItem> : null}
								{first?.url ? (
									<>
										<DropdownMenuItem onSelect={() => void window.open(first.url, "_blank", "noopener,noreferrer")}>{t("pr.comments.openOnProvider")}</DropdownMenuItem>
										<DropdownMenuItem onSelect={() => void navigator.clipboard?.writeText(first.url ?? "").catch(() => {})}>{t("pr.comments.copyLink")}</DropdownMenuItem>
									</>
								) : null}
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
					<div className="ml-7 mt-0.5 min-w-0 text-foreground/90">
						<PRCommentBody body={first?.body ?? ""} />
					</div>
					{thread.comments.slice(1).map((reply) => (
						<div className="ml-7 mt-2 flex min-w-0 flex-col gap-1 border-t border-border/60 pt-2" key={reply.id}>
							<span className="flex min-w-0 items-center gap-1.5">
								<PRAvatar bot={reply.isBot} name={reply.author} size="sm" />
								<span className="truncate font-semibold text-foreground">{reply.author}</span>
								{reply.createdAt ? <span className="shrink-0 text-muted-foreground">{formatTimeCompact(reply.createdAt)}</span> : null}
							</span>
							<div className="ml-5.5 min-w-0 text-foreground/90"><PRCommentBody body={reply.body} /></div>
						</div>
					))}
					{draft !== undefined && canWrite && !resolved ? (
						<div className="ml-7 mt-2">
							<PRCommentComposer
								autoFocus
								busy={post.isPending}
								error={post.error instanceof Error ? post.error.message : null}
								initial={draft}
								onCancel={() => { post.reset(); state.closeReply(key); }}
								onDraft={(text) => state.saveReply(key, text)}
								onEdit={() => { if (post.error) post.reset(); }}
								onSubmit={(body) => post.mutateAsync(body)}
								placeholder={t("pr.comments.replyPlaceholder")}
								submitLabel={t("pr.comments.reply")}
							/>
						</div>
					) : null}
					{error ? <p className="ml-7 mt-1 text-2xs font-medium text-error" role="status">{error}</p> : null}
					{resolved ? <div className="h-1" /> : (
						<div className="mt-1 flex min-w-0 flex-wrap items-center justify-end gap-x-1 gap-y-1">
							{canWrite && draft === undefined ? (
								<Button onClick={() => state.openReply(key)} size="xs" variant="quiet">
									<Reply aria-hidden="true" className="size-icon-sm" />
									{t("pr.comments.reply")}
								</Button>
							) : null}
							{canWrite ? (
								<Button disabled={resolve.isPending} onClick={() => resolve.mutate()} size="xs" variant="quiet">
									{resolve.isPending ? <Loader2 aria-hidden="true" className="size-icon-sm animate-spin" /> : <Check aria-hidden="true" className="size-icon-sm" />}
									{t("pr.comments.resolve")}
								</Button>
							) : null}
							{sent ? (
								<span className="ml-1 inline-flex h-6 items-center gap-1.5 px-2 font-medium text-success" role="status">
									<Check aria-hidden="true" className="size-icon-sm" />
									{t("pr.comments.sentToAgent")}
								</span>
							) : (
								<Button className="ml-1 font-medium" disabled={send.isPending} onClick={() => send.mutate()} size="xs" variant="secondary">
									{send.isPending ? <Loader2 aria-hidden="true" className="size-icon-sm animate-spin" /> : <ArrowUp aria-hidden="true" className="size-icon-sm" />}
									{t("pr.comments.sendToAgent")}
								</Button>
							)}
						</div>
					)}
				</article>
			)}
		</div>
	);
}

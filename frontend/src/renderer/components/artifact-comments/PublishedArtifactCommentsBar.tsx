import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, LoaderCircle, X } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import type { ArtifactCommentThread } from "../../../shared/artifact-comments";
import { artifactCommentAnchorText } from "./anchor-label";
import { useAuthorName, type Viewer } from "./ArtifactCommentsPanel";
import { viewSentCommentsInChat } from "./LocalArtifactComments";
import { unsentArtifactCommentThreads, useArtifactCommentSendStore, useSendArtifactCommentThreads, type ArtifactCommentsSendTarget } from "./send-to-agent";
import type { ArtifactCommentsState } from "./useArtifactComments";

type Status = "idle" | "sending" | "sent" | "error";

/**
 * A published file's comments not yet sent to its agent, in the same bar an
 * unpublished file's sit in: how many there are, a numbered list to look over
 * (anyone's comments, each with who left it) and leave some out of, and one
 * button that sends the rest as one message. The owner's only, and hidden
 * while there is nothing to send.
 */
export function PublishedArtifactCommentsBar({ comments, onShow, raised = false, target }: {
	comments: ArtifactCommentsState;
	/** Sits above a video's own seek bar and controls. */
	raised?: boolean;
	/** Opens a thread's popover where it is on the file. */
	onShow: (thread: ArtifactCommentThread) => void;
	target: ArtifactCommentsSendTarget;
}) {
	const { t } = useTranslation();
	const authorName = useAuthorName();
	const sendThreads = useSendArtifactCommentThreads(target, comments.markSent);
	const snapshot = comments.snapshot;
	const viewer: Viewer = snapshot?.you ?? { userId: "", isOwner: false };
	const threads = snapshot?.threads;
	const delivered = useArtifactCommentSendStore((state) => state.delivered);
	const unsent = useMemo(() => unsentArtifactCommentThreads(threads ?? [], delivered), [delivered, threads]);
	const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set());
	const chosen = unsent.filter((thread) => !excluded.has(thread.id));
	const [open, setOpen] = useState(false);
	const [status, setStatus] = useState<Status>("idle");
	const [error, setError] = useState("");
	const [sentCount, setSentCount] = useState(0);
	const sentTimer = useRef<number | null>(null);
	useEffect(() => () => {
		if (sentTimer.current !== null) window.clearTimeout(sentTimer.current);
	}, []);
	const count = chosen.length;
	useEffect(() => {
		if (count === 0 && open) setOpen(false);
	}, [count, open]);
	if (!viewer.isOwner) return null;
	if (count === 0 && status !== "sent" && status !== "error") return null;
	const sending = status === "sending";

	const sendChosen = async () => {
		if (chosen.length === 0 || sending) return;
		if (sentTimer.current !== null) window.clearTimeout(sentTimer.current);
		setOpen(false);
		setStatus("sending");
		setError("");
		let sent = 0;
		try {
			sent = await sendThreads(chosen, snapshot?.version ?? 0);
		} catch (cause) {
			setStatus("error");
			setError(cause instanceof Error && cause.message ? cause.message : t("artifactComments.sendError"));
			return;
		}
		setExcluded(new Set());
		setSentCount(sent);
		setStatus("sent");
		sentTimer.current = window.setTimeout(() => {
			sentTimer.current = null;
			setStatus("idle");
		}, 5000);
	};
	const skip = (id: string) => setExcluded((current) => new Set([...current, id]));

	return (
		<div className={cn("pointer-events-none absolute inset-x-0 z-10 flex justify-center px-3", raised ? "bottom-20" : "bottom-4")} data-testid="published-artifact-comments-bar">
			<Popover open={open && count > 0} onOpenChange={setOpen}>
				<PopoverAnchor asChild>
					<div className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-lg border border-(--color-border-overlay) bg-overlay py-1 pl-3 pr-1 text-sm shadow-(--shadow-popover)" role="toolbar" aria-label={t("artifactComments.local.barLabel")}>
						{status === "sent" && count === 0 ? (
							<span className="flex min-w-0 items-center gap-1.5 py-1 pr-2 text-muted-foreground" role="status">
								<Check aria-hidden="true" className="size-icon-sm shrink-0 text-success" />
								<span className="truncate">{t("artifactComments.local.sentCount", { count: sentCount })}</span>
								<span aria-hidden="true" className="text-passive">·</span>
								<Pressable className="shrink-0 font-medium text-foreground hover:underline" onClick={viewSentCommentsInChat}>
									{t("artifactComments.local.viewInChat")}
								</Pressable>
							</span>
						) : (
							<>
								<span className="min-w-0 truncate" role="status">
									{status === "error" ? <span className="text-error">{error}</span> : (
										<>
											<span className="font-medium text-foreground">{t("artifactComments.local.count", { count: chosen.length })}</span>{" "}
											<span className="text-muted-foreground">{t("artifactComments.local.onThisFile")}</span>
										</>
									)}
								</span>
								{count > 0 ? (
									<Button aria-expanded={open} className="px-2" onClick={() => setOpen(!open)} size="sm" type="button" variant="quiet">
										{t("artifactComments.local.review")}
										<ChevronDown aria-hidden="true" className={cn("size-icon-sm transition-transform duration-normal motion-reduce:transition-none", open && "rotate-180")} />
									</Button>
								) : null}
								<Button className="px-2.5" disabled={sending || chosen.length === 0} onClick={() => void sendChosen()} size="sm" type="button" variant="primary">
									{sending ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : null}
									{status === "error" ? t("artifactComments.local.retry") : t("artifactComments.local.send")}
								</Button>
							</>
						)}
					</div>
				</PopoverAnchor>
				<PopoverContent align="center" className="w-[min(24rem,calc(100vw-2rem))] p-1" side="top">
					<ol className="board-scrollbar flex max-h-[min(20rem,50vh)] flex-col overflow-y-auto" aria-label={t("artifactComments.local.listLabel")}>
						{chosen.map((thread, index) => {
							const first = thread.comments.find((comment) => !comment.deleted) ?? thread.comments[0]!;
							const replies = thread.comments.filter((comment) => !comment.deleted).length - 1;
							const where = artifactCommentAnchorText(t, thread.anchor);
							const about = [authorName(first, viewer), where, replies > 0 ? t("artifactComments.replies", { count: replies }) : null].filter(Boolean).join(" · ");
							return (
								<li className="group/comment relative flex min-w-0 gap-2.5 rounded-md px-2 py-1.5 hover:bg-interactive-hover" key={thread.id}>
									<span aria-hidden="true" className="mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full bg-logo-accent text-caption font-semibold text-logo-accent-foreground tabular-nums">{index + 1}</span>
									<Pressable
										className="min-w-0 flex-1 text-left"
										onClick={() => {
											setOpen(false);
											onShow(thread);
										}}
									>
										<span className="block min-w-0 truncate text-caption text-muted-foreground">{about}</span>
										<span className="block whitespace-pre-wrap break-words text-xs text-foreground">{first.body}</span>
									</Pressable>
									<Tooltip>
										<TooltipTrigger asChild>
											<Button aria-label={t("artifactComments.bulk.skip")} className="shrink-0 opacity-0 group-hover/comment:opacity-100 focus-visible:opacity-100" onClick={() => skip(thread.id)} size="icon-xs" type="button" variant="quiet">
												<X aria-hidden="true" className="size-icon-xs" />
											</Button>
										</TooltipTrigger>
										<TooltipContent side="left">{t("artifactComments.bulk.skip")}</TooltipContent>
									</Tooltip>
								</li>
							);
						})}
					</ol>
				</PopoverContent>
			</Popover>
		</div>
	);
}

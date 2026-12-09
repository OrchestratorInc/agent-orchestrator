import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, LoaderCircle } from "@/components/app-icons";
import { useSendToSessionWorker } from "../../hooks/useSendToSessionWorker";
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover";
import { Pressable } from "../ui/pressable";
import { formatArtifactCommentThreadsMessages, type ArtifactCommentThread } from "../../../shared/artifact-comments";
import { artifactCommentAnchorText } from "./anchor-label";
import { useAuthorName, type Viewer } from "./ArtifactCommentsPanel";
import type { ArtifactCommentsSendTarget } from "./SendThreadToAgentDialog";
import { isPendingId, type ArtifactCommentsState } from "./useArtifactComments";

/** Open threads the agent has not seen in full: never sent, or with a comment since. */
export function unsentArtifactCommentThreads(threads: readonly ArtifactCommentThread[]): ArtifactCommentThread[] {
	return threads.filter((thread) => {
		if (thread.status !== "open" || isPendingId(thread.id)) return false;
		const live = thread.comments.filter((comment) => !comment.deleted && !isPendingId(comment.id));
		if (live.length === 0) return false;
		if (!thread.sentToAgentAt) return true;
		const sent = Date.parse(thread.sentToAgentAt);
		return live.some((comment) => Date.parse(comment.createdAt) > sent);
	});
}

type Status = "idle" | "sending" | "sent" | "error";

/**
 * A published file's comments not yet sent to its agent, floating at the
 * bottom of the view as an unpublished file's are: how many there are, a list
 * to look over and choose from (anyone's comments), and one button that sends
 * the chosen threads as one message. The owner's only, and hidden while there
 * is nothing to send.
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
	const send = useSendToSessionWorker(target.session, target.hostId);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const navigateToSession = useNavigateToSession();
	const snapshot = comments.snapshot;
	const viewer: Viewer = snapshot?.you ?? { userId: "", isOwner: false };
	const threads = snapshot?.threads;
	const unsent = useMemo(() => unsentArtifactCommentThreads(threads ?? []), [threads]);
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
	const count = unsent.length;
	useEffect(() => {
		if (count === 0 && open) setOpen(false);
	}, [count, open]);
	if (!viewer.isOwner) return null;
	if (count === 0 && status !== "sent" && status !== "error") return null;
	const sending = status === "sending";
	const sessionName = target.session.title || target.session.id;

	const sendChosen = async () => {
		if (chosen.length === 0 || sending) return;
		if (sentTimer.current !== null) window.clearTimeout(sentTimer.current);
		setOpen(false);
		setStatus("sending");
		setError("");
		const fallback = t("artifactComments.sendError");
		const messages = formatArtifactCommentThreadsMessages(chosen, { path: target.path, version: snapshot?.version ?? 0 });
		let sent = 0;
		try {
			for (const { message, threadIds } of messages) {
				await send(message, fallback);
				sent += threadIds.length;
				// The message is out; a failed mark only leaves the thread without its label.
				await Promise.all(threadIds.map((id) => comments.markSent(id).catch(() => undefined)));
			}
		} catch (cause) {
			setStatus("error");
			setError(cause instanceof Error && cause.message ? cause.message : fallback);
			return;
		}
		setExcluded(new Set());
		setSentCount(sent);
		setStatus("sent");
		sentTimer.current = window.setTimeout(() => {
			sentTimer.current = null;
			setStatus("idle");
		}, 5000);
		showGlobalToast(t("artifactComments.sentToast", { session: sessionName }), undefined, {
			tone: "success",
			action: {
				label: t("artifactComments.openChat"),
				run: () => navigateToSession(target.session.workspaceId, target.session.id, target.hostId),
			},
		});
	};
	const toggle = (id: string, include: boolean) => setExcluded((current) => {
		const next = new Set(current);
		if (include) next.delete(id);
		else next.add(id);
		return next;
	});

	return (
		<div className={cn("pointer-events-none absolute inset-x-0 z-10 flex justify-center px-3", raised ? "bottom-20" : "bottom-4")} data-testid="published-artifact-comments-bar">
			<Popover open={open && count > 0} onOpenChange={setOpen}>
				<PopoverAnchor asChild>
					<div className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-lg border border-(--color-border-overlay) bg-overlay py-1 pl-3 pr-1 text-sm shadow-(--shadow-popover)" role="toolbar" aria-label={t("artifactComments.local.barLabel")}>
						{status === "sent" && count === 0 ? (
							<span className="flex min-w-0 items-center gap-1.5 py-1 pr-2 text-muted-foreground" role="status">
								<Check aria-hidden="true" className="size-icon-sm shrink-0 text-success" />
								<span className="truncate">{t("artifactComments.local.sentCount", { count: sentCount })}</span>
							</span>
						) : (
							<>
								<span className="min-w-0 truncate" role="status">
									{status === "error" ? <span className="text-error">{error}</span> : (
										<>
											<span className="font-medium text-foreground">{t("artifactComments.local.count", { count: chosen.length })}</span>{" "}
											<span className="text-muted-foreground">{t("artifactComments.bulk.notSent")}</span>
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
					<ul className="board-scrollbar flex max-h-[min(20rem,50vh)] flex-col overflow-y-auto" aria-label={t("artifactComments.bulk.listLabel")}>
						{unsent.map((thread) => {
							const first = thread.comments.find((comment) => !comment.deleted) ?? thread.comments[0]!;
							const replies = thread.comments.filter((comment) => !comment.deleted).length - 1;
							const included = !excluded.has(thread.id);
							return (
								<li className="flex min-w-0 gap-2.5 rounded-md px-2 py-1.5 hover:bg-interactive-hover" key={thread.id}>
									<Checkbox
										aria-label={t("artifactComments.bulk.include")}
										checked={included}
										className="mt-0.5"
										onCheckedChange={(value) => toggle(thread.id, value === true)}
									/>
									<Pressable
										className="min-w-0 flex-1 text-left"
										onClick={() => {
											setOpen(false);
											onShow(thread);
										}}
									>
										<span className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
											<span className="shrink-0 font-medium text-foreground">{authorName(first, viewer)}</span>
											<span className="min-w-0 flex-1 truncate">{artifactCommentAnchorText(t, thread.anchor) ?? ""}</span>
											{replies > 0 ? <span className="shrink-0">{t("artifactComments.replies", { count: replies })}</span> : null}
										</span>
										<span className="line-clamp-3 whitespace-pre-wrap break-words text-xs text-foreground">{first.body}</span>
									</Pressable>
								</li>
							);
						})}
					</ul>
				</PopoverContent>
			</Popover>
		</div>
	);
}

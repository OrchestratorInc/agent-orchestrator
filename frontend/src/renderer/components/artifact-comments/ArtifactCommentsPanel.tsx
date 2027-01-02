import { createContext, useContext, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, ArrowUp, Check, MoreHorizontal, RotateCcw, Send, UserRound } from "@/components/app-icons";
import { useCloudSession } from "../../lib/cloud-session";
import { formatTimeTerse } from "../../lib/format-time";
import { cn } from "../../lib/utils";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import {
	ARTIFACT_COMMENT_MAX_BODY_LENGTH,
	type ArtifactComment,
	type ArtifactCommentAuthor,
	type ArtifactCommentThread,
} from "../../../shared/artifact-comments";
import { useArtifactCommentAuthorLabel } from "./author-label";
import { ArtifactCommentEditConflictError, isPendingId, type ArtifactCommentsState } from "./useArtifactComments";

export type Viewer = { userId: string; isOwner: boolean };

/** What a thread view does with its comments: the published link's, or an unpublished file's own. */
export type ArtifactThreadActions = Pick<ArtifactCommentsState, "reply" | "setStatus" | "edit" | "remove" | "markSent"> & {
	/** Deleting a thread's first comment deletes the thread, its replies with it. */
	removesThread?: boolean;
	/** Unsent replies by thread ID and edits by comment ID, kept while the thread is closed. */
	drafts?: Map<string, string>;
	/** Original body of each edited comment when editing started, kept alongside `drafts`. */
	draftOrigins?: Map<string, string>;
};

/** Unset where there is no session chat to add to. */
export type ArtifactCommentChat = {
	addToChat: (threadId: string, commentId: string) => void;
};

export const ArtifactCommentChatContext = createContext<ArtifactCommentChat | null>(null);

function initials(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : parts[0]?.[1] ?? "")).toUpperCase() || "?";
}

/** Same hues as ProjectIcon's letter tiles, solid, so each commenter keeps one colour. */
const AVATAR_COLORS = [
	"bg-orange-500",
	"bg-emerald-600",
	"bg-sky-600",
	"bg-violet-500",
	"bg-pink-500",
	"bg-teal-600",
	"bg-amber-600",
	"bg-indigo-500",
	"bg-lime-600",
	"bg-fuchsia-500",
] as const;

function artifactCommentAvatarColor(seed: string): string {
	let hash = 0;
	for (let index = 0; index < seed.length; index++) hash = (hash * 31 + seed.charCodeAt(index)) | 0;
	return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function useAuthorName() {
	const { t } = useTranslation();
	const label = useArtifactCommentAuthorLabel();
	// Your own comment shows as You until it has your display name (an instant copy has none).
	return (comment: ArtifactComment, viewer: Viewer) =>
		comment.author?.id === viewer.userId && !comment.author.name.trim() ? t("artifactComments.you") : label(comment.author);
}

function Avatar({ author, name, self = false }: { author: ArtifactCommentAuthor | null; name: string; self?: boolean }) {
	const { session } = useCloudSession();
	const [broken, setBroken] = useState(false);
	// Your own comments carry your account's picture, or your initials; signed out, a person.
	const account = self ? session?.user : undefined;
	const photo = account?.avatarUrl && !broken ? account.avatarUrl : undefined;
	// An unpublished file's comments carry no name: with no account either, a person.
	const own = self ? account?.displayName.trim() || author?.name.trim() || "" : name;
	const letters = own ? initials(own) : null;
	return (
		<span
			aria-hidden="true"
			className={cn(
				"inline-flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-full text-glyph leading-none font-semibold text-white",
				letters === null ? "bg-interactive-active text-muted-foreground" : artifactCommentAvatarColor(account?.id ?? author?.id ?? name),
			)}
			data-testid="artifact-comment-avatar"
		>
			{photo ? (
				<img alt="" className="size-full object-cover" onError={() => setBroken(true)} referrerPolicy="no-referrer" src={photo} />
			) : letters ?? <UserRound className="size-icon-xs" />}
		</span>
	);
}

/** Avatar, name and "· 2h"; anything after it sits at the row's end. */
function AuthorRow({ children, comment, viewer }: { children?: ReactNode; comment: ArtifactComment; viewer: Viewer }) {
	const authorName = useAuthorName();
	const name = authorName(comment, viewer);
	return (
		<div className="flex min-h-5 items-center gap-1.5 text-xs">
			<Avatar author={comment.author} name={name} self={comment.author?.id === viewer.userId} />
			<span className="min-w-0 truncate font-semibold text-foreground">{name}</span>
			<span className="shrink-0 text-muted-foreground tabular-nums">· {formatTimeTerse(comment.createdAt)}</span>
			<span className="-ml-1.5 flex-1" />
			{children}
		</div>
	);
}

/** A thread's comments as shown: deleted replies drop out; a deleted first comment leaves "Comment deleted". */
function visibleComments(thread: ArtifactCommentThread, drafts?: Map<string, string>): ArtifactComment[] {
	return thread.comments.filter((comment, index) => index === 0 || !comment.deleted || drafts?.has(comment.id));
}

function repliesOf(thread: ArtifactCommentThread): number {
	return Math.max(0, visibleComments(thread).length - 1);
}



/**
 * The thread's reply box, always under it: a quiet outlined field. Enter sends,
 * Shift+Enter adds a line, and the send arrow shows once there is text. A
 * failed post keeps the text with Retry.
 */
function ReplyBox({ drafts, onSubmit, threadId }: { drafts?: Map<string, string>; onSubmit: (body: string, clientId: string) => Promise<unknown>; threadId: string }) {
	const { t } = useTranslation();
	const [text, setTyped] = useState(() => drafts?.get(threadId) ?? "");
	const setText = (value: string) => {
		setTyped(value);
		if (value) drafts?.set(threadId, value);
		else drafts?.delete(threadId);
	};
	const [failed, setFailed] = useState(false);
	const [sending, setSending] = useState(false);
	const clientId = useRef(crypto.randomUUID());
	const submit = async () => {
		const body = text.trim();
		if (!body || sending) return;
		setSending(true);
		setFailed(false);
		setText("");
		try {
			await onSubmit(body, clientId.current);
			clientId.current = crypto.randomUUID();
		} catch {
			setText(body);
			setFailed(true);
		} finally {
			setSending(false);
		}
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing) {
			event.preventDefault();
			void submit();
		}
	};
	return (
		<div className="flex flex-col gap-1">
			<div className="flex min-h-7 items-end gap-1 rounded-md border border-border bg-background py-0.5 pr-0.5 pl-2.5 focus-within:border-border-strong" data-testid="artifact-comments-reply">
				<textarea
					aria-label={t("artifactComments.replyPlaceholder")}
					className="board-scrollbar max-h-32 min-h-6 w-full resize-none border-0 bg-transparent py-0.5 text-sm leading-5 text-foreground outline-none placeholder:text-muted-foreground"
					maxLength={ARTIFACT_COMMENT_MAX_BODY_LENGTH}
					onChange={(event) => {
						// Edited after a failed post: a new id, so a retry can't come back as the first text.
						if (failed) clientId.current = crypto.randomUUID();
						setText(event.target.value);
					}}
					onKeyDown={onKeyDown}
					placeholder={t("artifactComments.replyPlaceholder")}
					rows={1}
					value={text}
				/>
				{text.trim() ? (
					<Button aria-label={t("artifactComments.sendReply")} disabled={sending} onClick={() => void submit()} size="icon-xs" type="button" variant="primary">
						<ArrowUp aria-hidden="true" className="size-icon-sm" />
					</Button>
				) : null}
			</div>
			{failed ? (
				<p className="flex items-center gap-1 text-caption text-destructive" role="alert">
					{t("artifactComments.postFailed")}
					<Button className="text-destructive" onClick={() => void submit()} size="none" type="button" variant="link">{t("artifactComments.retry")}</Button>
				</p>
			) : null}
		</div>
	);
}

/** A small icon action on a thread's first row (Resolve, Send to agent, Reopen), named by its tooltip. */
function ThreadAction({ children, label, onClick }: { children: ReactNode; label: string; onClick: () => void }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button aria-label={label} className="-my-1" onClick={onClick} size="icon-xs" type="button" variant="quiet">{children}</Button>
			</TooltipTrigger>
			<TooltipContent side="top">{label}</TooltipContent>
		</Tooltip>
	);
}

/** One comment: its author row (with the ⋯ menu and anything the thread adds), text, and "edited". */
function CommentItem({ aside, comment, comments, readOnly = false, replies = 0, reply, viewer }: {
	aside?: ReactNode;
	comment: ArtifactComment;
	comments: ArtifactThreadActions;
	readOnly?: boolean;
	/** The replies deleting this comment deletes too. */
	replies?: number;
	reply: boolean;
	viewer: Viewer;
}) {
	const { t } = useTranslation();
	const [editing, setEditing] = useState(() => comments.drafts?.has(comment.id) ?? false);
	const [draft, setDraft] = useState(() => comments.drafts?.get(comment.id) ?? comment.body);
	const [originalBody, setOriginalBody] = useState(() => comments.draftOrigins?.get(comment.id) ?? comment.body);
	const [conflict, setConflict] = useState<"changed" | "deleted" | "unverified" | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const endEdit = () => {
		comments.drafts?.delete(comment.id);
		comments.draftOrigins?.delete(comment.id);
		setConflict(null);
		setError(null);
		setEditing(false);
	};
	const own = comment.author?.id === viewer.userId;
	const pending = isPendingId(comment.id);
	const canEdit = own && !comment.deleted && !pending && !readOnly;
	// The ⋯ menu: Edit and Delete on your own comments; the owner may delete any.
	const canDelete = (own || viewer.isOwner) && !comment.deleted && !pending && !readOnly;
	const chat = useContext(ArtifactCommentChatContext);
	const canAddToChat = Boolean(chat) && !comment.deleted && !pending && !readOnly;
	const run = async (action: () => Promise<unknown>, done: () => void) => {
		setBusy(true);
		setError(null);
		setConflict(null);
		try {
			await action();
			done();
		} catch (cause) {
			if (cause instanceof ArtifactCommentEditConflictError) {
				setConflict(cause.reason);
				setError(t(
					cause.reason === "changed"
						? "artifactComments.editConflictChanged"
						: cause.reason === "deleted"
							? "artifactComments.editConflictDeleted"
							: "artifactComments.editConflictUnverified",
				));
			} else {
				setError(t("artifactComments.actionFailed"));
			}
		} finally {
			setBusy(false);
		}
	};
	if (comment.deleted && !editing) {
		return (
			<p className={cn("text-xs italic text-muted-foreground", reply && "ml-2.5 border-l-2 border-border pl-2.5")} data-comment-id={comment.id}>
				{t("artifactComments.deleted")}
			</p>
		);
	}
	return (
		<div className={cn("flex flex-col gap-1", reply && "ml-2.5 border-l-2 border-border pl-2.5", pending && "opacity-70")} data-comment-id={comment.id}>
			<AuthorRow comment={comment} viewer={viewer}>
				{aside}
				{canEdit || canDelete || canAddToChat ? (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button aria-label={t("artifactComments.commentActions")} className="-my-1" size="icon-xs" type="button" variant="quiet">
								<MoreHorizontal aria-hidden="true" className="size-icon-sm" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							{canAddToChat ? (
								<DropdownMenuItem onSelect={() => chat!.addToChat(comment.threadId, comment.id)}>
									<Send aria-hidden="true" />
									{t("sideChat.addToChat")}
								</DropdownMenuItem>
							) : null}
							{canEdit ? <DropdownMenuItem onSelect={() => { setDraft(comment.body); setOriginalBody(comment.body); comments.draftOrigins?.set(comment.id, comment.body); setConflict(null); setError(null); setEditing(true); }}>{t("artifactComments.edit")}</DropdownMenuItem> : null}
							{canDelete ? <DropdownMenuItem onSelect={() => setConfirmDelete(true)} variant="destructive">{t("artifactComments.delete")}</DropdownMenuItem> : null}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</AuthorRow>
			{editing ? (
				<div className="flex flex-col gap-1.5 rounded-md border border-logo-accent bg-background p-2">
					{conflict === "changed" ? (
						<p className="whitespace-pre-wrap break-words rounded-sm border border-border bg-muted px-2 py-1 text-caption text-muted-foreground" data-testid="artifact-comment-saved-body">
							{comment.body}
						</p>
					) : null}
					<textarea
						aria-label={t("artifactComments.edit")}
						autoFocus
						className="board-scrollbar min-h-10 w-full resize-none border-0 bg-transparent text-sm leading-5 text-foreground outline-none"
						maxLength={ARTIFACT_COMMENT_MAX_BODY_LENGTH}
						onChange={(event) => {
							setDraft(event.target.value);
							comments.drafts?.set(comment.id, event.target.value);
							comments.draftOrigins?.set(comment.id, originalBody);
						}}
						value={draft}
					/>
					<div className="flex justify-end gap-1">
						{conflict === "changed" ? (
							<Button
								disabled={busy}
								onClick={() => {
									setOriginalBody(comment.body);
									comments.draftOrigins?.set(comment.id, comment.body);
									setConflict(null);
									setError(null);
								}}
								size="xs"
								type="button"
								variant="secondary"
							>
								{t("artifactComments.useLatestBody")}
							</Button>
						) : null}
						<Button disabled={busy} onClick={endEdit} size="xs" type="button" variant="quiet">{t("artifactComments.cancel")}</Button>
						<Button disabled={busy || !draft.trim() || conflict === "deleted" || comment.deleted} onClick={() => void run(() => comments.edit(comment.id, draft.trim(), originalBody), endEdit)} size="xs" type="button" variant="primary">{t("artifactComments.save")}</Button>
					</div>
				</div>
			) : (
				<p className="whitespace-pre-wrap break-words text-sm leading-5 text-foreground">{comment.body}</p>
			)}
			{comment.editedAt && !editing ? <p className="text-caption text-muted-foreground">{t("artifactComments.edited")}</p> : null}
			{error && !confirmDelete ? <p className="text-caption text-destructive" role="alert">{error}</p> : null}
			<ConfirmDialog
				busy={busy}
				confirmLabel={t("artifactComments.delete")}
				description={replies > 0 ? t("artifactComments.deleteThreadDescription", { count: replies }) : t("artifactComments.deleteDescription")}
				destructive
				error={confirmDelete ? error : null}
				onConfirm={() => void run(() => comments.remove(comment.id), () => setConfirmDelete(false))}
				onOpenChange={(open) => { setConfirmDelete(open); if (!open) setError(null); }}
				open={confirmDelete}
				title={replies > 0 ? t("artifactComments.deleteThreadTitle") : t("artifactComments.deleteTitle")}
			/>
		</div>
	);
}




export function ThreadView({ comments, readOnly = false, thread, viewer }: {
	comments: ArtifactThreadActions;
	/** Only its comments: no reply, resolve or ⋯ menu. */
	readOnly?: boolean;
	thread: ArtifactCommentThread;
	viewer: Viewer;
}) {
	const { t, i18n } = useTranslation();
	const authorLabel = useArtifactCommentAuthorLabel();
	const [statusError, setStatusError] = useState(false);
	const pending = isPendingId(thread.id);
	const resolved = thread.status === "resolved";
	const actions = !pending && !readOnly;
	const setStatus = (status: "open" | "resolved") => {
		setStatusError(false);
		comments.setStatus(thread.id, status).catch(() => setStatusError(true));
	};
	const sentTime = thread.sentToAgentAt
		? new Intl.DateTimeFormat(i18n.resolvedLanguage ?? "en", { hour: "2-digit", minute: "2-digit" }).format(new Date(thread.sentToAgentAt))
		: null;
	// On the first comment's row: who resolved it or when it went to the agent,
	// then the thread's actions as icons, before the comment's ⋯ menu.
	const aside = (
		<>
			{resolved ? (
				<span className="min-w-0 shrink-[3] truncate rounded-sm border border-border px-1.5 text-caption text-muted-foreground">
					{t("artifactComments.resolvedBy", { name: authorLabel(thread.resolvedBy) })}
				</span>
			) : sentTime ? (
				<span className="flex min-w-0 shrink items-center gap-1 text-caption text-muted-foreground" data-testid="artifact-comments-sent">
					<ArrowRight aria-hidden="true" className="size-icon-xs shrink-0" />
					<span className="truncate">{t("artifactComments.sentAt", { time: sentTime })}</span>
				</span>
			) : null}
			{actions && resolved ? (
				<ThreadAction label={t("artifactComments.reopen")} onClick={() => setStatus("open")}><RotateCcw aria-hidden="true" className="size-icon-sm" /></ThreadAction>
			) : null}
			{actions && !resolved ? (
				<ThreadAction label={t("artifactComments.resolve")} onClick={() => setStatus("resolved")}><Check aria-hidden="true" className="size-icon-sm" /></ThreadAction>
			) : null}
		</>
	);
	return (
		<div className="flex flex-col gap-2" data-thread-id={thread.id}>
			{visibleComments(thread, comments.drafts).map((comment, index) => (
				<CommentItem aside={index === 0 ? aside : undefined} comment={comment} comments={comments} key={comment.id} readOnly={readOnly} replies={index === 0 && comments.removesThread ? repliesOf(thread) : 0} reply={index > 0} viewer={viewer} />
			))}
			{actions && !resolved ? <ReplyBox drafts={comments.drafts} onSubmit={(body, clientId) => comments.reply(thread.id, body, clientId)} threadId={thread.id} /> : null}
			{statusError ? <p className="text-caption text-destructive" role="alert">{t("artifactComments.actionFailed")}</p> : null}
		</div>
	);
}

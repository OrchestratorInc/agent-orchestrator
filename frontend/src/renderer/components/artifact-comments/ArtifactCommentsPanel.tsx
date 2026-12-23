import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, ArrowUp, Check, ChevronDown, ChevronRight, MoreHorizontal, Plus, RotateCcw, Send, UserRound, X } from "@/components/app-icons";
import { useCloudSession } from "../../lib/cloud-session";
import { formatTimeTerse } from "../../lib/format-time";
import { cn } from "../../lib/utils";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { RetryButton } from "../WorkspaceDiffView";
import {
	ARTIFACT_COMMENT_MAX_BODY_LENGTH,
	artifactCommentAnchorKey,
	artifactCommentAnchorKind,
	formatArtifactCommentTime,
	type ArtifactComment,
	type ArtifactCommentAnchor,
	type ArtifactCommentAuthor,
	type ArtifactCommentGroups,
	type ArtifactCommentThread,
} from "../../../shared/artifact-comments";
import { useArtifactCommentAuthorLabel } from "./author-label";
import { artifactCommentAnchorText } from "./anchor-label";
import { SendThreadToAgentDialog, type ArtifactCommentsSendTarget } from "./SendThreadToAgentDialog";
import { isPendingId, type ArtifactCommentsState } from "./useArtifactComments";
import { Pressable } from "../ui/pressable";

export type Viewer = { userId: string; isOwner: boolean };

/** What a thread view does with its comments: the published link's, or an unpublished file's own. */
export type ArtifactThreadActions = Pick<ArtifactCommentsState, "reply" | "setStatus" | "edit" | "remove" | "markSent"> & {
	/** Deleting a thread's first comment deletes the thread, its replies with it. */
	removesThread?: boolean;
	/** Unsent replies by thread ID and edits by comment ID, kept while the thread is closed. */
	drafts?: Map<string, string>;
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

export function artifactCommentAvatarColor(seed: string): string {
	let hash = 0;
	for (let index = 0; index < seed.length; index++) hash = (hash * 31 + seed.charCodeAt(index)) | 0;
	return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

export function useAuthorName() {
	const { t } = useTranslation();
	const label = useArtifactCommentAuthorLabel();
	// Your own comment shows as You until it has your display name (an instant copy has none).
	return (comment: ArtifactComment, viewer: Viewer) =>
		comment.author?.id === viewer.userId && !comment.author.name.trim() ? t("artifactComments.you") : label(comment.author);
}

export function Avatar({ author, name, self = false }: { author: ArtifactCommentAuthor | null; name: string; self?: boolean }) {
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
			<span className="flex-1" />
			{children}
		</div>
	);
}

/** A thread's comments as shown: deleted replies drop out; a deleted first comment leaves "Comment deleted". */
function visibleComments(thread: ArtifactCommentThread): ArtifactComment[] {
	return thread.comments.filter((comment, index) => index === 0 || !comment.deleted);
}

function repliesOf(thread: ArtifactCommentThread): number {
	return Math.max(0, visibleComments(thread).length - 1);
}

/** A new comment being written on one element. Kept by the panel, so a refresh or a failed post never loses it. */
export type NewCommentDraft = { text: string; failed: boolean; sending: boolean; clientId: string };

/**
 * The new-comment box: one bordered box holding the text, the post error and
 * Cancel / Comment. A failed post keeps the text with Retry, under the same
 * client id, so a retry never saves the comment twice.
 */
function NewCommentBox({ draft, onCancel, onChange, onSubmit }: {
	draft: NewCommentDraft;
	onCancel: () => void;
	onChange: (text: string) => void;
	onSubmit: () => void;
}) {
	const { t } = useTranslation();
	return (
		<div className="flex flex-col gap-1.5 rounded-md border border-logo-accent bg-background p-2" data-testid="artifact-comments-new">
			<textarea
				aria-label={t("artifactComments.newPlaceholder")}
				autoFocus
				className="board-scrollbar max-h-40 min-h-10 w-full resize-none border-0 bg-transparent text-sm leading-5 text-foreground outline-none placeholder:text-muted-foreground"
				maxLength={ARTIFACT_COMMENT_MAX_BODY_LENGTH}
				onChange={(event) => onChange(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
						event.preventDefault();
						onSubmit();
					} else if (event.key === "Escape") {
						event.stopPropagation();
						onCancel();
					}
				}}
				placeholder={t("artifactComments.newPlaceholder")}
				rows={2}
				value={draft.text}
			/>
			{draft.failed ? (
				<p className="flex items-center gap-1 text-caption text-destructive" role="alert">
					{t("artifactComments.postFailed")}
					<Button className="text-destructive" onClick={onSubmit} size="none" type="button" variant="link">{t("artifactComments.retry")}</Button>
				</p>
			) : null}
			<div className="flex justify-end gap-1">
				<Button onClick={onCancel} size="xs" type="button" variant="quiet">{t("artifactComments.cancel")}</Button>
				<Button disabled={!draft.text.trim() || draft.sending} onClick={onSubmit} size="xs" type="button" variant="primary">{t("artifactComments.comment")}</Button>
			</div>
		</div>
	);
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
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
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
	const endEdit = () => {
		comments.drafts?.delete(comment.id);
		setEditing(false);
	};
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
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
		try {
			await action();
			done();
		} catch {
			setError(t("artifactComments.actionFailed"));
		} finally {
			setBusy(false);
		}
	};
	if (comment.deleted) {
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
							{canEdit ? <DropdownMenuItem onSelect={() => { setDraft(comment.body); setEditing(true); }}>{t("artifactComments.edit")}</DropdownMenuItem> : null}
							{canDelete ? <DropdownMenuItem onSelect={() => setConfirmDelete(true)} variant="destructive">{t("artifactComments.delete")}</DropdownMenuItem> : null}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</AuthorRow>
			{editing ? (
				<div className="flex flex-col gap-1.5 rounded-md border border-logo-accent bg-background p-2">
					<textarea
						aria-label={t("artifactComments.edit")}
						autoFocus
						className="board-scrollbar min-h-10 w-full resize-none border-0 bg-transparent text-sm leading-5 text-foreground outline-none"
						maxLength={ARTIFACT_COMMENT_MAX_BODY_LENGTH}
						onChange={(event) => {
							setDraft(event.target.value);
							comments.drafts?.set(comment.id, event.target.value);
						}}
						value={draft}
					/>
					<div className="flex justify-end gap-1">
						<Button disabled={busy} onClick={endEdit} size="xs" type="button" variant="quiet">{t("artifactComments.cancel")}</Button>
						<Button disabled={busy || !draft.trim()} onClick={() => void run(() => comments.edit(comment.id, draft.trim()), endEdit)} size="xs" type="button" variant="primary">{t("artifactComments.save")}</Button>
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

/** Up to this many people's initials on a folded row; the rest as "+N". */
const ROW_PEOPLE = 3;

/** Everyone in a thread once each, by their latest comment: the latest commenter first. */
function participants(thread: ArtifactCommentThread): ArtifactComment[] {
	const seen = new Set<string>();
	const people: ArtifactComment[] = [];
	for (const comment of [...visibleComments(thread)].reverse()) {
		if (comment.deleted) continue;
		const key = comment.author?.id ?? `name:${comment.author?.name ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		people.push(comment);
	}
	return people;
}

/**
 * A folded thread: a faint grey row, so it reads as something to open, with
 * who's in it (stacked initials, the latest commenter in front), its first
 * comment cut to one line, when it last moved and a chevron. Click to open it
 * in place.
 */
function ThreadLine({ onExpand, thread, viewer }: { onExpand: () => void; thread: ArtifactCommentThread; viewer: Viewer }) {
	const { t } = useTranslation();
	const authorName = useAuthorName();
	const first = thread.comments[0];
	if (!first) return null;
	const people = participants(thread);
	const names = people.map((comment) => authorName(comment, viewer));
	const shown = people.slice(0, ROW_PEOPLE);
	const more = people.length - shown.length;
	const latest = visibleComments(thread).at(-1) ?? first;
	const replies = repliesOf(thread);
	return (
		<Pressable
			aria-expanded={false}
			className="group flex min-h-8 w-full min-w-0 items-center gap-1.5 rounded-md bg-interactive-hover px-2 py-1 text-left text-xs text-muted-foreground outline-none hover:bg-interactive-active hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
			data-thread-id={thread.id}
			data-thread-folded="true"
			onClick={onExpand}
			type="button"
		>
			<span className="flex shrink-0 items-center opacity-80 group-hover:opacity-100" data-testid="artifact-comments-people">
				{shown.map((comment, index) => (
					<span className={cn("relative rounded-full ring-[1.5px] ring-background", index > 0 && "-ml-1.5")} key={comment.id} style={{ zIndex: ROW_PEOPLE - index }}>
						<Avatar author={comment.author} name={names[index]!} self={comment.author?.id === viewer.userId} />
					</span>
				))}
				{more > 0 ? <span aria-hidden="true" className="ml-0.5 text-caption tabular-nums">+{more}</span> : null}
			</span>
			<span className="sr-only">{names.join(", ")}: </span>
			<span className={cn("min-w-0 flex-1 truncate text-sm", first.deleted && "italic")}>
				{first.deleted ? t("artifactComments.deleted") : first.body}
			</span>
			{/* Nothing when there are no replies yet. */}
			{replies > 0 && <span className="sr-only">{t("artifactComments.replies", { count: replies })}</span>}
			<span className="shrink-0 text-caption tabular-nums">{formatTimeTerse(latest.createdAt)}</span>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 opacity-60 group-hover:opacity-100" />
		</Pressable>
	);
}

export function ThreadView({ comments, readOnly = false, sendTarget, thread, viewer, version }: {
	comments: ArtifactThreadActions;
	/** Only its comments: no reply, resolve, send or ⋯ menu. */
	readOnly?: boolean;
	sendTarget?: ArtifactCommentsSendTarget;
	thread: ArtifactCommentThread;
	viewer: Viewer;
	version: number;
}) {
	const { t, i18n } = useTranslation();
	const authorLabel = useArtifactCommentAuthorLabel();
	const [sendOpen, setSendOpen] = useState(false);
	const [statusError, setStatusError] = useState(false);
	const pending = isPendingId(thread.id);
	const resolved = thread.status === "resolved";
	const actions = !pending && !readOnly;
	// Send to agent: the app's owner only, and only when the session that made the file is here.
	const canSend = viewer.isOwner && Boolean(sendTarget) && actions && !resolved;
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
			{canSend ? (
				<ThreadAction label={thread.sentToAgentAt ? t("artifactComments.sendAgain") : t("artifactComments.sendToAgent")} onClick={() => setSendOpen(true)}>
					<Send aria-hidden="true" className="size-icon-sm" />
				</ThreadAction>
			) : null}
		</>
	);
	return (
		<div className="flex flex-col gap-2" data-thread-id={thread.id}>
			{visibleComments(thread).map((comment, index) => (
				<CommentItem aside={index === 0 ? aside : undefined} comment={comment} comments={comments} key={comment.id} readOnly={readOnly} replies={index === 0 && comments.removesThread ? repliesOf(thread) : 0} reply={index > 0} viewer={viewer} />
			))}
			{actions && !resolved ? <ReplyBox drafts={comments.drafts} onSubmit={(body, clientId) => comments.reply(thread.id, body, clientId)} threadId={thread.id} /> : null}
			{statusError ? <p className="text-caption text-destructive" role="alert">{t("artifactComments.actionFailed")}</p> : null}
			{canSend && sendTarget ? (
				<SendThreadToAgentDialog markSent={comments.markSent} onOpenChange={setSendOpen} open={sendOpen} target={sendTarget} thread={thread} version={version} />
			) : null}
		</div>
	);
}

/**
 * The popover's natural height, as it changes: its frame (header, borders)
 * plus all of its content, so placement can size it without a cap.
 */
function useNaturalHeight(onNaturalHeight: ((height: number) => void) | undefined) {
	const asideRef = useRef<HTMLElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const onNaturalHeightRef = useRef(onNaturalHeight);
	onNaturalHeightRef.current = onNaturalHeight;
	useEffect(() => {
		const aside = asideRef.current;
		const scroll = scrollRef.current;
		const content = contentRef.current;
		if (!aside || !scroll || !content || typeof ResizeObserver === "undefined") return;
		const report = () => onNaturalHeightRef.current?.(aside.offsetHeight - scroll.clientHeight + content.scrollHeight);
		const observer = new ResizeObserver(report);
		observer.observe(aside);
		observer.observe(content);
		report();
		return () => observer.disconnect();
	}, []);
	return { asideRef, contentRef, scrollRef };
}

export type ArtifactCommentsPanelProps = {
	comments: ArtifactCommentsState;
	groups: ArtifactCommentGroups;
	/**
	 * The element the popover is for. Clicked on the page, it brings its anchor
	 * and the popover is a new comment on it; from its count, no anchor, and the
	 * popover is its threads.
	 */
	element: { path: string; anchor: ArtifactCommentAnchor | null };
	/** Closes the popover; comment mode stays on. */
	onClose: () => void;
	/** A new comment posted: show the element's threads, the new one open. */
	onPosted: () => void;
	/** The session that made the file, when the app knows it: offers Send to agent to the owner. */
	sendTarget?: ArtifactCommentsSendTarget;
	className?: string;
	/** Where the popover sits and how tall it may grow (see placeCommentsPopover). */
	style?: CSSProperties;
	/** The height the popover would take with nothing capping it, as it changes. */
	onNaturalHeight?: (height: number) => void;
	/**
	 * The footer's "Add a comment…": a new comment on the same element, lines,
	 * point, region or frame.
	 */
	onAddComment?: () => void;
	/** The open thread's anchor key as it changes (null for none), so the page can outline just its place. */
	onOpenThread?: (key: string | null) => void;
};

/**
 * One element's popover, beside it, the same for every kind of file. From its
 * count: its threads, one open at a time and the others as grey rows to click,
 * resolved ones behind "Resolved (N)", and "Add a comment…" at the foot. From
 * a click on the element: a box for a new comment on it, and nothing else.
 */
export function ArtifactCommentsPanel({
	className,
	comments,
	element,
	groups,
	onAddComment,
	onClose,
	onNaturalHeight,
	onOpenThread,
	onPosted,
	sendTarget,
	style,
}: ArtifactCommentsPanelProps) {
	const { t } = useTranslation();
	const snapshot = comments.snapshot;
	const viewer: Viewer = snapshot?.you ?? { userId: "", isOwner: false };
	const version = snapshot?.version ?? 0;
	const openGroup = groups.open.find((group) => group.path === element.path) ?? groups.unanchored.find((group) => group.path === element.path);
	const resolvedGroup = groups.resolved.find((group) => group.path === element.path);
	const threads = openGroup?.threads ?? [];
	const resolvedThreads = resolvedGroup?.threads ?? [];
	const anchor = element.anchor;
	// Lines or a video's moment: where, in words. Not an image's point or
	// region: its pin on the picture shows where.
	const whereAnchor = anchor ?? openGroup?.anchor ?? resolvedGroup?.anchor;
	// An image's pin shows where; a video says which frame is highlighted; the others in words.
	const whereKind = whereAnchor ? artifactCommentAnchorKind(whereAnchor) : null;
	const where = whereKind === "image" ? null
		: whereKind === "video" ? t("artifactComments.frameAt", { time: formatArtifactCommentTime(whereAnchor?.time ?? 0) })
		: artifactCommentAnchorText(t, whereAnchor);
	// One thread open, open or resolved: the first open one until another is
	// clicked; back to it for another element or once a new thread is posted here.
	const [openThreadId, setOpenThreadId] = useState<string | null>(null);
	const [showResolved, setShowResolved] = useState(false);
	useEffect(() => {
		setOpenThreadId(null);
		setShowResolved(false);
	}, [element.path]);
	const chosen = anchor ? null
		: (openThreadId !== null ? [...threads, ...resolvedThreads].find((thread) => thread.id === openThreadId) : undefined)
			// Only resolved threads here: the first opens once they're shown.
			?? threads[0] ?? (showResolved ? resolvedThreads[0] : undefined) ?? null;
	const chosenKey = chosen ? artifactCommentAnchorKey(chosen.anchor) : null;
	const onOpenThreadRef = useRef(onOpenThread);
	onOpenThreadRef.current = onOpenThread;
	useEffect(() => {
		onOpenThreadRef.current?.(chosenKey);
	}, [chosenKey]);
	useEffect(() => () => onOpenThreadRef.current?.(null), []);
	// The new comment's text, by element, so a failed post or a refresh never loses it.
	const [drafts, setDrafts] = useState<Record<string, NewCommentDraft>>({});
	const draft = drafts[element.path] ?? { text: "", failed: false, sending: false, clientId: "" };
	const updateDraft = (path: string, patch: Partial<NewCommentDraft>) => setDrafts((current) => {
		const base = current[path] ?? { text: "", failed: false, sending: false, clientId: crypto.randomUUID() };
		return { ...current, [path]: { ...base, ...patch } };
	});
	const dropDraft = (path: string) => setDrafts((current) => {
		const { [path]: _dropped, ...rest } = current;
		return rest;
	});
	const post = async () => {
		const text = draft.text.trim();
		if (!anchor || !text || draft.sending) return;
		const { path } = element;
		updateDraft(path, { sending: true, failed: false });
		try {
			await comments.createThread(anchor, text, draft.clientId);
			dropDraft(path);
			setOpenThreadId(null);
			onPosted();
		} catch {
			updateDraft(path, { sending: false, failed: true });
		}
	};
	const cancel = () => {
		dropDraft(element.path);
		onClose();
	};

	const { asideRef, contentRef, scrollRef } = useNaturalHeight(onNaturalHeight);

	const threadView = (thread: ArtifactCommentThread) => (
		<ThreadView comments={comments} key={thread.id} sendTarget={sendTarget} thread={thread} version={version} viewer={viewer} />
	);

	return (
		<aside
			aria-label={t("artifactComments.title")}
			className={cn("flex w-[340px] flex-col", className)}
			onKeyDown={(event) => {
				// A box with text keeps Esc; an empty one (the reply box at rest) lets it close the popover.
				if (event.key === "Escape" && !event.defaultPrevented && !(event.target instanceof HTMLTextAreaElement && event.target.value.trim())) {
					// Handled here: full screen's own Esc leaves it alone.
					event.preventDefault();
					onClose();
				}
			}}
			ref={asideRef}
			style={style}
		>
			<div className="flex h-10 shrink-0 items-center gap-1 border-b border-border pr-1.5 pl-3">
				<h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
					{t("artifactComments.title")}
					{!anchor && threads.length > 0 ? <span className="font-normal text-muted-foreground">{" · "}{t("artifactComments.openCount", { n: threads.length })}</span> : null}
				</h2>
				<Button aria-label={t("artifactComments.close")} onClick={onClose} size="icon-sm" type="button" variant="quiet">
					<X aria-hidden="true" className="size-icon-sm" />
				</Button>
			</div>
			<div className="board-scrollbar min-h-0 flex-1 overflow-y-auto" ref={scrollRef}>
				<div className="flex flex-col gap-2.5 p-2.5" ref={contentRef}>
					{where ? <p className="text-caption font-medium text-muted-foreground tabular-nums" data-testid="artifact-comments-where">{where}</p> : null}
					{!snapshot && comments.error ? (
						<div className="flex flex-col items-center gap-2 p-4 text-center text-xs text-muted-foreground" role="alert">
							{t("artifactComments.loadError")}
							<RetryButton onClick={() => void comments.refetch()} />
						</div>
					) : null}
					{!anchor && threads.length > 0 ? (
						<div className="flex flex-col gap-1.5">
							{threads.map((thread) => thread.id === chosen?.id
								? <div className="py-1" key={thread.id}>{threadView(thread)}</div>
								: <ThreadLine key={thread.id} onExpand={() => setOpenThreadId(thread.id)} thread={thread} viewer={viewer} />)}
						</div>
					) : null}
					{!anchor && resolvedThreads.length > 0 ? (
						<div className="flex flex-col gap-1.5">
							<Pressable
								aria-expanded={showResolved}
								className="-mx-1 flex items-center justify-between rounded-md px-1 py-0.5 text-left text-caption text-muted-foreground outline-none hover:bg-interactive-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
								onClick={() => setShowResolved((current) => !current)}
								type="button"
							>
								{t("artifactComments.resolvedSection", { n: resolvedThreads.length })}
								{showResolved ? <ChevronDown aria-hidden="true" className="size-icon-sm" /> : <ChevronRight aria-hidden="true" className="size-icon-sm" />}
							</Pressable>
							{showResolved ? resolvedThreads.map((thread) => thread.id === chosen?.id
								? <div className="py-1" key={thread.id}>{threadView(thread)}</div>
								: <ThreadLine key={thread.id} onExpand={() => setOpenThreadId(thread.id)} thread={thread} viewer={viewer} />) : null}
						</div>
					) : null}
					{snapshot && anchor ? (
						<NewCommentBox
							draft={draft}
							onCancel={cancel}
							onChange={(text) => updateDraft(element.path, draft.failed ? { text, clientId: crypto.randomUUID() } : { text })}
							onSubmit={() => void post()}
						/>
					) : null}
				</div>
			</div>
			{!anchor && onAddComment ? (
				<div className="shrink-0 border-t border-border p-2.5">
					<Pressable
						className="flex min-h-7 w-full items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-left text-sm text-muted-foreground outline-none hover:border-border-strong hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
						data-testid="artifact-comments-add"
						onClick={onAddComment}
						type="button"
					>
						<Plus aria-hidden="true" className="size-icon-sm shrink-0" />{t("artifactComments.newPlaceholder")}
					</Pressable>
				</div>
			) : null}
		</aside>
	);
}

/**
 * Comments on a page the comments bridge can't run in (its own policy blocks
 * the script, say): nothing on it can be pointed at, so every thread is
 * listed, read-only, under the text it was left on, with a notice saying why.
 */
export function ArtifactCommentsReadOnlyList({ className, comments, groups, interactive = false, onClose, onNaturalHeight, sendTarget, style }: {
	comments: ArtifactCommentsState;
	groups: ArtifactCommentGroups;
	interactive?: boolean;
	sendTarget?: ArtifactCommentsSendTarget;
	/** Leaves comment mode: there is nothing else to do here. */
	onClose: () => void;
	className?: string;
	style?: CSSProperties;
	onNaturalHeight?: (height: number) => void;
}) {
	const { t } = useTranslation();
	const snapshot = comments.snapshot;
	const viewer: Viewer = snapshot?.you ?? { userId: "", isOwner: false };
	const version = snapshot?.version ?? 0;
	const [showResolved, setShowResolved] = useState(false);
	const { asideRef, contentRef, scrollRef } = useNaturalHeight(onNaturalHeight);
	const open = [...groups.open, ...groups.unanchored];
	const resolvedCount = groups.resolved.reduce((n, group) => n + group.threads.length, 0);
	const section = (group: (typeof open)[number]) => (
		<section className="flex flex-col gap-1.5" data-testid="artifact-comments-readonly-group" key={group.path}>
			<p className="truncate border-l-2 border-border pl-2 text-caption text-muted-foreground">{group.anchor.excerpt}</p>
			<div className="flex flex-col gap-3">
				{group.threads.map((thread) => (
					<ThreadView comments={comments} key={thread.id} readOnly={!interactive} sendTarget={sendTarget} thread={thread} version={version} viewer={viewer} />
				))}
			</div>
		</section>
	);
	return (
		<aside
			aria-label={t("artifactComments.title")}
			className={cn("flex w-[340px] flex-col", className)}
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.defaultPrevented) {
					event.preventDefault();
					onClose();
				}
			}}
			ref={asideRef}
			style={style}
		>
			<div className="flex h-10 shrink-0 items-center gap-1 border-b border-border pr-1.5 pl-3">
				<h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{t("artifactComments.title")}</h2>
				<Button aria-label={t("artifactComments.close")} onClick={onClose} size="icon-sm" type="button" variant="quiet">
					<X aria-hidden="true" className="size-icon-sm" />
				</Button>
			</div>
			<div className="board-scrollbar min-h-0 flex-1 overflow-y-auto" ref={scrollRef}>
				<div className="flex flex-col gap-3 p-2.5" ref={contentRef}>
					<p className="text-caption text-muted-foreground" role="status">{t("artifactComments.unsupported")}</p>
					{!snapshot && comments.error ? (
						<div className="flex flex-col items-center gap-2 p-4 text-center text-xs text-muted-foreground" role="alert">
							{t("artifactComments.loadError")}
							<RetryButton onClick={() => void comments.refetch()} />
						</div>
					) : null}
					{open.map(section)}
					{resolvedCount > 0 ? (
						<div className={cn("flex flex-col gap-3", open.length > 0 && "border-t border-border pt-2.5")}>
							<Pressable
								aria-expanded={showResolved}
								className="-mx-1 flex items-center justify-between rounded-md px-1 py-0.5 text-left text-caption text-muted-foreground outline-none hover:bg-interactive-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
								onClick={() => setShowResolved((current) => !current)}
								type="button"
							>
								{t("artifactComments.resolvedSection", { n: resolvedCount })}
								{showResolved ? <ChevronDown aria-hidden="true" className="size-icon-sm" /> : <ChevronRight aria-hidden="true" className="size-icon-sm" />}
							</Pressable>
							{showResolved ? groups.resolved.map(section) : null}
						</div>
					) : null}
				</div>
			</div>
		</aside>
	);
}

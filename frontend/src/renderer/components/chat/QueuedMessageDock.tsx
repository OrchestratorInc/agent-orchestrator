import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import {
	DndContext,
	KeyboardSensor,
	PointerSensor,
	closestCenter,
	type Active,
	type DragEndEvent,
	type DragStartEvent,
	type Modifier,
	type Over,
	useSensor,
	useSensors,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Bot, ChevronDown, ChevronRight, Circle, CircleAlert, CornerDownLeft, GitPullRequest, GripVertical, Pencil, Trash2 } from "@/components/app-icons";
import { apiErrorMessage } from "../../lib/api-client";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { SortableDropLine } from "../SortableDropLine";
import type { ConversationContentSummary, ConversationMessage } from "../../types/conversation";
import { useTranslation } from "react-i18next";
import { attachmentName, attachmentURL, IMAGE_ATTACHMENT_PATH, labelInlineImages, stagedAttachmentParts } from "./messageAttachments";
import { AttachmentPreviewButton } from "./AttachmentPreviewButton";
import { cloudAttachmentReference } from "../../lib/cloud-attachments";
import { ChatImageDialog } from "./ChatImage";
import { readAttachmentNames } from "../../lib/chat-attachment-names";
import { mediaCrossOrigin } from "../../lib/file-media";
import { useSentAttachmentPreview } from "../../lib/sent-attachment-previews";
import { USER_BODY_CLASS, withoutAnnotationPlaceholder } from "./ChatTimelineItems";
import { markdownPreviewLines } from "./AsideMarker";
import { UserMarkdown } from "./ChatMarkdown";
import { AutomationMessage, automationOf, pullRequestBursts, pullRequestFeedbackOf, type PullRequestRef } from "./AutomationMessage";
import { samePullRequest } from "../../../../../packages/shared/chat/pull-request-automation";
import { AgentFiles, agentParts, AgentProse, relayedVia, workerUpdatesOf } from "./WorkerUpdates";
import { parseBrowserAnnotationMessage, type ParsedBrowserAnnotationItem } from "../../../shared/browser-annotations";
import { formatFileChatReference } from "../../../shared/file-annotations";

export type QueuedMessage = {
	resetContext?: boolean;
	turnId: string;
	message: ConversationMessage;
	/** Sent but not yet confirmed by the daemon: shown at once, with no actions until it has a turn id. */
	pending?: boolean;
};

/** A queued turn that holds only what someone else sent: another agent's message, or a PR event. */
export type QueuedRelay = { turnId: string; messages: ConversationMessage[] };

const QUEUE_DOCK_VISIBLE_ROWS = 5;
const QUEUE_DIGEST_SUBJECTS = 3;
const REORDER_ACTIVATION_DISTANCE = 4;
/** The most image thumbnails a row draws before it counts the rest. */
const ROW_IMAGE_LIMIT = 4;
/** How much of a quoted excerpt the row and its tooltip keep; the row truncates further. */
const ROW_QUOTE_LENGTH = 120;
const TOOLTIP_QUOTE_LENGTH = 300;

/** The chat excerpts and file references a message carries, in the order they were added. */
function messageReferences(message: ConversationMessage): ConversationContentSummary[] {
	return (message.content ?? [])
		.filter((item) => (item.type === "excerpt" && (Boolean(item.text) || item.snapshot?.badgeOnly === true)) || Boolean(item.fileReference))
		.sort((a, b) => (a.annotationOrder ?? 0) - (b.annotationOrder ?? 0));
}

/** Text on one line, cut to max characters. */
function oneLine(text: string, max: number): string {
	const chars = Array.from(text.replace(/\s+/g, " ").trim());
	return chars.length > max ? `${chars.slice(0, max).join("").trimEnd()}…` : chars.join("");
}

/** Where the dock reads a queued message's staged files from. */
export type QueuedAttachmentSource = { sessionId: string; apiBaseUrl: string | null };

/**
 * One attached image as a small thumbnail that opens at full size. A message
 * just sent draws from the composer's copy; otherwise the daemon serves it.
 */
function QueuedImageThumbnail({ path, name, source }: { path: string; name: string; source: { sessionId: string; apiBaseUrl: string } }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const local = useSentAttachmentPreview(path);
	const [failedUrl, setFailedUrl] = useState<string>();
	const url = local.url ?? attachmentURL(source.apiBaseUrl, source.sessionId, path);
	// A file that cannot be read shows its name, not a broken image.
	if (url === failedUrl) return <span className="max-w-32 truncate text-xs text-muted-foreground" title={name}>{name}</span>;
	return (
		<>
			<Pressable
				onClick={() => setOpen(true)}
				aria-label={t("chat.image.open", { name })}
				className="size-6 shrink-0 cursor-zoom-in overflow-hidden rounded-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
			>
				<img
					crossOrigin={mediaCrossOrigin(url)}
					// A long queue reads only the images scrolled near, not its whole backlog.
					loading="lazy"
					src={url}
					alt=""
					onError={local.onError ?? (() => setFailedUrl(url))}
					className="block size-full object-cover"
				/>
			</Pressable>
			<ChatImageDialog open={open} onOpenChange={setOpen} url={url} label={name} />
		</>
	);
}

/** Keep queue drags inside the scroll list, matching sidebar session rows. */
const restrictToQueueDockBounds: Modifier = ({ activeNodeRect, containerNodeRect, transform }) => {
	if (!activeNodeRect || !containerNodeRect) return transform;
	const minY = containerNodeRect.top - activeNodeRect.top;
	const maxY = containerNodeRect.bottom - activeNodeRect.bottom;
	return {
		...transform,
		x: 0,
		y: Math.min(maxY, Math.max(minY, transform.y)),
	};
};

type DragRowSnapshot = {
	showPersistentSteer: boolean;
	showHoverSteer: boolean;
};

function reorderById(ids: string[], activeId: string, overId: string): string[] | null {
	if (activeId === overId) return null;
	const from = ids.indexOf(activeId);
	const to = ids.indexOf(overId);
	if (from < 0 || to < 0) return null;
	const next = [...ids];
	const [moved] = next.splice(from, 1);
	next.splice(to, 0, moved);
	return next;
}

function QueuedMessageRowContent({
	message,
	showPersistentSteer,
	sendNow = false,
	enterSteers = false,
	showHoverSteer = false,
	canSteer,
	suppressHoverSteer,
	onPromoteQueuedTurn,
	onBeginQueuedEdit,
	canEditMessage,
	onCancelQueuedTurn,
	canCancelMessage,
	turnId,
	busy,
	steady = false,
	onRunAction,
	showGrip,
	reorderEnabled,
	dragHandleRef,
	dragHandleProps,
	attachmentSource,
}: {
	message: ConversationMessage;
	attachmentSource?: QueuedAttachmentSource;
	showPersistentSteer?: boolean;
	/** Nothing is running and this row goes next: it can be sent now instead of steered. */
	sendNow?: boolean;
	/** Cmd/Ctrl+Enter in the empty composer steers this row; the button shows the key. */
	enterSteers?: boolean;
	showHoverSteer?: boolean;
	canSteer?: boolean;
	suppressHoverSteer?: boolean;
	onPromoteQueuedTurn?: (turnId: string) => Promise<unknown>;
	onBeginQueuedEdit?: (turnId: string, text: string) => void;
	canEditMessage?: (message: ConversationMessage) => boolean;
	onCancelQueuedTurn?: (turnId: string) => Promise<unknown>;
	canCancelMessage?: (message: ConversationMessage) => boolean;
	turnId: string;
	busy?: boolean;
	/** Busy only while the composer sends: the actions wait without dimming. */
	steady?: boolean;
	onRunAction: (turnId: string, action: () => Promise<unknown>) => void;
	/** The grip stays put whenever the dock can reorder; only dragging is gated. */
	showGrip?: boolean;
	reorderEnabled?: boolean;
	dragHandleRef?: (element: HTMLButtonElement | null) => void;
	dragHandleProps?: Record<string, unknown>;
}) {
	const { t } = useTranslation();
	const annotations = message.origin === "human" ? null : parseBrowserAnnotationMessage(message.text);
	// Lead with what the user wrote: page titles and counts alone leave two
	// batches from the same page indistinguishable.
	const annotationLabel = (item: ParsedBrowserAnnotationItem) =>
		item.comment || (item.changes.length > 0 ? t("chat.automation.visualChanges", { count: item.changes.length }) : item.target);
	// A message of only chat excerpts or file references carries a stand-in
	// text for the agent; the row shows what was selected, and the comment on
	// it, instead.
	const references = annotations ? [] : messageReferences(message);
	const referenceLabel = (item: ConversationContentSummary, max: number) => {
		if (item.fileReference) return formatFileChatReference(item.fileReference).display;
		const quote = item.text && !item.snapshot?.badgeOnly
			? t("chat.excerpt.quoted", { text: oneLine(item.text, max) })
			: t("chat.excerpt.flowchartAttached");
		return item.comment?.trim() ? `${oneLine(item.comment, max)} · ${quote}` : quote;
	};
	// The block naming the attached files is for the agent: the row shows the
	// images themselves and the names of any other files instead.
	const { body, attachments, names } = annotations
		? { body: message.text, attachments: [] as string[] }
		: stagedAttachmentParts(withoutAnnotationPlaceholder(message.text, references.length));
	const images = attachments.filter((path) => IMAGE_ATTACHMENT_PATH.test(path));
	const originalNames = names ? { ...readAttachmentNames(), ...names } : readAttachmentNames();
	const imageLabel = (index: number) => t("chat.image.numbered", { index });
	const imageName = (path: string) => originalNames[path] ?? imageLabel(images.indexOf(path) + 1);
	const files = attachments.filter((path) => !images.includes(path)).map((path) => ({ path, name: originalNames[path] ?? attachmentName(path) }));
	const cloudFiles = message.cloudAttachments ?? [];
	const fileNames = [...files.map((file) => file.name), ...cloudFiles.map((file) => file.fileName)];
	const typed = labelInlineImages(body, images, imageLabel);
	// Without a way to read the files (a remote host offline), images read as their names.
	const imageSource = images.length > 0 && attachmentSource && attachmentSource.apiBaseUrl !== null
		? { sessionId: attachmentSource.sessionId, apiBaseUrl: attachmentSource.apiBaseUrl }
		: undefined;
	const attachmentNames = [...images.map(imageName), ...fileNames];
	const namedInRow = imageSource ? fileNames : attachmentNames;
	const showReferences = !typed.trim() && references.length > 0;
	// Several excerpts show the first, with a count kept clear of its truncation.
	const referenceCount = showReferences && references.length > 1
		? t("browser.annotationCount", { count: references.length })
		: undefined;
	const text = annotations
		? [annotations.items[0] ? annotationLabel(annotations.items[0]) : annotations.pageTitle,
			t("browser.annotationCount", { count: annotations.items.length })].join(" · ")
		: showReferences ? referenceLabel(references[0]!, ROW_QUOTE_LENGTH) : typed;
	const tooltip = annotations
		? [annotations.pageTitle, ...annotations.items.map((item) => `${item.number}. ${annotationLabel(item)}`)].join("\n")
		: references.length > 0
			? [...(typed.trim() ? [typed] : []),
				...references.map((item, index) => `${index + 1}. ${referenceLabel(item, TOOLTIP_QUOTE_LENGTH)}`)].join("\n")
			: [...(typed.trim() ? [typed] : []), ...(attachmentNames.length > 0 ? [attachmentNames.join(", ")] : [])].join("\n");
	// Relayed user-authored text is generated, so it can be steered or cancelled
	// but not edited; the chat may narrow which human messages it can edit.
	const editable = message.origin === "human" && (canEditMessage?.(message) ?? true);
	const showHoverSteerButton =
		showHoverSteer ||
		Boolean(onPromoteQueuedTurn && canSteer && !showPersistentSteer && !suppressHoverSteer);
	// Each send briefly disables every row. Dimming them on every Enter made the
	// dock flicker and showed the hidden hover Steer on every row.
	// Row actions change state instantly: no fades on hover, disable or key hint.
	const steadyClass = cn("transition-none", steady && "disabled:opacity-100");

	return (
		<div className="queue-dock-row-content flex h-10 w-full min-w-0 items-center gap-2.5 overflow-hidden px-3">
			<Circle
				aria-hidden="true"
				className="size-icon-xs shrink-0 text-passive"
			/>
			<div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
				{imageSource ? (
					<span className="flex shrink-0 items-center gap-1" data-testid="queued-message-images">
						{images.slice(0, ROW_IMAGE_LIMIT).map((path) => (
							<QueuedImageThumbnail key={path} path={path} name={imageName(path)} source={imageSource} />
						))}
						{images.length > ROW_IMAGE_LIMIT ? (
							<span className="text-xs tabular-nums text-muted-foreground" title={attachmentNames.join(", ")}>+{images.length - ROW_IMAGE_LIMIT}</span>
						) : null}
					</span>
				) : null}
				{text.trim() || attachments.length === 0 ? (
					<p
						className="queue-dock-row-text min-w-0 truncate text-xs leading-relaxed text-foreground"
						title={tooltip}
					>
						{text}
					</p>
				) : null}
				{namedInRow.length ? (
					<span
						className={cn("flex items-center gap-1 overflow-hidden text-xs leading-relaxed text-muted-foreground", text.trim() ? "max-w-40 shrink-0" : "min-w-0")}
						title={attachmentNames.join(", ")}
						data-testid="queued-message-files"
					>
						{!imageSource && images.length > 0 ? <span className="truncate">{images.map(imageName).join(", ")}</span> : null}
						{files.map(({ path, name }) => (
							<AttachmentPreviewButton key={path} path={path} name={name} source={attachmentSource} />
						))}
						{cloudFiles.map((file) => (
							<AttachmentPreviewButton key={file.id} path={cloudAttachmentReference(file)} name={file.fileName} mimeType={file.contentType} />
						))}
					</span>
				) : null}
				{referenceCount ? (
					<span className="shrink-0 text-xs leading-relaxed text-muted-foreground">{referenceCount}</span>
				) : null}
			</div>
			<div className="queue-dock-actions flex shrink-0 items-center gap-0.5 whitespace-nowrap">
				{showHoverSteerButton ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="quiet"
								size="sm"
								disabled={busy}
								onClick={() => {
									void onRunAction(turnId, () => onPromoteQueuedTurn!(turnId));
								}}
								className={cn(
									"transition-none focus-visible:pointer-events-auto focus-visible:opacity-100",
									showHoverSteer
										? "pointer-events-none opacity-100"
										: busy
											? "pointer-events-none opacity-0 disabled:opacity-0"
											: "pointer-events-none opacity-0 group-hover/queued-row:pointer-events-auto group-hover/queued-row:opacity-100",
								)}
								aria-label="Steer this queued message into the running turn"
							>
								Steer
							</Button>
						</TooltipTrigger>
						<TooltipContent>Steer into running turn</TooltipContent>
					</Tooltip>
				) : null}
				{showPersistentSteer && onPromoteQueuedTurn ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="quiet"
								size="sm"
								disabled={busy}
								className={steadyClass}
								onClick={() => {
									void onRunAction(turnId, () => onPromoteQueuedTurn(turnId));
								}}
								aria-label="Steer this queued message into the running turn"
							>
								<span
									className="inline-flex shrink-0 items-center gap-1 text-muted-foreground"
									data-enter-steers={enterSteers ? "true" : undefined}
								>
									<CornerDownLeft aria-hidden="true" className="size-icon-sm shrink-0" />
								</span>
								Steer
							</Button>
						</TooltipTrigger>
						<TooltipContent>Steer into running turn</TooltipContent>
					</Tooltip>
				) : null}
				{sendNow && onPromoteQueuedTurn ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="quiet"
								size="sm"
								disabled={busy}
								className={steadyClass}
								onClick={() => {
									void onRunAction(turnId, () => onPromoteQueuedTurn(turnId));
								}}
								aria-label="Send this queued message now"
							>
								Send now
							</Button>
						</TooltipTrigger>
						<TooltipContent>Nothing is running: send it now</TooltipContent>
					</Tooltip>
				) : null}
				{onBeginQueuedEdit && editable ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="quiet"
								size="icon-sm"
								disabled={busy}
								className={steadyClass}
								onClick={() => onBeginQueuedEdit(turnId, message.text)}
								aria-label="Edit queued message"
							>
								<Pencil aria-hidden="true" className="size-icon-sm shrink-0" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>Edit</TooltipContent>
					</Tooltip>
				) : null}
				{onCancelQueuedTurn && (canCancelMessage?.(message) ?? true) ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="destructive-ghost"
								size="icon-sm"
								disabled={busy}
								className={steadyClass}
								onClick={() => {
									void onRunAction(turnId, () => onCancelQueuedTurn(turnId));
								}}
								aria-label="Delete queued message"
							>
								<Trash2 aria-hidden="true" className="size-icon-sm shrink-0" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>Delete</TooltipContent>
					</Tooltip>
				) : null}
				{showGrip ? (
					<Pressable
						ref={dragHandleRef}
						{...dragHandleProps}
						disabled={busy || !reorderEnabled}
						className="flex size-7 cursor-grab items-center justify-center rounded-md text-muted-foreground touch-none transition-none active:cursor-grabbing disabled:pointer-events-none"
						aria-label="Drag to reorder queued message"
						title="Drag to reorder"
					>
						<GripVertical aria-hidden="true" className="size-icon-sm shrink-0" />
					</Pressable>
				) : null}
			</div>
		</div>
	);
}

/** The PR a relayed message reports on. What an automation or an outside tool sent is theirs, whatever its text says, as in the conversation. */
const relayedFeedbackOf = (message: ConversationMessage) => (relayedVia(message) ? undefined : pullRequestFeedbackOf(message));

/** The glyph that says what kind of row a relayed message is. */
const relayGlyph = (lead: ConversationMessage) => (relayedFeedbackOf(lead) ? GitPullRequest : lead.senderSessionId ? Bot : CircleAlert);

/** Who sent a relayed message, and what it says and attaches, without the sender prefix its text may carry. `typed` marks an automation's prompt, which a person wrote. */
function relayParts(message: ConversationMessage): { name?: string; said: Parameters<typeof AgentFiles>[0]["files"]; typed?: boolean } {
	const updates = workerUpdatesOf(message);
	if (updates.length === 1) return { name: updates[0]!.name, said: updates[0]! };
	const via = relayedVia(message);
	return { name: via?.name || message.senderLabel, said: agentParts(via?.body ?? message.text, message.cloudAttachments), typed: via?.automation };
}

/**
 * One row for what someone else sent, on the dock's grid: a glyph for its kind,
 * one line of it, and everything it says a click away. It has no actions: only
 * the user's own messages can be steered, edited or deleted.
 */
function QueuedRelayFrame({ turnId, icon: Icon, hiddenFromView, portalContainer, dock, label, details }: {
	turnId: string;
	icon: typeof Bot;
	hiddenFromView?: boolean;
	portalContainer?: HTMLElement | null;
	/** The details open above the whole dock, so its header and its other rows stay in reach. */
	dock: RefObject<HTMLDivElement | null>;
	label: ReactNode;
	details: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const labelId = useId();
	return (
		<div
			className={cn("queue-dock-row relative w-full min-w-0 max-w-full overflow-hidden", details && "group/queued-relay")}
			data-testid={`queued-relay-${turnId}`}
			aria-hidden={hiddenFromView ? true : undefined}
			inert={hiddenFromView ? true : undefined}
		>
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverAnchor virtualRef={dock as RefObject<HTMLDivElement>} />
				{details ? (
					<PopoverTrigger asChild>
						{/* The whole row opens it. A link in the row sits above this, so it still opens. */}
						<Pressable aria-labelledby={labelId} className="absolute inset-0 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring" />
					</PopoverTrigger>
				) : null}
				<div className="queue-dock-row-content flex h-10 w-full min-w-0 items-center gap-2.5 overflow-hidden px-3 text-xs leading-relaxed text-muted-foreground">
					<Icon aria-hidden="true" className="size-icon-xs shrink-0 text-passive" />
					<div id={labelId} className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
						{label}
					</div>
					{details ? (
						<ChevronRight aria-hidden="true" className={cn("size-icon-xs shrink-0 group-hover/queued-relay:text-foreground", open && "rotate-90")} />
					) : null}
				</div>
				{details ? (
					<PopoverContent
						side="top"
						align="start"
						collisionPadding={12}
						portalContainer={portalContainer}
						className="max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) overflow-y-auto"
						data-testid={`queued-relay-details-${turnId}`}
					>
						{details}
					</PopoverContent>
				) : null}
			</Popover>
		</div>
	);
}

/** Puts the rows of what others sent in what the chat gives its messages (where a link, a file or an image opens), as the dock is drawn outside the conversation. */
export const QueuedRelaySurround = createContext<(rows: ReactNode) => ReactNode>((rows) => rows);

function QueuedRelayRows({ children }: { children: ReactNode }) {
	return <>{useContext(QueuedRelaySurround)(children)}</>;
}

function QueuedRelayRow({ relay, lead, burst, hiddenFromView, portalContainer, dock }: {
	relay: QueuedRelay;
	/** The message the row is drawn for, and the PR feedback burst it leads, if any. */
	lead: ConversationMessage;
	burst?: readonly ConversationMessage[];
	hiddenFromView?: boolean;
	portalContainer?: HTMLElement | null;
	dock: RefObject<HTMLDivElement | null>;
}) {
	const { t } = useTranslation();
	if (relayedFeedbackOf(lead)) {
		return (
			<AutomationMessage
				message={lead}
				queued
				burst={burst}
				fallback={null}
				pullRequestRow={(heading, details) => (
					<QueuedRelayFrame
						turnId={relay.turnId}
						icon={GitPullRequest}
						hiddenFromView={hiddenFromView}
						portalContainer={portalContainer}
						dock={dock}
						label={<span className="min-w-0 truncate">{heading}</span>}
						details={details ? <div className="divide-y divide-border">{details}</div> : null}
					/>
				)}
			/>
		);
	}
	const { name, said } = relayParts(lead);
	const fileNames = [...(said.paths ?? []).map((path) => said.names?.[path] ?? attachmentName(path)), ...(said.cloudAttachments ?? []).map((file) => file.fileName)];
	return (
		<QueuedRelayFrame
			turnId={relay.turnId}
			icon={relayGlyph(lead)}
			hiddenFromView={hiddenFromView}
			portalContainer={portalContainer}
			dock={dock}
			label={
				<>
					<span className="max-w-1/2 shrink-0 truncate font-medium text-foreground">{name || t("composerMenu.automation")}</span>
					<span className="min-w-0 truncate group-hover/queued-relay:text-foreground">
						{oneLine(markdownPreviewLines(said.body).join(" ") || fileNames.join(", "), ROW_QUOTE_LENGTH)}
					</span>
				</>
			}
			details={
				<div className="flex min-w-0 flex-col gap-3 p-3">
					{relay.messages.map((message) => {
						if (!relayedVia(message) && automationOf(message)) return <AutomationMessage key={message.id} message={message} queued fallback={null} />;
						const { said, typed } = relayParts(message);
						return (
							<div key={message.id} className="min-w-0">
								<AgentFiles files={said} />
								{typed ? <div className={USER_BODY_CLASS}><UserMarkdown text={said.body} /></div> : <AgentProse text={said.body} />}
							</div>
						);
					})}
				</div>
			}
		/>
	);
}

function SortableQueuedMessageRow({
	turnId,
	message,
	hiddenFromView,
	showPersistentSteer,
	sendNow,
	enterSteers,
	canSteer,
	suppressHoverSteer,
	onPromoteQueuedTurn,
	onBeginQueuedEdit,
	canEditMessage,
	onCancelQueuedTurn,
	canCancelMessage,
	busy,
	steady,
	error,
	status,
	onRunAction,
	showGrip,
	reorderEnabled,
	isReordering,
	dragSnapshot,
	onRowHoverChange,
	attachmentSource,
}: {
	turnId: string;
	message: ConversationMessage;
	attachmentSource?: QueuedAttachmentSource;
	hiddenFromView?: boolean;
	showPersistentSteer?: boolean;
	sendNow?: boolean;
	enterSteers?: boolean;
	canSteer?: boolean;
	suppressHoverSteer?: boolean;
	onPromoteQueuedTurn?: (turnId: string) => Promise<unknown>;
	onBeginQueuedEdit?: (turnId: string, text: string) => void;
	canEditMessage?: (message: ConversationMessage) => boolean;
	onCancelQueuedTurn?: (turnId: string) => Promise<unknown>;
	canCancelMessage?: (message: ConversationMessage) => boolean;
	busy?: boolean;
	steady?: boolean;
	error?: string;
	/** What is happening to the row now (steering, deleting), shown under it. */
	status?: string;
	onRunAction: (turnId: string, action: () => Promise<unknown>) => void;
	showGrip?: boolean;
	reorderEnabled?: boolean;
	isReordering?: boolean;
	dragSnapshot?: DragRowSnapshot | null;
	onRowHoverChange?: (turnId: string | null) => void;
}) {
	const { attributes, listeners, setActivatorNodeRef, setNodeRef, isDragging } =
		useSortable({
			id: turnId,
			disabled: !reorderEnabled,
		});

	const frozenActions = isDragging && dragSnapshot ? dragSnapshot : null;

	return (
		<div
			ref={setNodeRef}
			className={cn(
				"queue-dock-row group/queued-row w-full min-w-0 max-w-full overflow-hidden",
				isDragging && "opacity-60",
			)}
			data-dragging={isDragging ? "true" : undefined}
			data-testid={`queued-message-${turnId}`}
			aria-hidden={hiddenFromView ? true : undefined}
			inert={hiddenFromView ? true : undefined}
			onPointerEnter={() => {
				if (!isReordering) onRowHoverChange?.(turnId);
			}}
			onPointerLeave={() => {
				if (!isReordering) onRowHoverChange?.(null);
			}}
		>
			<QueuedMessageRowContent
				attachmentSource={attachmentSource}
				busy={busy}
				steady={steady}
				canSteer={canSteer}
				dragHandleProps={{ ...attributes, ...listeners }}
				dragHandleRef={setActivatorNodeRef}
				enterSteers={enterSteers}
				message={message}
				onBeginQueuedEdit={onBeginQueuedEdit}
				canEditMessage={canEditMessage}
				onCancelQueuedTurn={onCancelQueuedTurn}
				canCancelMessage={canCancelMessage}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
				onRunAction={onRunAction}
				showGrip={showGrip}
				reorderEnabled={reorderEnabled}
				showHoverSteer={frozenActions?.showHoverSteer}
				showPersistentSteer={frozenActions?.showPersistentSteer ?? showPersistentSteer}
				sendNow={sendNow}
				suppressHoverSteer={suppressHoverSteer && !isDragging}
				turnId={turnId}
			/>
			{status && !error ? (
				<p role="status" className="px-3 pb-2 text-xs text-muted-foreground" data-testid={`queued-message-status-${turnId}`}>
					{status}
				</p>
			) : null}
			{error ? (
				<p role="status" className="px-3 pb-2 text-xs text-warning">
					{error}
				</p>
			) : null}
		</div>
	);
}

const NO_RELAYS: readonly QueuedRelay[] = [];

export const QueuedMessageDock = memo(function QueuedMessageDock({
	messages,
	relays = NO_RELAYS,
	relayDetailsContainer,
	openMemory,
	disabled,
	sending,
	editingTurnId,
	canSteer,
	canSteerMessage,
	canSendNow,
	canSteerNext,
	steerNextRequest,
	onPromoteQueuedTurn,
	onBeginQueuedEdit,
	canEditMessage,
	onCancelQueuedTurn,
	canCancelMessage,
	onReorderQueuedTurns,
	promotePendingTurnId,
	cancelPendingTurnId,
	steeringTurnIds,
	steerErrors,
	attachmentSource,
}: {
	messages: QueuedMessage[];
	/** What others sent that waits too, listed above the user's own messages and counted with them. */
	relays?: readonly QueuedRelay[];
	/** Where a row's detail mounts: the chat's fullscreen element while there is one, as the browser draws nothing outside it. */
	relayDetailsContainer?: HTMLElement | null;
	/** Whether the dock was last open, kept by the chat: the chat box, and the dock in it, is rebuilt when an edit starts or ends. */
	openMemory?: { current: boolean | undefined };
	/** Where rows read attached images from; without it, images show by name. */
	attachmentSource?: QueuedAttachmentSource;
	disabled?: boolean;
	/** The composer is sending: row actions wait for it, without dimming. */
	sending?: boolean;
	editingTurnId?: string;
	canSteer?: boolean;
	canSteerMessage?: (message: ConversationMessage) => boolean;
	/** Nothing is running, so the next message can be sent now rather than steered. */
	canSendNow?: boolean;
	canSteerNext?: boolean;
	steerNextRequest?: number;
	onPromoteQueuedTurn?: (turnId: string) => Promise<unknown>;
	onBeginQueuedEdit?: (turnId: string, text: string) => void;
	/** Which human messages Edit is offered on; every one when absent. */
	canEditMessage?: (message: ConversationMessage) => boolean;
	onCancelQueuedTurn?: (turnId: string) => Promise<unknown>;
	/** Which messages Delete is offered on; every one when absent. */
	canCancelMessage?: (message: ConversationMessage) => boolean;
	onReorderQueuedTurns?: (turnIds: string[]) => Promise<unknown>;
	promotePendingTurnId?: string;
	cancelPendingTurnId?: string;
	/**
	 * Queued messages being steered into the running turn. They stay in the queue, in their
	 * place, until the agent takes them, with their Delete still offered and no second Steer.
	 */
	steeringTurnIds?: ReadonlySet<string>;
	steerErrors?: Readonly<Record<string, string>>;
}) {
	const { t, i18n } = useTranslation();
	// Back-to-back feedback for one PR is one row, as it is one line in the chat.
	const relayRows = useMemo(() => {
		const bursts = pullRequestBursts(relays.flatMap((relay) => relay.messages.map((message) => (relayedVia(message) ? undefined : message))));
		return relays.flatMap((relay) => {
			const lead = relay.messages.find((message) => bursts.get(message.id) !== null);
			return lead ? [{ relay, lead, burst: bursts.get(lead.id) ?? undefined }] : [];
		});
	}, [relays]);
	const count = messages.length + relayRows.length;
	// Folded, the header names what others sent: the first three PRs or senders, how many rows each has, and how many more wait.
	const digest = useMemo(() => {
		const subjects: { pr?: PullRequestRef; name: string; rows: number; glyph: typeof Bot }[] = [];
		for (const { lead } of relayRows) {
			const pr = relayedFeedbackOf(lead);
			const name = pr ? `#${pr.number}` : relayParts(lead).name || t("composerMenu.automation");
			const known = subjects.find((subject) => (pr && subject.pr ? samePullRequest(pr, subject.pr) : !pr && !subject.pr && subject.name === name));
			if (known) known.rows += 1;
			else subjects.push({ pr, name, rows: 1, glyph: relayGlyph(lead) });
		}
		const named = subjects.slice(0, QUEUE_DIGEST_SUBJECTS);
		if (named.length === 0) return null;
		const more = count - named.reduce((rows, subject) => rows + subject.rows, 0);
		const parts = new Intl.ListFormat(i18n.language, { type: "conjunction" }).formatToParts([
			...named.map(({ name, rows }) => (rows > 1 ? `${name} (${rows})` : name)),
			...(more > 0 ? [t("chat.queue.more", { count: more })] : []),
		]);
		const listed = parts.filter((part) => part.type === "element");
		return parts.map((part, index) => {
			const Glyph = part.type === "element" ? named[listed.indexOf(part)]?.glyph : undefined;
			return Glyph ? (
				<span key={index}>
					<Glyph aria-hidden="true" className="mr-1 inline size-icon-xs align-text-bottom text-passive" />
					{part.value}
				</span>
			) : part.value;
		});
	}, [relayRows, count, t, i18n.language]);
	// A long queue opens folded, so it does not stand between the reader and the chat.
	const [expanded, setExpanded] = useState(() => openMemory?.current ?? (count <= QUEUE_DOCK_VISIBLE_ROWS || Boolean(editingTurnId)));
	useEffect(() => {
		if (openMemory) openMemory.current = expanded;
	}, [expanded, openMemory]);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [displayOrder, setDisplayOrder] = useState<string[] | null>(null);
	const [hoverSteerSuppressed, setHoverSteerSuppressed] = useState(false);
	const [reorderError, setReorderError] = useState<string | undefined>();
	const [isReordering, setIsReordering] = useState(false);
	const [dragSnapshot, setDragSnapshot] = useState<DragRowSnapshot | null>(null);
	const [hoveredTurnId, setHoveredTurnId] = useState<string | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const dockRef = useRef<HTMLDivElement>(null);
	const hoverSteerSuppressTimer = useRef<number | undefined>(undefined);
	const [handledSteerNextRequest, setHandledSteerNextRequest] = useState(steerNextRequest ?? 0);
	const steerNextInFlight = useRef(false);
	const [steerNextSettled, setSteerNextSettled] = useState(0);
	const reorderSensors = useSensors(
		useSensor(PointerSensor, {
			activationConstraint: { distance: REORDER_ACTIVATION_DISTANCE },
		}),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	);

	const runAction = useCallback(
		async (turnId: string, action: () => Promise<unknown>) => {
			setErrors((current) => {
				if (!current[turnId]) return current;
				const next = { ...current };
				delete next[turnId];
				return next;
			});
			try {
				await action();
			} catch (error) {
				setErrors((current) => ({
					...current,
					[turnId]: apiErrorMessage(error, "That action failed."),
				}));
			}
		},
		[],
	);

	const hasMore = count > 1;
	const isOpen = !hasMore || expanded;
	const expandedRows = Math.min(count, QUEUE_DOCK_VISIBLE_ROWS);
	const messagesByTurnId = useMemo(
		() => new Map(messages.map((message) => [message.turnId, message])),
		[messages],
	);
	const pendingMessages = useMemo(() => messages.filter((entry) => entry.pending), [messages]);
	const fifoTurnIds = useMemo(
		() => messages.filter((entry) => !entry.pending).map(({ turnId }) => turnId),
		[messages],
	);
	// Rows read in send order, like the transcript: the next message on top, the
	// newest at the bottom, and a send not yet confirmed after everything queued.
	const displayTurnIds = useMemo(() => {
		if (!displayOrder) return fifoTurnIds;
		const known = new Set(fifoTurnIds);
		const ordered = displayOrder.filter((turnId) => known.has(turnId));
		const missing = fifoTurnIds.filter((turnId) => !ordered.includes(turnId));
		return [...ordered, ...missing];
	}, [displayOrder, fifoTurnIds]);
	const displayMessages = useMemo(
		() => [
			...displayTurnIds.flatMap((turnId) => {
				const message = messagesByTurnId.get(turnId);
				return message ? [message] : [];
			}),
			...pendingMessages,
		],
		[displayTurnIds, messagesByTurnId, pendingMessages],
	);
	const reorderEnabled =
		Boolean(onReorderQueuedTurns) && fifoTurnIds.length > 1 && isOpen;
	// Grips appear with the second row, a send still in flight included, and
	// then stay put while sends come and go; only dragging waits.
	const showGrip = Boolean(onReorderQueuedTurns) && displayMessages.length > 1 && isOpen;
	const nextQueuedTurnId = fifoTurnIds[0];

	const suppressHoverSteer = useCallback(() => {
		setHoverSteerSuppressed(true);
		if (hoverSteerSuppressTimer.current !== undefined) {
			window.clearTimeout(hoverSteerSuppressTimer.current);
		}
		hoverSteerSuppressTimer.current = window.setTimeout(() => {
			setHoverSteerSuppressed(false);
			hoverSteerSuppressTimer.current = undefined;
		}, 200);
	}, []);

	useEffect(
		() => () => {
			if (hoverSteerSuppressTimer.current !== undefined) {
				window.clearTimeout(hoverSteerSuppressTimer.current);
			}
		},
		[],
	);

	const fifoTurnIdSetKey = useMemo(
		() => [...fifoTurnIds].sort().join("\0"),
		[fifoTurnIds],
	);

	useEffect(() => {
		setDisplayOrder(null);
	}, [fifoTurnIdSetKey]);

	useEffect(() => {
		if (!displayOrder) return;
		if (
			displayOrder.length === fifoTurnIds.length &&
			displayOrder.every((turnId, index) => turnId === fifoTurnIds[index])
		) {
			setDisplayOrder(null);
		}
	}, [displayOrder, fifoTurnIds]);

	useEffect(() => {
		if (steerNextRequest === undefined || steerNextRequest <= handledSteerNextRequest) return;
		// Nothing of the user's waits: a shortcut still owed is not for the message they write next.
		if (messages.length === 0) {
			setHandledSteerNextRequest(steerNextRequest);
			return;
		}
		if (steerNextInFlight.current) return;
		if (!canSteerNext || !onPromoteQueuedTurn) {
			setHandledSteerNextRequest(steerNextRequest);
			return;
		}
		if (sending) return;

		const next = displayMessages.find((message) => message.turnId === nextQueuedTurnId);
		if (!next) {
			if (pendingMessages.length > 0) return;
			setHandledSteerNextRequest(steerNextRequest);
			return;
		}
		if (next.resetContext || canSteerMessage?.(next.message) === false) {
			setHandledSteerNextRequest(steerNextRequest);
			return;
		}
		steerNextInFlight.current = true;
		const handling = handledSteerNextRequest + 1;
		void runAction(next.turnId, () => onPromoteQueuedTurn(next.turnId)).finally(() => {
			steerNextInFlight.current = false;
			setHandledSteerNextRequest((request) => Math.max(request, handling));
			// Wakes this effect for a shortcut pressed meanwhile, which the count above may not.
			setSteerNextSettled((count) => count + 1);
		});
	}, [
		canSteerNext,
		canSteerMessage,
		displayMessages,
		handledSteerNextRequest,
		messages.length,
		nextQueuedTurnId,
		onPromoteQueuedTurn,
		pendingMessages.length,
		runAction,
		sending,
		steerNextRequest,
		steerNextSettled,
	]);

	useEffect(() => {
		if (!isOpen || count < QUEUE_DOCK_VISIBLE_ROWS) return;
		const scroll = scrollRef.current;
		if (scroll) scroll.scrollTop = scroll.scrollHeight;
	}, [count, isOpen]);

	const onDragCancel = useCallback(() => {
		setIsReordering(false);
		setDragSnapshot(null);
		setHoveredTurnId(null);
		suppressHoverSteer();
	}, [suppressHoverSteer]);

	const onDragStart = useCallback(
		({ active }: DragStartEvent) => {
			const turnId = String(active.id);
			const showPersistentSteer = Boolean(canSteer);
			setIsReordering(true);
			setDragSnapshot({
				showPersistentSteer,
				showHoverSteer: Boolean(
					canSteer && !showPersistentSteer && hoveredTurnId === turnId,
				),
			});
			suppressHoverSteer();
		},
		[canSteer, hoveredTurnId, suppressHoverSteer],
	);

	const dropOrder = useCallback(
		(active: Active, over: Over) => ({ ids: displayTurnIds, next: reorderById(displayTurnIds, String(active.id), String(over.id)) }),
		[displayTurnIds],
	);

	const onDragEnd = useCallback(
		({ active, over }: DragEndEvent) => {
			setIsReordering(false);
			setDragSnapshot(null);
			setHoveredTurnId(null);
			suppressHoverSteer();
			if (!over || !onReorderQueuedTurns) return;
			const nextDisplay = dropOrder(active, over).next;
			if (!nextDisplay) return;
			setReorderError(undefined);
			flushSync(() => setDisplayOrder(nextDisplay));
			void onReorderQueuedTurns(nextDisplay).catch((error) => {
				setDisplayOrder(null);
				setReorderError(
					apiErrorMessage(error, "Could not reorder queued messages."),
				);
			});
		},
		[dropOrder, onReorderQueuedTurns, suppressHoverSteer],
	);

	const rowProps = {
		attachmentSource,
		canSteer,
		onPromoteQueuedTurn,
		onBeginQueuedEdit,
		canEditMessage,
		onCancelQueuedTurn,
		canCancelMessage,
		onRunAction: runAction,
		suppressHoverSteer: hoverSteerSuppressed || isReordering,
	};

	return (
		<div
			ref={dockRef}
			className="queue-dock overflow-hidden rounded-[var(--radius-chat-composer)] border border-border bg-surface"
			data-testid="queued-message-dock"
			data-collapsible={hasMore ? "true" : "false"}
			data-expanded={isOpen ? "true" : "false"}
			data-reordering={isReordering ? "true" : undefined}
			style={{ "--queue-dock-expanded-rows": expandedRows } as CSSProperties}
		>
			<Pressable
				onClick={() => hasMore && setExpanded((open) => !open)}
				disabled={!hasMore}
				className="queue-dock-toggle relative z-[1] flex w-full items-center gap-2 bg-surface px-3 py-2 text-left transition-none"
				aria-expanded={hasMore ? expanded : undefined}
				data-testid="queued-message-toggle"
			>
				<span
					aria-hidden="true"
					className={cn(
						"grid h-3.5 shrink-0 overflow-hidden",
						hasMore ? "w-3.5" : "w-0",
					)}
				>
					<ChevronDown
						className={cn(
							"size-icon-sm shrink-0 text-muted-foreground",
							expanded ? "rotate-0" : "-rotate-90",
						)}
					/>
				</span>
				<span className="queue-dock-label shrink-0 text-xs font-medium text-muted-foreground">
					<span
						className="inline-block w-fit"
					>
						{t("chat.queue.waiting", { count })}
					</span>
					{editingTurnId ? " · editing" : ""}
				</span>
				{digest && !isOpen ? (
					<span className="min-w-0 truncate text-xs text-muted-foreground" data-testid="queued-message-digest">{digest}</span>
				) : null}
			</Pressable>
			{count > 0 ? (
				<div
					className="queue-dock-body bg-surface"
					data-expanded={isOpen ? "true" : "false"}
					data-collapsible={hasMore ? "true" : "false"}
					style={
						{
							"--queue-dock-expanded-rows": expandedRows,
						} as CSSProperties
					}
				>
					<DndContext
						collisionDetection={closestCenter}
						id="queue-dock-reorder"
						modifiers={[restrictToQueueDockBounds]}
						onDragCancel={onDragCancel}
						onDragEnd={onDragEnd}
						onDragStart={onDragStart}
						sensors={reorderSensors}
					>
						<SortableDropLine order={dropOrder} />
						<SortableContext items={displayTurnIds} strategy={verticalListSortingStrategy}>
							<div
								ref={scrollRef}
								className={cn(
									"queue-dock-scroll",
									isOpen && count >= QUEUE_DOCK_VISIBLE_ROWS && "queue-dock-scroll-active",
								)}
							>
								<QueuedRelayRows>
									{relayRows.map(({ relay, lead, burst }, index) => (
										<QueuedRelayRow
											key={relay.turnId}
											relay={relay}
											lead={lead}
											burst={burst}
											// Folded, the dock keeps one row in view: the user's next message, or else the first of these.
											hiddenFromView={!isOpen && (messages.length > 0 || index !== 0)}
											portalContainer={relayDetailsContainer}
											dock={dockRef}
										/>
									))}
								</QueuedRelayRows>
								{displayMessages.map(({ turnId, message, pending, resetContext }, index) => {
									const steering = steeringTurnIds?.has(turnId) ?? false;
									const deleting = cancelPendingTurnId === turnId;
									// A steering row keeps its Delete: deleting it withdraws the steer.
									const rowBusy =
										disabled || (promotePendingTurnId === turnId && !steering) || deleting;
									const busy = rowBusy || Boolean(sending);
									const isNextQueuedTurn = turnId === nextQueuedTurnId;
									return (
										<SortableQueuedMessageRow
											// The send's own id outlives the swap from pending to confirmed, so the
											// row stays mounted instead of replaying its entrance.
											key={message.clientMessageId ?? turnId}
											turnId={turnId}
											message={message}
											// Folded, the dock keeps the next message to send in view.
											hiddenFromView={!isOpen && index !== 0}
											// Every row's Steer, and the next row's key hint, stay put while a
											// turn can be steered: typing or sending never makes them blink.
											showPersistentSteer={Boolean(canSteer)}
											enterSteers={Boolean(canSteer && isNextQueuedTurn)}
											sendNow={Boolean(canSendNow && isNextQueuedTurn)}
											busy={busy}
											steady={busy && !rowBusy}
											dragSnapshot={resetContext ? undefined : dragSnapshot}
											error={errors[turnId] ?? steerErrors?.[turnId]}
											status={deleting ? "Deleting…" : steering ? "Steering into the running turn…" : undefined}
											isReordering={isReordering}
											onRowHoverChange={setHoveredTurnId}
											showGrip={showGrip}
											reorderEnabled={reorderEnabled && !busy && !pending}
											{...rowProps}
											{...(steering || resetContext || canSteerMessage?.(message) === false ? { onPromoteQueuedTurn: undefined, canSteer: false, showPersistentSteer: false, sendNow: false, enterSteers: false } : null)}
											// A send the daemon has not confirmed yet shows the same actions,
											// held until it has a turn, so confirming it shifts nothing.
											{...(pending ? { busy: true, steady: true } : null)}
										/>
									);
								})}
							</div>
						</SortableContext>
					</DndContext>
					{reorderError ? (
						<p role="status" className="px-3 pb-2 text-xs text-warning">
							{reorderError}
						</p>
					) : null}
				</div>
			) : null}
		</div>
	);
});

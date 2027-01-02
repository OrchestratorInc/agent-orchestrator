import { useEffect, useRef, type ComponentProps } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useEdgeFade } from "../../hooks/useEdgeFade";
import { readAttachmentNames } from "../../lib/chat-attachment-names";
import { sentAttachmentIdentity, useSentAttachmentPreview } from "../../lib/sent-attachment-previews";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { ChatImage, ChatImageAttachmentRow } from "./ChatImage";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { ATTACHMENT_TILE_CLASS, ATTACHMENT_TILE_PILL_CLASS, attachmentName, attachmentPreviewKind, attachmentTypeLabel, attachmentURL, formatAttachmentSize, IMAGE_ATTACHMENT_PATH } from "./messageAttachments";

/**
 * The attachments above a user's bubble: one row, capped to the bubble's width,
 * that scrolls sideways and fades out at an edge with more past it. Outside the
 * bubble so a long message's fold can never clip them. Lists inside it use
 * `contents`, so every kind of attachment shares the row. The single inner row
 * is what the fade watches resize as images load.
 */
export function AttachmentStrip({
	className,
	itemCount,
	children,
	...props
}: Omit<ComponentProps<"div">, "ref"> & {
	/** How many tiles the strip holds. When it grows, the strip glides to its end so the new tile shows. */
	itemCount?: number;
}) {
	const scroller = useRef<HTMLDivElement>(null);
	useEdgeFade(scroller, "x");
	const shownCount = useRef(itemCount);
	useEffect(() => {
		const previous = shownCount.current;
		shownCount.current = itemCount;
		if (itemCount === undefined || previous === undefined || itemCount <= previous || !scroller.current) return;
		scroller.current.scrollLeft = scroller.current.scrollWidth;
	}, [itemCount]);
	return (
		// Padded out and pulled back so a tile's focus ring isn't clipped by the scroller.
		<div
			{...props}
			ref={scroller}
			className={cn("edge-fade edge-fade-x scrollbar-none -m-0.5 max-w-[min(78%,560px)] overflow-x-auto overflow-y-hidden overscroll-x-contain p-0.5 motion-safe:scroll-smooth", className)}
		>
			<div className="flex w-max items-start gap-2">{children}</div>
		</div>
	);
}

/** A file tile's contents: the name on top, then its type as a pill and its size when known. */
export function AttachmentFileCard({ name, bytes }: { name: string; bytes?: number }) {
	const type = attachmentTypeLabel(name);
	return (
		<>
			<span className="line-clamp-2 text-foreground">{name}</span>
			<span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
				{type ? <span className={ATTACHMENT_TILE_PILL_CLASS}>{type}</span> : null}
				{bytes === undefined ? null : <span className="whitespace-nowrap text-caption tabular-nums">{formatAttachmentSize(bytes)}</span>}
			</span>
		</>
	);
}

/**
 * A message's staged files, as its bubble draws them. The message editor draws
 * the same list, so starting an edit moves nothing.
 */
export function StagedAttachmentItems({
	paths,
	names,
	sessionId,
	apiBaseUrl,
	ariaLabel,
	className,
	onRemove,
}: {
	paths: string[];
	names?: Readonly<Record<string, string>>;
	sessionId: string;
	apiBaseUrl: string | null;
	ariaLabel: string;
	className?: string;
	/** Offered on files only: an edit always resends the original image data. */
	onRemove?: (path: string) => void;
}) {
	if (paths.length === 0) return null;
	const images = paths.filter((path) => IMAGE_ATTACHMENT_PATH.test(path));
	const originalNames = readAttachmentNames();
	const keys = new Set<string>();
	const tileKey = (path: string) => {
		const identity = sentAttachmentIdentity(path, sessionId);
		const key = identity && !keys.has(identity) ? identity : path;
		keys.add(key);
		return key;
	};
	return (
		<ChatImageAttachmentRow>
			<ul aria-label={ariaLabel} className={cn("flex max-w-full flex-wrap gap-2", className)}>
				{paths.map((path) => (
					<StagedAttachmentItem
						key={tileKey(path)}
						path={path}
						name={names?.[path] ?? originalNames[path] ?? attachmentName(path)}
						imageIndex={images.indexOf(path)}
						sessionId={sessionId}
						apiBaseUrl={apiBaseUrl}
						onRemove={onRemove}
					/>
				))}
			</ul>
		</ChatImageAttachmentRow>
	);
}

/**
 * One staged file's tile. A file the user just sent draws from the copy the
 * composer left behind, so it shows with the message instead of after a read.
 */
function StagedAttachmentItem({
	path,
	name,
	imageIndex,
	sessionId,
	apiBaseUrl,
	onRemove,
}: {
	path: string;
	name: string;
	imageIndex: number;
	sessionId: string;
	apiBaseUrl: string | null;
	onRemove?: (path: string) => void;
}) {
	const { t } = useTranslation();
	// A local copy that fails to draw hands the tile to the daemon's copy.
	const local = useSentAttachmentPreview(path, sessionId);
	const url = local.url ?? (apiBaseUrl === null ? undefined : attachmentURL(apiBaseUrl, sessionId, path));
	const image = imageIndex >= 0;
	// An image with no preview URL shows as a file chip, but it still can't go.
	const remove = image ? undefined : onRemove;
	// The staged copy is named for its MIME type, which can lose the real extension.
	const previewKind = attachmentPreviewKind(name) ?? attachmentPreviewKind(path);
	return image && url ? (
		<li className="max-w-full">
			<ChatImage src={url} alt={t("chat.image.numbered", { index: imageIndex + 1 })} onError={local.onError} />
		</li>
	) : (
		<li title={name} className={cn("group/attachment", ATTACHMENT_TILE_CLASS)}>
			<AttachmentFileCard name={name} />
			{previewKind && url ? <AttachmentFilePreview kind={previewKind} url={url} name={name} onError={local.onError} /> : null}
			{/* Remove appears in the corner on hover, so the card keeps its size. */}
			{remove ? (
				<span className="absolute right-0.5 top-0.5 flex opacity-0 group-focus-within/attachment:opacity-100 group-hover/attachment:opacity-100">
					<Button
						type="button"
						variant="destructive-ghost"
						size="icon-xs"
						onClick={() => remove(path)}
						aria-label={t("chat.attachment.remove", { name })}
					>
						<X aria-hidden="true" className="size-icon-xs" />
					</Button>
				</span>
			) : null}
		</li>
	);
}

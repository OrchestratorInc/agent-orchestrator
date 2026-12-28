/**
 * Images in agent prose.
 *
 * A bare `<img className="max-w-full">` rendered a screenshot as wide as the
 * conversation and as tall as the image itself, so one image could push the
 * reply off screen, and there was no way to see it larger. Images now read the
 * way attachments on a human message do: a height-capped preview that opens at
 * full size in a dialog.
 *
 * A paragraph made only of images (`![a](u1) ![b](u2)`, or one per line) is a
 * set, not prose, so it becomes a wrapping row of equal-height thumbnails.
 * Images mixed into a sentence stay in the sentence.
 */

import { fileMediaKind, mediaCrossOrigin } from "../../lib/file-media";
import { createContext, useContext, useId, useRef, useState, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";
import { useTranslation } from "react-i18next";
import { Copy, Download } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { MediaGalleryProvider, useMediaGalleryItem } from "../MediaViewer";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../ui/context-menu";
import { Pressable } from "../ui/pressable";
import { AttachmentLightbox } from "./AttachmentLightbox";
import { COMPOSER_CHIP_LINK_CLASS, IMAGE_CHIP_CLASS, IMAGE_CHIP_THUMB_CLASS } from "./ComposerChip";
import { copyChatImage, saveChatImage } from "./chat-image-actions";
import { useChatImageSrc, useCloudChatImagePath, useCloudWorkspaceImageSrc } from "./chat-image-source";
import { ATTACHMENT_TILE_CLASS } from "./messageAttachments";
import { cellWrap } from "../../lib/stream-islands";

/** Thumbnails in a gallery share one height so the row reads as a set. */
const InGallery = createContext(false);
/** An attachment on a message shares the tile height of every other attachment. */
const InAttachmentRow = createContext(false);
/** A linked image already has an action; a button inside a link is invalid. */
const InLink = createContext(false);

/**
 * True when a paragraph holds two or more images and nothing else but the
 * whitespace and line breaks between them.
 */
export function isImageOnlyParagraph(node: ExtraProps["node"]): boolean {
	if (!node) return false;
	let images = 0;
	for (const child of node.children) {
		if (child.type === "element" && child.tagName === "img") {
			const src = typeof child.properties?.src === "string" ? child.properties.src : "";
			if (fileMediaKind(src.replace(/[?#].*$/, "")) === "video") return false;
			images++;
		} else if (child.type === "element" && child.tagName === "br") continue;
		else if (!(child.type === "text" && child.value.trim() === "")) return false;
	}
	return images >= 2;
}

export function ChatImageGallery({ children }: { children: ReactNode }) {
	const { t } = useTranslation();
	return (
		<div role="group" aria-label={t("chat.image.gallery")} className="my-2 flex flex-wrap gap-2 first:mt-0 last:mb-0">
			<InGallery.Provider value={true}>
				<MediaGalleryProvider>{children}</MediaGalleryProvider>
			</InGallery.Provider>
		</div>
	);
}

/** A message's attached images: each is a tile the same height as any other attachment. */
export function ChatImageAttachmentRow({ children }: { children: ReactNode }) {
	return (
		<InAttachmentRow.Provider value={true}>
			<MediaGalleryProvider>{children}</MediaGalleryProvider>
		</InAttachmentRow.Provider>
	);
}

export function ChatImageLinkScope({ children }: { children: ReactNode }) {
	return <InLink.Provider value={true}>{children}</InLink.Provider>;
}

/** Right-click actions for an image: copy it to the clipboard or save it to disk. */
function ChatImageMenu({ url, label, children }: { url: string; label: string; children: ReactNode }) {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const run = (action: () => Promise<unknown>, success: string | null, failure: string) => {
		void action().then(
			(done) => {
				if (success && done !== false) showGlobalToast(success);
			},
			(error: unknown) => showGlobalToast(failure, error instanceof Error ? error.message : undefined, "error"),
		);
	};
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
			<ContextMenuContent className="min-w-40">
				<ContextMenuItem onSelect={() => run(() => copyChatImage(url), null, t("chat.image.copyFailed"))}>
					<Copy aria-hidden="true" />
					{t("chat.image.copy")}
				</ContextMenuItem>
				<ContextMenuItem onSelect={() => run(() => saveChatImage(url, label), null, t("chat.image.saveFailed"))}>
					<Download aria-hidden="true" />
					{t("chat.image.save")}
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}

/**
 * react-markdown's `img` override for chat.
 *
 * A source that fails falls back to its alt text rather than a broken-image box,
 * matching `MarkdownImage` in the file viewer.
 */
type ChatImageProps = {
	src?: string | Blob;
	alt?: string;
	/** A chip sized for a line of prose. */
	inline?: boolean;
	/** Told when `src` fails, so the caller can offer another source in its place. */
	onError?: () => void;
};

export function ChatImage(props: ChatImageProps) {
	const cloudPath = useCloudChatImagePath(typeof props.src === "string" ? props.src : undefined);
	return cloudPath ? <CloudChatImage {...props} path={cloudPath} /> : <ChatImageView {...props} />;
}

/** A Cloud chat's workspace image, read through the control plane and drawn as any chat image. */
function CloudChatImage({ path, ...props }: ChatImageProps & { path: string }) {
	const src = useCloudWorkspaceImageSrc(path);
	return <ChatImageView {...props} src={src ?? (typeof props.src === "string" ? undefined : props.src)} alt={props.alt ?? path} />;
}

function ChatImageView({ src, alt, inline, onError: onLoadError }: ChatImageProps) {
	const { t } = useTranslation();
	const inGallery = useContext(InGallery);
	const inAttachmentRow = useContext(InAttachmentRow);
	const inLink = useContext(InLink);
	const [open, setOpen] = useState(false);
	const focusBeforePress = useRef<HTMLElement | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const galleryId = useId();
	// The failed URL rather than a boolean: a new URL deserves its own attempt.
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const rawUrl = typeof src === "string" ? src : undefined;
	const url = useChatImageSrc(rawUrl);
	const label = alt ?? "";
	const usable = Boolean(url && url !== failedSrc && !inLink);
	const openInGallery = useMediaGalleryItem(
		galleryId,
		usable && url
			? {
				kind: "image",
				src: url,
				name: label || t("chat.image.untitled"),
				wrapMedia: (media) => <ChatImageMenu url={url} label={label}>{media}</ChatImageMenu>,
			}
			: null,
		triggerRef,
	);

	if (!url || url === failedSrc)
		return (
			<span
				className={cn(
					"text-muted-foreground",
					cellWrap(label || rawUrl || "") === "anywhere" && "wrap-anywhere",
					inGallery && "inline-flex h-40 items-center rounded-md border border-border px-3",
					inAttachmentRow && ATTACHMENT_TILE_CLASS,
				)}
			>
				{label || rawUrl}
			</span>
		);

	// Batched with the caller's own update: a replacement source draws without
	// the alt text showing in between.
	const onError = () => {
		setFailedSrc(url);
		onLoadError?.();
	};

	if (inLink) {
		return (
			<img
				crossOrigin={mediaCrossOrigin(url)}
				src={url}
				alt={label}
				loading="lazy"
				onError={onError}
				className="inline-block h-auto max-h-80 max-w-full rounded-md object-contain align-middle"
			/>
		);
	}

	return (
		<>
			<ChatImageMenu url={url} label={label}>
				<Pressable
					ref={triggerRef}
					onMouseDown={(event) => {
						if (event.button === 0) focusBeforePress.current = document.activeElement as HTMLElement | null;
					}}
					onClick={(event) => {
						if (event.detail > 0) focusBeforePress.current?.focus({ preventScroll: true });
						focusBeforePress.current = null;
						if (openInGallery) openInGallery();
						else setOpen(true);
					}}
					aria-label={label ? t("chat.image.open", { name: label }) : t("chat.image.openUnnamed")}
					data-image-chip={inline ? "" : undefined}
					className={cn(
						"cursor-zoom-in",
						inline
							? cn(IMAGE_CHIP_CLASS, COMPOSER_CHIP_LINK_CLASS)
							: cn(
								"inline-block max-w-full overflow-hidden rounded-md align-top transition-opacity duration-normal hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
								// A tile's edge is on the image, so its border counts inside the 64px.
								!inAttachmentRow && "border border-border bg-background",
							),
					)}
				>
					{inline ? (
						<>
							<img crossOrigin={mediaCrossOrigin(url)} src={url} alt="" onError={onError} className={IMAGE_CHIP_THUMB_CLASS} />
							<span className="min-w-0 overflow-clip text-ellipsis">{label}</span>
						</>
					) : (
					<img
						crossOrigin={mediaCrossOrigin(url)}
						src={url}
						alt={label}
						loading="lazy"
						onError={onError}
						className={cn(
							// Never `object-cover`: a wide screenshot in a narrow conversation
							// column is clamped by `max-w-full` to less than its aspect-ratio
							// width, and cropping there cuts the edges off the before/after pair
							// this layout exists for.
							"block max-w-full object-contain",
							// One height makes the row read as a set. The width floor is for the
							// decode: a lazy image has no width until it lands, so without it the
							// row wraps against zero-width boxes and reflows image by image.
							// A tile is the exception: it is a thumbnail that opens full size, so an
							// image fills between one square and two rather than letterboxing.
							inAttachmentRow
								? "h-16 w-auto min-w-16 max-w-32 rounded-md border border-border bg-background object-cover"
								: inGallery
									? "h-40 w-auto min-w-24"
									: "h-auto max-h-80",
						)}
					/>
					)}
				</Pressable>
			</ChatImageMenu>
			{openInGallery ? null : <ChatImageDialog open={open} onOpenChange={setOpen} url={url} label={label} />}
		</>
	);
}

export function ChatImageDialog({ open, onOpenChange, url, label }: { open: boolean; onOpenChange: (open: boolean) => void; url: string; label: string }) {
	const { t } = useTranslation();
	return (
		<AttachmentLightbox
			open={open}
			onOpenChange={onOpenChange}
			kind="image"
			src={url}
			name={label || t("chat.image.untitled")}
			wrapMedia={(media) => <ChatImageMenu url={url} label={label}>{media}</ChatImageMenu>}
		/>
	);
}

import { useRef, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useTranslation } from "react-i18next";
import { Download, FilePlus, X } from "@/components/app-icons";
import { useUiStore } from "../../stores/ui-store";
import { saveChatImage } from "./chat-image-actions";
import { useRestoreFocusOnClose } from "../../hooks/useRestoreFocusOnClose";
import { mediaCrossOrigin } from "../../lib/file-media";
import { Button, type ButtonProps } from "../ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { VideoPlayer } from "../VideoPlayer";

/** A button on the picture: its own 75% fill of the theme's opaque secondary colour, no border and no hover pill, so every button looks alike. `--solid-secondary` is the real colour in translucent windows, where `--secondary` itself is a faint tint. */
export const MEDIA_BUTTON_FILL = "[background-color:color-mix(in_oklch,var(--solid-secondary,var(--secondary))_75%,transparent)] text-foreground before:hidden hover:[background-color:var(--solid-secondary,var(--secondary))]! hover:text-foreground";

/** An icon-only action in the viewer's bar, named by a tooltip like the in-chat media bar. */
function ViewerAction({ label, children, ...props }: ButtonProps & { label: string }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button variant="ghost" size="icon-sm" aria-label={label} {...props}>
					{children}
				</Button>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

/**
 * An attached image or video at full size over the shared modal scrim: close
 * (and, for images, save) buttons stacked in the top right, the name and
 * details centred under the picture. Escape, the button, or a click outside
 * the picture closes it.
 */
export function AttachmentLightbox({
	open,
	onOpenChange,
	kind,
	src,
	name,
	details,
	wrapMedia,
	onError,
	autoPlay = true,
	onSaveAsArtifact,
	artifactBusy = false,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	kind: "image" | "video";
	src: string;
	name: string;
	/** Type and size, shown under the name when known. */
	details?: string;
	/** Wraps the picture, e.g. in its right-click menu. */
	wrapMedia?: (media: ReactNode) => ReactNode;
	/** Told when the picture fails to load or play, so the caller can fall back to another source. */
	onError?: () => void;
	/** Whether an opened video starts playing automatically. Defaults to true. */
	autoPlay?: boolean;
	/** Keeps the picture as a session artifact. The button shows only when this is given. */
	onSaveAsArtifact?: () => void;
	/** Disables the artifact button while a save is under way. */
	artifactBusy?: boolean;
}) {
	const { t } = useTranslation();
	// Nothing here is a Radix trigger, so focus goes back to whatever opened the preview.
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	const pressStartedOutside = useRef(false);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const save = () => {
		void saveChatImage(src, name).catch((error: unknown) =>
			showGlobalToast(t("chat.image.saveFailed"), error instanceof Error ? error.message : undefined, "error"),
		);
	};
	const mediaClass = "block max-h-[calc(100svh-10rem)] max-w-[calc(100vw-8rem)] rounded-xl object-contain shadow-[0_24px_64px_-16px_rgb(0_0_0/0.6)]";
	const bare = kind === "video"
		? (
			// The player fills its box, so the box is sized to the window.
			<div className="h-[calc(100svh-10rem)] w-[min(64rem,calc(100vw-8rem))] overflow-hidden rounded-xl bg-black shadow-[0_24px_64px_-16px_rgb(0_0_0/0.6)]">
				<VideoPlayer autoPlay={autoPlay} crossOrigin={mediaCrossOrigin(src)} label={name} onError={onError} src={src} />
			</div>
		)
		: <img crossOrigin={mediaCrossOrigin(src)} src={src} alt={name} onError={onError} className={mediaClass} />;
	return (
		<DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay className="dialog-overlay data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out motion-reduce:animate-none" />
				<DialogPrimitive.Content
					aria-describedby={undefined}
					onCloseAutoFocus={restoreFocusOnClose}
					// Focus lands on the viewer, not its first button: a focused Save button would open its tooltip on arrival.
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						(event.target as HTMLElement).focus({ preventScroll: true });
					}}
					// The content fills the window, so a press on its empty part is outside the picture.
					// Only a press that starts and ends there closes: dragging off the video's scrubber doesn't.
					onMouseDown={(event) => {
						pressStartedOutside.current = event.target === event.currentTarget;
					}}
					onClick={(event) => {
						if (pressStartedOutside.current && event.target === event.currentTarget) onOpenChange(false);
						pressStartedOutside.current = false;
					}}
					className="fixed inset-0 z-overlay flex flex-col items-center justify-center gap-3 outline-none data-[state=open]:animate-lightbox-in data-[state=closed]:animate-modal-out motion-reduce:animate-none"
				>
					{/* The buttons sit on the picture's top right corner, so they follow it however it is sized. */}
					<div className="relative">
						{/* The viewer is portalled and also opens from places with no app-level provider, so it brings its own. */}
						<TooltipProvider>
							<div className="pointer-events-auto absolute end-2 top-2 z-10 flex items-center gap-1">
								{kind === "image" ? (
									<ViewerAction className={MEDIA_BUTTON_FILL} label={t("chat.media.save")} onClick={save}>
										<Download aria-hidden="true" className="size-icon-sm" />
									</ViewerAction>
								) : null}
								{onSaveAsArtifact ? (
									<ViewerAction className={MEDIA_BUTTON_FILL} label={t("chat.media.saveAsArtifact")} disabled={artifactBusy} onClick={onSaveAsArtifact}>
										<FilePlus aria-hidden="true" className="size-icon-sm" />
									</ViewerAction>
								) : null}
								<DialogPrimitive.Close asChild>
									<ViewerAction className={MEDIA_BUTTON_FILL} label={t("common.close")}>
										<X aria-hidden="true" className="size-icon-sm" />
									</ViewerAction>
								</DialogPrimitive.Close>
							</div>
						</TooltipProvider>
						{wrapMedia ? wrapMedia(bare) : bare}
					</div>
					<div className="pointer-events-none flex max-w-[calc(100vw-8rem)] flex-col items-center gap-0.5 text-center leading-tight">
						<DialogPrimitive.Title className="max-w-full truncate text-control font-normal text-white/90">{name}</DialogPrimitive.Title>
						{details ? <span className="max-w-full truncate text-label text-white/75 tabular-nums">{details}</span> : null}
					</div>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}

import { useMemo, type ReactNode, type RefObject } from "react";
import { MediaViewer, type MediaViewerItem } from "../MediaViewer";

/**
 * Single-item wrapper over the shared `MediaViewer`, kept for chat and
 * attachment call sites that open one image or video outside a gallery.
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
	sourceRef,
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
	sourceRef?: RefObject<HTMLElement | null>;
}) {
	const items = useMemo<MediaViewerItem[]>(() => [{
		kind,
		src,
		name,
		details,
		wrapMedia,
		onError,
		autoPlay,
		onSaveAsArtifact,
		artifactBusy,
		sourceRef,
	}], [kind, src, name, details, wrapMedia, onError, autoPlay, onSaveAsArtifact, artifactBusy, sourceRef]);

	return (
		<MediaViewer
			items={items}
			index={open ? 0 : null}
			onOpenChange={onOpenChange}
		/>
	);
}

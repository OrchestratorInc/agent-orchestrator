import { createContext, useContext, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { mediaCrossOrigin } from "../../lib/file-media";
import { useHostMediaSrc } from "../../hooks/useHostMediaSrc";
import { snapshotBlobUrl } from "../../hooks/useSessionWorkspaceFiles";
import { getApiBaseUrl } from "../../lib/api-client";
import { MarkdownFileContext } from "./markdown-file-context";
import { isHostLocalWebLink } from "../../lib/loopback";
import { resolveMarkdownAssetPath, resolveArtifactImageSrc, resolveMarkdownImageSrc, webMarkdownAssetAddress } from "../../lib/markdown-image-resolver";
import { baseUrlForHost } from "../../lib/host-clients";
import { MediaViewer, useMediaGalleryItem, type MediaViewerItem } from "../MediaViewer";
import { PRDescriptionImage } from "../PRDescriptionImage";
import { Pressable } from "../ui/pressable";

const InMarkdownLink = createContext(false);

export function MarkdownImageLinkScope({ children }: { children: ReactNode }) {
	return <InMarkdownLink.Provider value={true}>{children}</InMarkdownLink.Provider>;
}

/**
 * react-markdown's `img` override: resolves a worktree-relative `src` via the
 * workspace blob route and opens full-size in the shared `MediaViewer`.
 *
 * A source that fails falls back to its alt text rather than a broken-image
 * box. An image on the web (a shields.io badge, a hosted screenshot) is a
 * placeholder that loads when it is opened: the file's author chose that
 * address, so showing the file must not contact it.
 */
export function MarkdownImage({ src, alt, interactive = true }: { src?: string; alt?: string; interactive?: boolean }) {
	const { t } = useTranslation();
	const context = useContext(MarkdownFileContext);
	const inLink = useContext(InMarkdownLink);
	// The failed URL rather than a boolean: a version bump hands us a new URL for
	// the same reference, and that one deserves its own attempt.
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const galleryId = useId();
	const base = context?.hostId ? baseUrlForHost(context.hostId) : undefined;
	const imageUrl = context?.snapshotSource && src && !/^[a-z][a-z0-9+.-]*:/i.test(src) && !src.startsWith("//")
		? (context.hostId && !base ? undefined : snapshotBlobUrl(base ?? getApiBaseUrl(), context.sessionId, resolveMarkdownAssetPath(src.startsWith("/") ? "" : context.filePath, src.replace(/^\/+/, "")), context.snapshotSource))
		: context?.artifactOrigin
			? resolveArtifactImageSrc(context.artifactOrigin, context.filePath, src)
			: context
				? context.hostId && !base ? undefined : resolveMarkdownImageSrc(context.sessionId, context.filePath, src, context.version, base)
				: src;
	const { src: resolvedSrc } = useHostMediaSrc(context?.hostId, imageUrl);

	const label = alt ?? "";
	const webAddress = src ? webMarkdownAssetAddress(src) : undefined;
	const web = Boolean(webAddress);
	const usable = Boolean(!web && resolvedSrc && resolvedSrc !== failedSrc && interactive && !inLink);
	const viewerItem = useMemo<MediaViewerItem | null>(
		() => (usable && resolvedSrc ? { kind: "image", src: resolvedSrc, name: label || t("chat.image.untitled") } : null),
		[label, resolvedSrc, t, usable],
	);
	const openInGallery = useMediaGalleryItem(galleryId, viewerItem, triggerRef);

	if (webAddress) {
		const onRemoteHost = Boolean(context?.hostId) && isHostLocalWebLink(webAddress);
		return <PRDescriptionImage alt={alt} src={webAddress} pullRequest={false} inert={!interactive || inLink || onRemoteHost} />;
	}
	if (!resolvedSrc || resolvedSrc === failedSrc) return <span className="text-muted-foreground">{label}</span>;

	if (!interactive || inLink) {
		return <img crossOrigin={mediaCrossOrigin(resolvedSrc)} src={resolvedSrc} alt={label} onError={() => setFailedSrc(resolvedSrc)} />;
	}

	return (
		<>
			<Pressable
				ref={triggerRef}
				aria-label={label ? t("chat.image.open", { name: label }) : t("chat.image.openUnnamed")}
				className="inline-block max-w-full cursor-zoom-in rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				onClick={() => {
					if (openInGallery) openInGallery();
					else setOpen(true);
				}}
			>
				<img crossOrigin={mediaCrossOrigin(resolvedSrc)} src={resolvedSrc} alt={label} onError={() => setFailedSrc(resolvedSrc)} />
			</Pressable>
			{!openInGallery && viewerItem ? (
				<MediaViewer
					index={open ? 0 : null}
					items={[viewerItem]}
					onOpenChange={setOpen}
				/>
			) : null}
		</>
	);
}

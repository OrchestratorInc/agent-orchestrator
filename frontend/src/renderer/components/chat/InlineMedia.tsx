import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Download, FilePlus, Maximize2 } from "@/components/app-icons";
import { getApiBaseUrl, subscribeApiBaseUrl } from "../../lib/api-client";
import { localMediaSrc, requestVideoPoster, subscribeVideoPosters, videoPoster } from "../../lib/chat-media-warm";
import { apiErrorException } from "../../lib/api-error-exception";
import { clientForSessionHost } from "../../lib/host-clients";
import { mediaCrossOrigin } from "../../lib/file-media";
import { mediaFileName } from "../../lib/render-frame";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import type { MediaRef } from "../../types/conversation";
import { VideoPlayer } from "../VideoPlayer";
import { Button, type ButtonProps } from "../ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../ui/context-menu";
import { Pressable } from "../ui/pressable";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { AttachmentLightbox } from "./AttachmentLightbox";
import { copyChatImage } from "./chat-image-actions";
import { useChatRemoteSession } from "./chat-image-source";
import { formatAttachmentSize } from "./messageAttachments";

/** An icon-only quiet button with a tooltip, matching RenderFrame's actions. */
function MediaAction({ label, children, ...props }: ButtonProps & { label: string }) {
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

/** Downloads a posted photo or video from the daemon with its derived filename. */
async function downloadMedia(url: string, fileName: string) {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`media ${url}: HTTP ${response.status}`);
	const objectUrl = URL.createObjectURL(await response.blob());
	const link = document.createElement("a");
	link.href = objectUrl;
	link.download = fileName;
	link.click();
	setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

/** Keeps the posted photo or video as a session artifact; resolves to the saved file name. */
async function saveMediaAsArtifact(media: MediaRef, hostId?: string): Promise<string> {
	// readMediaRef only accepts /api/v1/sessions/{sessionId}/media/{mediaId}.
	const sessionId = decodeURIComponent(media.path.split("/")[4] ?? "");
	const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/media/{mediaId}/artifact", {
		params: { path: { sessionId, mediaId: media.id } },
		body: { title: media.title },
	});
	if (!data) throw apiErrorException(error, "save media as artifact failed");
	return data.name;
}

/** Matches the photo's `max-h-96` cap. */
const PHOTO_MAX_HEIGHT_PX = 384;

/**
 * The box a photo of a known pixel size is drawn in: its own width, narrowed so
 * it is no taller than the cap, and never wider than the thread. Set before
 * the file loads, so the photo arrives in the space it already holds.
 */
function photoBoxStyle(media: MediaRef): React.CSSProperties | undefined {
	const { width, height } = media;
	if (!width || !height) return undefined;
	return {
		// Kept fractional: rounding would give a very tall, thin photo no width at all.
		width: Math.min(width, (width * PHOTO_MAX_HEIGHT_PX) / height),
		aspectRatio: `${width} / ${height}`,
	};
}

/** Matches the video's `max-h-[28rem]` cap. */
const VIDEO_MAX_HEIGHT_PX = 448;
/** The narrowest a sized video's frame gets, so its controls row still fits on one line. */
const VIDEO_MIN_WIDTH_PX = 320;
/**
 * A local video up to this size loads whole as soon as it is shown: from the
 * daemon on this machine that takes a moment, so pressing play starts at once,
 * and the finished read gives its connection back. Larger ones, and any from a
 * remote host, load only their metadata until played.
 */
const INLINE_VIDEO_PRELOAD_BYTES = 8 * 1024 * 1024;

/**
 * The frame a video is drawn in before its file loads. With its pixel size
 * (read from the file's header when it was posted) the frame is the video's
 * own shape, no wider than the video itself or than fits the height cap; a
 * video without one (WebM, or one posted before sizes were recorded) holds a
 * 16:9 frame until its metadata arrives. Without this the element sits at
 * Chromium's 300x150 default, a flat black strip.
 */
function videoBox(media: MediaRef): { frameMaxWidth?: string; aspectRatio: string } {
	const { width, height } = media;
	if (!width || !height) return { aspectRatio: "auto 16 / 9" };
	const fit = Math.max(VIDEO_MIN_WIDTH_PX, Math.min(width, (width * VIDEO_MAX_HEIGHT_PX) / height));
	return { frameMaxWidth: `min(42rem, ${fit}px)`, aspectRatio: `${width} / ${height}` };
}

/**
 * An agent-posted photo or video (`media_post` / `ao media`) shown inline in
 * the chat thread. Photos open full-size in the lightbox on click and support
 * right-click copy/save; videos play inline with Orchestrator's own controls
 * (not autoplaying) and expand into the lightbox on demand.
 */
export function InlineMedia({ media }: { media: MediaRef }) {
	const { t } = useTranslation();
	const remote = useChatRemoteSession();
	const localBaseUrl = useSyncExternalStore(subscribeApiBaseUrl, getApiBaseUrl, getApiBaseUrl);
	// Local media loads from its own loopback host so it never queues behind API
	// requests, at the URL the chat's read already warmed (chat-media-warm).
	const src = remote
		? remote.baseUrl ? `${remote.baseUrl.replace(/\/+$/, "")}${media.path}` : null
		: localMediaSrc(media.path, localBaseUrl);
	// A local video's first frame, drawn as soon as its chat was read.
	const posterSrc = !remote && media.kind === "video" ? src : null;
	const poster = useSyncExternalStore(subscribeVideoPosters, () => videoPoster(posterSrc), () => videoPoster(posterSrc));
	useEffect(() => {
		if (posterSrc) requestVideoPoster(posterSrc);
	}, [posterSrc]);
	const fileName = mediaFileName(media);
	const details = media.bytes > 0 ? formatAttachmentSize(media.bytes) : undefined;

	const [expanded, setExpanded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [savingArtifact, setSavingArtifact] = useState(false);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [loadedKey, setLoadedKey] = useState<string | null>(null);
	const imageRef = useRef<HTMLImageElement>(null);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// A photo is loading until its own element reports it, per source and retry.
	const loadKey = `${attempt}:${src ?? ""}`;
	const loaded = loadedKey === loadKey;
	// A photo already in memory may finish before React attaches onLoad.
	useLayoutEffect(() => {
		const image = imageRef.current;
		if (image?.complete && image.naturalWidth > 0) setLoadedKey(loadKey);
	}, [loadKey]);

	if (remote && !src) {
		return (
			<p className="text-xs text-muted-foreground">
				{media.title} · {t("chat.media.remoteHost")}
			</p>
		);
	}
	if (!src) {
		return (
			<p className="text-xs text-muted-foreground">
				{media.title} · {t("chat.media.loadError")}
			</p>
		);
	}

	const save = () => {
		setSaving(true);
		void downloadMedia(src, fileName)
			.catch((error: unknown) => {
				console.error("save inline media", error);
				showGlobalToast(t("chat.media.saveError"), undefined, "error");
			})
			.finally(() => setSaving(false));
	};

	const canSaveArtifact = !remote || Boolean(remote.hostId);
	const saveArtifact = () => {
		setSavingArtifact(true);
		void saveMediaAsArtifact(media, remote?.hostId)
			.then((name) => showGlobalToast(t("chat.media.savedAsArtifact", { name })))
			.catch((error: unknown) => {
				console.error("save media as artifact", error);
				showGlobalToast(t("chat.media.saveArtifactError"), undefined, "error");
			})
			.finally(() => setSavingArtifact(false));
	};

	if (failedSrc === src) {
		return (
			<div className="my-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-inline-media={media.kind}>
				<span>{media.title} · {t("chat.media.loadError")}</span>
				<Button
					type="button"
					variant="secondary"
					size="xs"
					onClick={() => {
						setFailedSrc(null);
						setAttempt((count) => count + 1);
					}}
				>
					{t("files.retry")}
				</Button>
				<MediaAction label={t("chat.media.save")} disabled={saving} onClick={save}>
					<Download aria-hidden="true" className="size-icon-sm" />
				</MediaAction>
				{canSaveArtifact ? (
					<MediaAction label={t("chat.media.saveAsArtifact")} disabled={savingArtifact} onClick={saveArtifact}>
						<FilePlus aria-hidden="true" className="size-icon-sm" />
					</MediaAction>
				) : null}
			</div>
		);
	}

	const actionBar = (
		<div className="pointer-events-auto absolute end-2 top-2 z-10 flex items-center gap-1 opacity-0 transition-opacity duration-fast group-hover/media:opacity-100 group-focus-within/media:opacity-100 motion-reduce:transition-none">
			<MediaAction variant="media" label={t("chat.media.save")} disabled={saving} onClick={save}>
				<Download aria-hidden="true" className="size-icon-sm" />
			</MediaAction>
			{canSaveArtifact ? (
				<MediaAction variant="media" label={t("chat.media.saveAsArtifact")} disabled={savingArtifact} onClick={saveArtifact}>
					<FilePlus aria-hidden="true" className="size-icon-sm" />
				</MediaAction>
			) : null}
			<MediaAction variant="media" label={t("chat.media.expand")} onClick={() => setExpanded(true)}>
				<Maximize2 aria-hidden="true" className="size-icon-sm" />
			</MediaAction>
		</div>
	);

	const wrapPhotoMenu = (node: React.ReactNode) => (
		<ContextMenu>
			<ContextMenuTrigger asChild>{node}</ContextMenuTrigger>
			<ContextMenuContent className="min-w-40">
				<ContextMenuItem
					onSelect={() => {
						void copyChatImage(src).catch((error: unknown) =>
							showGlobalToast(t("chat.image.copyFailed"), error instanceof Error ? error.message : undefined, "error"),
						);
					}}
				>
					<Copy aria-hidden="true" />
					{t("chat.image.copy")}
				</ContextMenuItem>
				<ContextMenuItem onSelect={save}>
					<Download aria-hidden="true" />
					{t("chat.image.save")}
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);

	const photoBox = loaded ? undefined : photoBoxStyle(media);
	const videoFrame = media.kind === "video" ? videoBox(media) : undefined;
	const videoPreload = !remote && media.bytes > 0 && media.bytes <= INLINE_VIDEO_PRELOAD_BYTES ? "auto" : "metadata";

	return (
		<figure className="my-1 min-w-0 max-w-full" data-inline-media={media.kind} aria-busy={media.kind === "image" && !loaded ? true : undefined}>
			{media.kind === "image" ? (
				<div className="group/media relative inline-block max-w-full align-top">
					{wrapPhotoMenu(
						<Pressable
							onClick={() => setExpanded(true)}
							aria-label={media.title ? t("chat.image.open", { name: media.title }) : t("chat.image.openUnnamed")}
							className="relative block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border bg-background transition-opacity duration-normal hover:opacity-95 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
						>
							{/*
							 * Loaded eagerly: the thread already mounts only the turns near the
							 * view, and a lazy photo has no box until it loads, so Chromium
							 * could leave it unrequested behind its 0x0 clip.
							 */}
							<img
								key={attempt}
								ref={imageRef}
								crossOrigin={mediaCrossOrigin(src)}
								src={src}
								alt={media.title}
								decoding="async"
								onLoad={() => setLoadedKey(loadKey)}
								onError={() => setFailedSrc(src)}
								style={photoBox}
								className={cn(
									"block max-w-full object-contain",
									photoBox ? "h-auto" : loaded ? "h-auto max-h-96" : "aspect-video w-80",
								)}
							/>
							{loaded ? null : (
								<Skeleton aria-hidden="true" data-media-loading="" className="absolute inset-0 rounded-none motion-reduce:animate-none" />
							)}
						</Pressable>,
					)}
					{actionBar}
				</div>
			) : (
				<div
					className={cn("group/media relative w-full overflow-hidden rounded-lg border border-border bg-surface/60", videoFrame?.frameMaxWidth ? "max-w-(--video-frame-max-width)" : "max-w-2xl")}
					style={{ "--video-frame-max-width": videoFrame?.frameMaxWidth } as React.CSSProperties}
				>
					<VideoPlayer
						key={attempt}
						active={!expanded}
						autoPlay={false}
						crossOrigin={mediaCrossOrigin(src)}
						label={media.title}
						onError={() => setFailedSrc(src)}
						placeholder
						poster={poster}
						preload={videoPreload}
						src={src}
						aspectRatio={videoFrame?.aspectRatio}
						className="h-auto [&:fullscreen]:h-full [&:fullscreen_video]:max-h-none"
						// The picture runs to the frame's top and sides; only the controls under it are inset.
						videoClassName="max-h-[28rem] rounded-none bg-black focus-visible:-outline-offset-2 [:fullscreen_&]:rounded-md"
						controlsClassName="px-2 pb-2 [:fullscreen_&]:p-0 [:fullscreen_&]:pt-2"
					/>
					{actionBar}
				</div>
			)}
			{media.caption ? (
				<figcaption className="mt-1.5 text-xs text-muted-foreground">{media.caption}</figcaption>
			) : null}
			{expanded ? (
				<AttachmentLightbox
					open
					onOpenChange={setExpanded}
					autoPlay={false}
					kind={media.kind}
					src={src}
					name={media.title}
					details={details}
					onSaveAsArtifact={!canSaveArtifact || media.kind !== "image" ? undefined : saveArtifact}
					artifactBusy={savingArtifact}
					wrapMedia={media.kind === "image" ? wrapPhotoMenu : undefined}
				/>
			) : null}
		</figure>
	);
}

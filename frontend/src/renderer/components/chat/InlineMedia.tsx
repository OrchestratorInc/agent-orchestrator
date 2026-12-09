import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Download, FilePlus, Maximize2 } from "@/components/app-icons";
import { apiClient, getApiBaseUrl, subscribeApiBaseUrl } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { mediaCrossOrigin } from "../../lib/file-media";
import { mediaFileName } from "../../lib/render-frame";
import { useUiStore } from "../../stores/ui-store";
import type { MediaRef } from "../../types/conversation";
import { VideoPlayer } from "../VideoPlayer";
import { Button, type ButtonProps } from "../ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../ui/context-menu";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { AttachmentLightbox, MEDIA_BUTTON_FILL } from "./AttachmentLightbox";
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
async function saveMediaAsArtifact(media: MediaRef): Promise<string> {
	// readMediaRef only accepts /api/v1/sessions/{sessionId}/media/{mediaId}.
	const sessionId = decodeURIComponent(media.path.split("/")[4] ?? "");
	const { data, error } = await apiClient.POST("/api/v1/sessions/{sessionId}/media/{mediaId}/artifact", {
		params: { path: { sessionId, mediaId: media.id } },
		body: { title: media.title },
	});
	if (!data) throw apiErrorException(error, "save media as artifact failed");
	return data.name;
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
	const baseUrl = remote ? remote.baseUrl : localBaseUrl;
	const src = baseUrl ? `${baseUrl.replace(/\/+$/, "")}${media.path}` : null;
	const fileName = mediaFileName(media);
	const details = media.bytes > 0 ? formatAttachmentSize(media.bytes) : undefined;

	const [expanded, setExpanded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [savingArtifact, setSavingArtifact] = useState(false);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);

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

	const saveArtifact = () => {
		setSavingArtifact(true);
		void saveMediaAsArtifact(media)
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
				{!remote ? (
					<MediaAction label={t("chat.media.saveAsArtifact")} disabled={savingArtifact} onClick={saveArtifact}>
						<FilePlus aria-hidden="true" className="size-icon-sm" />
					</MediaAction>
				) : null}
			</div>
		);
	}

	const actionBar = (
		<div className="pointer-events-auto absolute end-2 top-2 z-10 flex items-center gap-1 opacity-0 transition-opacity duration-fast group-hover/media:opacity-100 group-focus-within/media:opacity-100 motion-reduce:transition-none">
			<MediaAction className={MEDIA_BUTTON_FILL} label={t("chat.media.save")} disabled={saving} onClick={save}>
				<Download aria-hidden="true" className="size-icon-sm" />
			</MediaAction>
			{!remote ? (
				<MediaAction className={MEDIA_BUTTON_FILL} label={t("chat.media.saveAsArtifact")} disabled={savingArtifact} onClick={saveArtifact}>
					<FilePlus aria-hidden="true" className="size-icon-sm" />
				</MediaAction>
			) : null}
			<MediaAction className={MEDIA_BUTTON_FILL} label={t("chat.media.expand")} onClick={() => setExpanded(true)}>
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

	return (
		<figure className="my-1 min-w-0 max-w-full" data-inline-media={media.kind}>
			{media.kind === "image" ? (
				<div className="group/media relative inline-block max-w-full align-top">
					{wrapPhotoMenu(
						<Pressable
							onClick={() => setExpanded(true)}
							aria-label={media.title ? t("chat.image.open", { name: media.title }) : t("chat.image.openUnnamed")}
							className="block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border bg-background transition-opacity duration-normal hover:opacity-95 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
						>
							<img
								key={attempt}
								crossOrigin={mediaCrossOrigin(src)}
								src={src}
								alt={media.title}
								loading="lazy"
								onError={() => setFailedSrc(src)}
								className="block h-auto max-h-96 max-w-full object-contain"
							/>
						</Pressable>,
					)}
					{actionBar}
				</div>
			) : (
				<div className="group/media relative w-full max-w-2xl overflow-hidden rounded-lg border border-border bg-surface/60 p-2">
					<VideoPlayer
						key={attempt}
						active={!expanded}
						autoPlay={false}
						crossOrigin={mediaCrossOrigin(src)}
						label={media.title}
						onError={() => setFailedSrc(src)}
						src={src}
						className="h-auto [&:fullscreen]:h-full [&:fullscreen_video]:max-h-none"
						videoClassName="max-h-[28rem] bg-black"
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
					onSaveAsArtifact={remote ? undefined : saveArtifact}
					artifactBusy={savingArtifact}
					wrapMedia={media.kind === "image" ? wrapPhotoMenu : undefined}
				/>
			) : null}
		</figure>
	);
}

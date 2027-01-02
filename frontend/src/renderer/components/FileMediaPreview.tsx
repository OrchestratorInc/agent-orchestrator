import { useCallback, useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHostConnection } from "../hooks/useHostConnection";
import { useHostMediaSrc } from "../hooks/useHostMediaSrc";
import { snapshotBlobUrl, type FilesSource } from "../hooks/useSessionWorkspaceFiles";
import { getApiBaseUrl } from "../lib/api-client";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { useArtifactZoomTarget } from "../lib/artifact-zoom";
import { mediaCrossOrigin, type FileMediaKind } from "../lib/file-media";
import { cloudHostOrg } from "../lib/hosts";
import { buildWorkspaceBlobUrl } from "../lib/markdown-image-resolver";
import { mediaPlaybackKey, rememberMediaSource } from "../lib/media-playback";
import { cn } from "../lib/utils";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { ArtifactVideoPlayer } from "./artifact-comments/ArtifactCommentsMedia";
import { LocalArtifactMediaComments, LocalMediaCommentsContext } from "./artifact-comments/LocalArtifactMediaComments";
import { MediaContextMenu } from "./MediaContextMenu";
import { PdfPreview } from "./PdfPreview";
import { VideoPlayer } from "./VideoPlayer";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { ZoomableImage } from "./ZoomableImage";

function pdfIdentity(path: string, commitSha: string | undefined, sessionId: string, hostId: string | undefined, source: FilesSource): string {
	const revision = source.kind === "artifact"
		? [source.cloud === true, source.savedVersion ?? null]
		: source.kind === "snapshot"
			? [source.label, source.view ?? null, source.commitShas ?? null]
			: [commitSha ?? null];
	return JSON.stringify([sessionId, hostId ?? null, path, source.kind, revision]);
}

export function FileMediaPreview({ active = true, commitSha, hostId, kind, mediaUrl, path, sessionId, source, version, side = "after" }: {
	/** False while the pane is mounted but hidden, such as an inactive file tab: a video pauses then. */
	active?: boolean;
	commitSha?: string;
	side?: "before" | "after";
 hostId?: string;
	kind: FileMediaKind;
	/** Main-process token URL when source.kind === "local". */
	mediaUrl?: string;
	path: string;
	sessionId: string;
	source: FilesSource;
	version: number | string;
}) {
	const { t } = useTranslation();
	// The artifact viewer's comment list: its current image or video takes comments.
	const commentQueue = useContext(LocalMediaCommentsContext);
	const { baseUrl: remoteBaseUrl } = useHostConnection(hostId);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	// The file version a fresh cloud link was already taken for.
	const [refreshedFor, setRefreshedFor] = useState<string | null>(null);
	// A captured PDF scroll offset survives a failed rewrite/retry because FileMediaPreview stays mounted.
	const [pendingScrollTop, setPendingScrollTop] = useState<number | null>(null);
	const identity = pdfIdentity(path, commitSha, sessionId, hostId, source);
	useEffect(() => {
		setPendingScrollTop(null);
	}, [identity]);
	const onCapturedScrollTop = useCallback((offset: number | null) => {
		setPendingScrollTop(offset);
	}, []);
	const base = hostId ? remoteBaseUrl : getApiBaseUrl();
	// Use the streamed preview route: the image-diff blob route buffers whole
	// revisions and caps them at 16 MiB, which is too small for recordings.
	const rawUrl = source.kind === "local" ? mediaUrl : source.kind === "snapshot" ? base === undefined ? undefined : snapshotBlobUrl(base,sessionId,path,source,side) : source.kind === "artifact" ? artifactContentUrl(sessionId, path, source.rawUrl, source.savedVersion) : base === undefined ? undefined
		: hostId && cloudHostOrg(hostId) ? buildWorkspaceBlobUrl(sessionId, path, version, base)
		: `${base}/api/v1/sessions/${encodeURIComponent(sessionId)}/preview/files/${path.split("/").map(encodeURIComponent).join("/")}?raw=true&v=${encodeURIComponent(version)}`;
	// A cloud file's URL already carries its version.
	const url = (source.kind === "local" || (source.kind === "artifact" && !source.cloud)) && rawUrl ? `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}` : rawUrl;
	const media = useHostMediaSrc(hostId, url);
	const src = media.src;
	// Only the daemon needs the renderer Origin; the control plane sends no CORS headers, so a cross-origin request to it would fail on a localhost control plane.
	const crossOrigin = src === undefined || (source.kind === "artifact" && source.cloud) ? undefined : mediaCrossOrigin(src);
	// An artifact's current image or video: its comment workspace shows this same file, where it was.
	const positionKey = source.kind === "artifact" && source.savedVersion === undefined ? mediaPlaybackKey(sessionId, path, hostId) : undefined;
	const commentKey = commentQueue?.key;
	const picking = useArtifactCommentsStore((state) => Boolean(commentKey && state.pickingFor === commentKey));
	const hasMediaComments = Boolean(commentQueue?.comments.some((comment) => comment.place.kind === "media"));
	const [draftOpen, setDraftOpen] = useState(false);
	useEffect(() => {
		setDraftOpen(false);
	}, [src]);
	const takesComments = Boolean(commentQueue && positionKey && (kind === "video" || (kind === "image" && (picking || hasMediaComments || draftOpen))));
	const imageZoom = useArtifactZoomTarget(kind === "image" && !takesComments);
	const usable = src !== undefined && failedSrc !== src;
	useEffect(() => {
		if (positionKey && usable && (kind === "image" || kind === "video")) rememberMediaSource(positionKey, src, crossOrigin);
	}, [crossOrigin, kind, positionKey, src, usable]);
	if (!src || !usable) {
		const retry = () => {
			setFailedSrc(null);
			setRefreshedFor(null);
			media.retry();
		};
		if (url && !src && !media.failed) return <PanelMessage>{t("files.loading")}</PanelMessage>;
		return <PanelMessage action={url ? <RetryButton onClick={retry} /> : undefined}>{t("files.error.loadFile")}</PanelMessage>;
	}
	// A cloud file's link may have expired: take a fresh one, once per file
	// version, which changes src and loads again. A file that fails with a
	// fresh link too, such as a corrupt one, shows the failure.
	const refreshLink = source.kind === "artifact" && source.cloud ? source.onAccessRefused : undefined;
	const fileVersion = `${path}\n${version}`;
	const onError = () => {
		setFailedSrc(src);
		if (refreshLink && refreshedFor !== fileVersion) {
			setRefreshedFor(fileVersion);
			refreshLink();
		}
	};
	if (kind === "pdf") return <PdfPreview cloud={source.kind === "artifact" && source.cloud} key={identity} onCapturedScrollTop={onCapturedScrollTop} onError={onError} pendingScrollTop={pendingScrollTop} path={path} src={src} />;
	if (commentQueue && takesComments && (kind === "image" || kind === "video")) {
		return (
			// A video's player keeps its own inset, so the line above its controls runs edge to edge.
			<div className={cn("grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] overflow-hidden", kind !== "video" && "p-3")}>
				<LocalArtifactMediaComments active={active} crossOrigin={crossOrigin} key={src} kind={kind} onDraftOpenChange={setDraftOpen} onError={onError} onStale={refreshLink} positionKey={positionKey} queue={commentQueue} src={src} title={path} />
			</div>
		);
	}
	return (
		<div className={cn("grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] place-items-center overflow-hidden", !(kind === "video" && source.kind === "artifact") && "p-3")}>
			{kind === "image" && imageZoom.controller ? (
				<MediaContextMenu cors={crossOrigin !== undefined} kind="image" label={path} onStale={refreshLink} src={src}>
					<div className="size-full min-h-0 min-w-0">
						<ZoomableImage controller={imageZoom.controller} crossOrigin={crossOrigin} alt={path} aria-label={path} key={src} onError={onError} src={src} />
					</div>
				</MediaContextMenu>
			) : kind === "image" ? (
				<MediaContextMenu cors={crossOrigin !== undefined} kind="image" label={path} onStale={refreshLink} src={src}>
					<img crossOrigin={crossOrigin} alt={path} aria-label={path} className="size-full min-h-0 min-w-0 object-contain" key={src} onError={onError} src={src} />
				</MediaContextMenu>
			) : kind === "video" && source.kind === "artifact" ? (
				// The artifact viewer's player is the comment workspace's, so opening comments keeps it.
				<div className="size-full min-h-0 min-w-0">
					<ArtifactVideoPlayer active={active} crossOrigin={crossOrigin} key={src} onError={onError} onStale={refreshLink} positionKey={positionKey} src={src} title={path} />
				</div>
			) : kind === "video" ? (
				// A workspace or snapshot file comes from this machine or the daemon: load it whole, so it plays and seeks without waiting.
				<VideoPlayer active={active} crossOrigin={crossOrigin} label={path} onError={onError} preload="auto" src={src} />
			) : (
				<audio crossOrigin={crossOrigin} aria-label={path} className="w-full max-w-lg" controls key={src} onError={onError} preload="metadata" src={src} />
			)}
		</div>
	);
}

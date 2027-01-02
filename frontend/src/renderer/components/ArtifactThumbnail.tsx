import { useArtifactName } from "../hooks/useMoreArtifacts";
import { useQuery } from "@tanstack/react-query";
import { artifactFileIcon } from "./artifact-file-icon";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import { cloudArtifactFileUrl, useCloudArtifactAccess, usePinnedArtifactUrl } from "../hooks/useCloudArtifacts";
import { useCloudVideoAddress } from "../hooks/useCloudVideoAddress";
import { CLOUD_TEXT_ARTIFACT, CloudArtifactAccessError, sessionArtifactFileQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { fileMediaKind, mediaCrossOrigin } from "../lib/file-media";
import { MAX_ARTIFACT_TEXT_BYTES, type ArtifactRow } from "../lib/artifacts";
import { isArtifactPlainTextPath } from "../lib/artifact-preview";
import { isMermaidPath, isRasterImagePath, isSvgPath } from "../lib/image-files";
import { isDelimitedTextPath } from "../lib/delimited-text";
import { isMarkdownPreviewPath, stripMarkdownFrontmatter } from "../lib/markdown-frontmatter";
import { MermaidBlock } from "./chat/MermaidBlock";
import { cn } from "../lib/utils";
import { CodeExcerpt, markdownExcerpt, TableExcerpt } from "./ArtifactExcerpt";
import { MarkdownFileView } from "./markdown/MarkdownFileView";
import { PdfPreview } from "./PdfPreview";
import { TableFileView } from "./TableFileView";
import { CloudArtifactFrame } from "./CloudArtifactFrame";
import { cloudCpFetch } from "../lib/cloud-cp/renderer-client";
import { useDownscaledImage } from "../lib/downscaled-image";
import { LOCAL_HOST } from "../lib/hosts";
import type { ArtifactView } from "../lib/artifact-view";

const SlideDeckThumbnail = lazy(() => import("./SlideDeckThumbnail").then((module) => ({ default: module.SlideDeckThumbnail })));
const SheetThumbnail = lazy(() => import("./sheet/SheetThumbnail").then((module) => ({ default: module.SheetThumbnail })));

const PAGE_WIDTH = 1000;
const PAGE_HEIGHT = 625;
const MARKDOWN_PAGE_WIDTH = 700;
/** The width an opened document has (52rem), so its lines break in the same places. */
const DOCUMENT_PAGE_WIDTH = 832;
const VISIBILITY_MARGIN_PX = 200;
/** Working out a larger file's own view would hold up the app, so only the snapshot window does: the rows it is given name no size. */
const LIVE_VIEW_BYTES = 100 * 1024;

function visibleContainerRect(element: HTMLElement): DOMRect | null {
	if (typeof window === "undefined") return null;
	const rect = element.getBoundingClientRect();
	if (rect.width <= 0 && rect.height <= 0) return null;
	const inView =
		rect.bottom >= -VISIBILITY_MARGIN_PX
		&& rect.top <= window.innerHeight + VISIBILITY_MARGIN_PX
		&& rect.right >= -VISIBILITY_MARGIN_PX
		&& rect.left <= window.innerWidth + VISIBILITY_MARGIN_PX;
	return inView ? rect : null;
}

function versionedUrl(url: string, version: string): string {
	return `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}`;
}

/** Gallery previews load near the viewport; local pages keep the isolated inline origin, Cloud and remote pages an opaque sandbox. */
export function ArtifactThumbnail({ row, previewLive = true, excerpt = false, pageHeight = PAGE_HEIGHT, panelVisible = true, view }: { row: ArtifactRow; previewLive?: boolean; /** Draws a text file's first lines at reading size, for a hover card, instead of a shrunken page. */ excerpt?: boolean; /** Layout height of an HTML page, for tiles taller than 16:10. */ pageHeight?: number; panelVisible?: boolean; /** The view of its own a local page is drawn in. */ view?: ArtifactView }) {
	const nameOf = useArtifactName();
	const { t } = useTranslation();
	const container = useRef<HTMLSpanElement>(null);
	// A hover card is mounted only while it is open, so its excerpt draws at once.
	const [visible, setVisible] = useState(excerpt);
	const [width, setWidth] = useState(0);
	const [failed, setFailed] = useState(false);
	// A Cloud page's frame, by the URL it reported for: a frame for another URL is still loading.
	const [frame, setFrame] = useState<{ url?: string; state: "loading" | "failed" | "ready" }>({ state: "loading" });
	const cloud = Boolean(row.cloud);
	// Another host's page has no inline origin here: it is framed, sandboxed, from its proxy's artifact origin, as a Cloud page is.
	const remote = !cloud && Boolean(row.hostId && row.hostId !== LOCAL_HOST);
	const framed = cloud || remote;
	const imagePath = isRasterImagePath(row.path) || isSvgPath(row.path);
	const plainText = isArtifactPlainTextPath(row.path);
	const table = isDelimitedTextPath(row.path);
	const mermaid = isMermaidPath(row.path);
	const isMarkdown = row.kind === "markdown" || isMarkdownPreviewPath(row.path);
	const textPreview = isMarkdown || plainText || table || mermaid;
	const pdfPath = /\.pdf$/i.test(row.path);
	const isVideo = fileMediaKind(row.path) === "video";
	const cloudPreviewable = imagePath || (row.kind === "html" || pdfPath || isVideo ? previewLive : textPreview && CLOUD_TEXT_ARTIFACT.test(row.path));
	const access = useCloudArtifactAccess({ id: row.sessionId, cloud: row.cloud }, cloud && visible && cloudPreviewable);
	const rawUrl = cloud ? access.data ? cloudArtifactFileUrl(access.data, row.path, row.updatedAt) : undefined : row.rawUrl;
	const contentUrl = artifactContentUrl(row.sessionId, row.path, rawUrl);
	const page = previewLive && row.kind === "html"
		? framed ? contentUrl : row.inlineUrl && isInlineArtifactUrl(row.inlineUrl) ? row.inlineUrl : undefined
		: undefined;
	const image = imagePath ? contentUrl : undefined;
	// A local photo or screenshot shows a small copy: the original is decoded once, off the main
	// thread, rather than in full by every card each time it scrolls into view. An SVG stays
	// vector, and a Cloud image is shown as it is served.
	const smallImage = useDownscaledImage(visible && !cloud && image && isRasterImagePath(row.path) ? image : undefined, row.updatedAt);
	const downscaling = visible && !cloud && Boolean(image) && isRasterImagePath(row.path) && smallImage === undefined;
	const imageSrc = smallImage && smallImage !== "failed" ? smallImage : image && !cloud && isSvgPath(row.path) ? versionedUrl(image, row.updatedAt) : image;
	// A cross-origin iframe fires load even for a 404 JSON response, so the readable artifact
	// route is checked before the page is framed, without keeping the HTML. The answer is kept
	// for this version of the file: a card scrolling back into view does not ask again. Only a
	// file that is not there is kept as unavailable; any other failure may pass, so it is an
	// error, which the next card to mount asks about again.
	const pageCheck = useQuery({
		queryKey: ["artifact-page-available", contentUrl ?? "", row.updatedAt],
		queryFn: async ({ signal }) => {
			const response = await fetch(contentUrl ?? "", { signal, cache: "no-store" });
			await response.body?.cancel();
			if (response.ok) return true;
			if (response.status === 404 || response.status === 410) return false;
			throw new Error(`artifact page check failed: ${response.status}`);
		},
		enabled: !framed && visible && Boolean(page) && Boolean(contentUrl),
		staleTime: Infinity,
		gcTime: 10 * 60_000,
		retry: false,
	});
	const pageAvailable = !framed && page && contentUrl ? (pageCheck.isError ? false : pageCheck.data) : undefined;
	const leftToSnapshot = Boolean(view) && (row.size ?? 0) > LIVE_VIEW_BYTES;
	const [viewState, setViewState] = useState<"loading" | "ready" | "page">("loading");
	const onViewState = useCallback((state: "ready" | "page" | "failed") => state === "failed" ? setFailed(true) : setViewState(state), []);
	const onFrameState = useCallback((state: "loading" | "failed" | "ready") => setFrame({ url: page, state }), [page]);
	const frameState = framed && page ? (frame.url === page ? frame.state : "loading") : undefined;
	// A cloud PDF or video keeps the link it loaded with, so an access renewal does
	// not download it again.
	const pinnedMedia = cloud && (pdfPath || isVideo);
	const pinned = usePinnedArtifactUrl(pinnedMedia ? access.data : undefined, pinnedMedia ? row.path : undefined, row.updatedAt);
	const videoAddress = useCloudVideoAddress({ orgId: row.cloud?.orgId, sessionId: row.sessionId, path: row.path, version: row.updatedAt }, cloud && visible && previewLive);
	const retryPinned = () => {
		setFailed(true);
		if (!cloud || videoAddress) return;
		pinned.repin();
		refreshAccess();
	};
	// A video shows the frame Chromium paints after a metadata preload,
	// which reads only the ranges it needs rather than the whole file.
	const video = !isVideo || !previewLive || !panelVisible ? undefined : videoAddress ? videoAddress.src : cloud ? pinned.url : contentUrl ? versionedUrl(contentUrl, row.updatedAt) : undefined;
	const [videoReady, setVideoReady] = useState(false);
	useLayoutEffect(() => setVideoReady(false), [video]);
	// A removed video keeps its connection unless its source is cleared; Activity reveals the same element without it.
	const videoRef = useCallback((element: HTMLVideoElement) => {
		if (video && element.getAttribute("src") !== video) element.src = video;
		return () => {
			element.removeAttribute("src");
			element.load();
		};
	}, [video]);
	const pdf = previewLive && pdfPath ? cloud ? pinned.url : contentUrl : undefined;
	const readText = visible && Boolean(contentUrl) && textPreview && (!cloud || (cloudPreviewable && !imagePath));
	const fileOptions = sessionArtifactFileQueryOptions(row.sessionId, row.path, rawUrl, undefined, cloud);
	const file = useQuery({
		...fileOptions,
		queryKey: [...fileOptions.queryKey, row.updatedAt],
		enabled: readText,
		staleTime: Infinity,
		gcTime: 10 * 60_000,
		retry: false,
	});
	const checkImage = cloud && visible && imagePath && Boolean(rawUrl);
	const imageStatus = useQuery({
		queryKey: ["cloud-artifact-status", rawUrl ?? ""],
		queryFn: async () => (await cloudCpFetch(rawUrl ?? "", { method: "HEAD" })).status,
		enabled: checkImage,
		staleTime: Infinity,
		retry: false,
	});
	const refusalKey = JSON.stringify([row.cloud?.orgId, row.sessionId, row.path, row.updatedAt]);
	const refusal = useRef({ key: refusalKey, refreshed: false });
	const refreshAccess = useCallback(() => {
		if (refusal.current.key !== refusalKey) refusal.current = { key: refusalKey, refreshed: false };
		if (refusal.current.refreshed) return;
		refusal.current.refreshed = true;
		void access.refetch({ cancelRefetch: false });
	}, [access.refetch, refusalKey]);
	const accessGranted = useCallback(() => {
		refusal.current = { key: refusalKey, refreshed: false };
	}, [refusalKey]);
	useEffect(() => {
		if (!readText) return;
		if (file.error instanceof CloudArtifactAccessError) refreshAccess();
		else if (file.isSuccess) accessGranted();
	}, [readText, file.error, file.isSuccess, file.dataUpdatedAt, refreshAccess, accessGranted]);
	useEffect(() => {
		if (!checkImage) return;
		if (imageStatus.data === 401 || imageStatus.data === 403) refreshAccess();
		else if (imageStatus.data !== undefined && imageStatus.data >= 200 && imageStatus.data < 400) accessGranted();
	}, [checkImage, imageStatus.data, imageStatus.dataUpdatedAt, refreshAccess, accessGranted]);
	useEffect(() => setFailed(false), [contentUrl, pdf, video]);
	useLayoutEffect(() => {
		if (visible) return;
		const element = container.current;
		if (!element) return;
		const rect = visibleContainerRect(element);
		if (rect) {
			setVisible(true);
			return;
		}
		const observer = new IntersectionObserver(([entry]) => {
			if (!entry?.isIntersecting) return;
			setVisible(true);
			if (entry.boundingClientRect && entry.boundingClientRect.width > 0) setWidth(entry.boundingClientRect.width);
			observer.disconnect();
		}, { rootMargin: `${VISIBILITY_MARGIN_PX}px` });
		observer.observe(element);
		return () => observer.disconnect();
	}, [visible, previewLive, panelVisible]);
	useLayoutEffect(() => {
		const element = container.current;
		if (!element || (!page && !isMarkdown)) return;
		const measured = element.getBoundingClientRect().width;
		if (measured > 0) setWidth(measured);
		const observer = new ResizeObserver(([entry]) => {
			if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [page, isMarkdown, previewLive, panelVisible]);
	const content = file.data && !file.data.binary ? file.data.content.slice(0, MAX_ARTIFACT_TEXT_BYTES) : "";
	const preview = isMarkdown ? stripMarkdownFrontmatter(content) : content;
	const text = plainText && content.trim() ? content.slice(0, 4000) : "";
	const markdownWidth = view === "document" ? DOCUMENT_PAGE_WIDTH : MARKDOWN_PAGE_WIDTH;
	const Icon = artifactFileIcon(row);
	const accessPending = (cloud && cloudPreviewable && !access.data && access.fetchStatus === "fetching") || Boolean(videoAddress && !videoAddress.src);
	const imagePending = checkImage && imageStatus.isPending;
	const unavailable = failed || access.isError || (readText && file.isError) || (checkImage && (imageStatus.isError || (imageStatus.data !== undefined && imageStatus.data >= 400)))
		|| (cloud && !cloudPreviewable) || pageAvailable === false || (page && !contentUrl) || (textPreview && !contentUrl)
		|| (!page && !image && !video && !pdf && !textPreview)
		|| (file.isSuccess && textPreview && !preview.trim());
	// A preview that failed to load for a reason that may pass (the network, an expired access link, a read error).
	const loadFailed = failed || access.isError || (!framed && Boolean(page) && pageCheck.isError) || (readText && file.isError) || (checkImage && (imageStatus.isError || (imageStatus.data !== undefined && imageStatus.data >= 400))) || frameState === "failed";
	// What a snapshot of this card may wait for: the preview drawn, nothing worth drawing for good, or a failure to try again later.
	const previewState = accessPending || imagePending || downscaling || !visible || (readText && file.isPending) || (page && !framed && pageAvailable === undefined) || frameState === "loading" || (view && pageAvailable && !failed && !leftToSnapshot && viewState === "loading") || (isVideo && !panelVisible) || (video && !videoReady && !failed)
		? "loading"
		: loadFailed ? "error" : unavailable ? "unavailable" : "content";
	const placeholder = (
		<span className="absolute inset-0 grid place-items-center text-passive" title={t("artifactLink.noPreview")}>
			<Icon className="size-7" />
		</span>
	);
	const markdownPage = isMarkdown ? (
		<MarkdownFileView
			artifactOrigin={cloud ? access.data?.replace(/\/+$/, "") : contentUrl ? new URL(rawUrl ?? contentUrl).origin : undefined}
			content={excerpt ? markdownExcerpt(preview) : content}
			filePath={row.path}
			documentLook={view !== undefined}
			presentation={view === "document" && !excerpt ? "card" : "thumbnail"}
			sessionId={row.sessionId}
			truncated={file.data?.contentTruncated ?? false}
			version={file.dataUpdatedAt}
		/>
	) : null;
	return (
		<span inert ref={container} data-preview-state={previewState} className={cn("pointer-events-none absolute inset-0 block overflow-hidden", isMarkdown || plainText || (excerpt && (table || mermaid)) ? "ao-document-surface" : "bg-[var(--solid-muted,var(--muted))]")} aria-hidden="true">
			{accessPending || imagePending || unavailable || (page && leftToSnapshot) ? placeholder : !visible || downscaling ? null : image ? (
				<img src={imageSrc} alt="" decoding="sync" onError={() => setFailed(true)} className="h-full w-full object-cover object-top" />
			) : video ? (
				<>
					{videoReady ? null : <span className="absolute inset-0 grid place-items-center text-passive"><Icon className="size-icon-lg" /></span>}
					<video ref={videoRef} crossOrigin={mediaCrossOrigin(video)} muted onCanPlay={() => setVideoReady(true)} onError={retryPinned} onLoadedData={() => setVideoReady(true)} playsInline preload="metadata" src={video} tabIndex={-1} className="relative h-full w-full object-cover object-top" />
				</>
			) : page ? (
				framed ? (
					<CloudArtifactFrame
						onAccessGranted={cloud ? accessGranted : undefined}
						onAccessRefused={cloud ? refreshAccess : undefined}
						onThumbnailState={onFrameState}
						source={cloud ? "cloud" : "host"}
						thumbnail={{ width, height: pageHeight, fallback: placeholder }}
						title={nameOf(row.name)}
						url={page}
					/>
				) : pageAvailable && view === "slides" && viewState !== "page" ? (
					<Suspense fallback={null}><SlideDeckThumbnail onState={onViewState} row={row} /></Suspense>
				) : pageAvailable && view === "sheet" && viewState !== "page" ? (
					<Suspense fallback={null}><SheetThumbnail onState={onViewState} row={row} /></Suspense>
				) : pageAvailable ? (
					<iframe
						src={page}
						title={nameOf(row.name)}
						sandbox="allow-scripts allow-same-origin"
						loading="eager"
						tabIndex={-1}
						className="absolute left-0 top-0 origin-top-left border-0 bg-[var(--solid-muted,var(--muted))]"
						style={{ width: PAGE_WIDTH, height: pageHeight, transform: `scale(${width / PAGE_WIDTH})` }}
					/>
				) : null
			) : pdf ? (
				<div className="flex h-full min-h-0 flex-col overflow-hidden">
					{/* A cloud file's URL already carries its version. */}
					<PdfPreview cloud={cloud} firstPageOnly onError={retryPinned} path={row.path} src={cloud ? pdf : versionedUrl(pdf, row.updatedAt)} />
				</div>
			) : excerpt && table ? (
				<TableExcerpt content={content} path={row.path} />
			) : table ? (
				<TableFileView content={content.slice(0, 4000)} path={row.path} />
			) : excerpt && mermaid ? (
				<MermaidBlock code={content} interactive={false} fill />
			) : mermaid ? (
				<div className="h-full overflow-hidden p-3"><MermaidBlock code={content} interactive={false} /></div>
			) : excerpt && plainText ? (
				<CodeExcerpt content={content} path={row.path} />
			) : plainText ? (
				<pre className="m-0 h-full overflow-hidden whitespace-pre-wrap break-words p-4 font-mono text-caption leading-relaxed text-foreground [mask-image:linear-gradient(to_bottom,black_75%,transparent)]">{text}</pre>
			) : excerpt ? (
				<div data-markdown-excerpt="" className="h-full overflow-hidden">{markdownPage}</div>
			) : (
				<span
					className="absolute left-0 top-0 block origin-top-left"
					style={{ width: markdownWidth, height: PAGE_HEIGHT, transform: `scale(${width / markdownWidth})` }}
				>
					{markdownPage}
				</span>
			)}
		</span>
	);
}

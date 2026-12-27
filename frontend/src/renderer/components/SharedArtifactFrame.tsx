import { useCallback, useContext, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../hooks/useCloudCp";
import { isSharedLinkUnavailable } from "../lib/artifacts";
import type { CloudCpArtifactShareView } from "../lib/cloud-cp";
import { fileMediaKind } from "../lib/file-media";
import { readRenderLinkRequest } from "../lib/render-frame";
import { AppBrowserLinkContext } from "./AppLink";
import { ConfirmDialog } from "./ConfirmDialog";
import { isCanvasShareName, SharedCanvasFrame } from "./SharedCanvasFrame";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";

/**
 * A link someone else published, framed from its file host. The URL comes
 * from viewArtifactShare with this person's sign-in, so a private link's
 * carries a short-lived view token and opens only while it is still shared
 * with them. The frame is sandboxed without allow-same-origin, and the file
 * host's own Content-Security-Policy sandboxes the page and blocks its network
 * requests. A token outlives the frame's load, so an open page keeps showing;
 * reopening takes a fresh one.
 *
 * Links: the file host's sandbox gives the page no popups, so the control
 * plane's comment bridge in the page asks this frame to open a link to another
 * site ("ui/open-link", readRenderLinkRequest). The page can ask with any URL,
 * so only an http or https link opens, only from this frame's own window and
 * only right after the reader clicked in it. Someone else's page asks first,
 * naming the site; the link's owner's opens at once.
 *
 * A video plays in a video element, as on the link's web page: its file host
 * redirects to a signed URL on the video host, and a frame would load that as
 * a document, which a video stored without its type turns into a refused
 * download.
 */
/**
 * Where a media file's URL came from: its view token works for a while
 * (shareViewTokenTTL, 10 minutes), and a video asks for more bytes on every
 * seek, so it needs a fresh URL once the token is near its end.
 */
export type SharedMediaSource = {
	/** When the URL was fetched (ms since the epoch). */
	fetchedAt: number;
	/** Fetches a fresh URL (a new contentUrl follows). */
	refresh: () => void;
};

/** The account a shared link was viewed with: the control plane and the person signed in to it. */
export type SharedViewAccount = { baseUrl: string; userId: string };

export function SharedArtifactFrame({ frameRef, linkId, onFailed, onShown, onViewed, renderMedia, title, unavailableAction }: {
	/** The page's frame, for the comments bridge; a video has none. */
	frameRef?: Ref<HTMLIFrameElement>;
	/** Called once when the link does not open: gone or not shared with them (404, 403), or another error, after its retry. */
	onFailed?: (reason: "not_found" | "error") => void;
	/**
	 * Called once when the control plane says the link opens for this account,
	 * with what it said and the account it was asked for. Never on a failed check.
	 */
	onViewed?: (view: CloudCpArtifactShareView, account: SharedViewAccount) => void;
	/** Called once there is something to see: the page loaded, or a message in its place. */
	onShown?: () => void;
	linkId: string;
	/**
	 * Comments on an image or video: draws the file itself from its content
	 * URL (with its own overlay) instead of the frame or plain video. Call
	 * `shown` once there is something to see.
	 */
	renderMedia?: (contentUrl: string, shown: () => void, source: SharedMediaSource) => ReactNode;
	title: string;
	/** Shown under "no longer shared" (404, 403), such as a way to forget the link. */
	unavailableAction?: ReactNode;
}) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const view = useQuery({
		// Per account: the view URL carries this account's access.
		queryKey: ["shared-artifact-view", baseUrl, userId, linkId],
		enabled: ready,
		staleTime: 5 * 60_000,
		gcTime: 0,
		retry: (count, error) => !isSharedLinkUnavailable(error) && count < 1,
		queryFn: ({ signal }) => client.viewArtifactShare(linkId, { signal }),
	});
	const onShownRef = useRef(onShown);
	onShownRef.current = onShown;
	const onViewedRef = useRef(onViewed);
	onViewedRef.current = onViewed;
	const onFailedRef = useRef(onFailed);
	onFailedRef.current = onFailed;
	// The page's frame, here and for the caller's comments bridge.
	const ownFrame = useRef<HTMLIFrameElement | null>(null);
	const setFrame = useCallback((frame: HTMLIFrameElement | null) => {
		ownFrame.current = frame;
		if (typeof frameRef === "function") frameRef(frame);
		else if (frameRef) frameRef.current = frame;
	}, [frameRef]);
	const openInAppBrowser = useContext(AppBrowserLinkContext);
	const openLink = useCallback((url: string) => {
		if (openInAppBrowser) openInAppBrowser(url);
		else window.open(url, "_blank", "noopener,noreferrer");
	}, [openInAppBrowser]);
	const [pendingLink, setPendingLink] = useState<URL>();
	const [canvasFallback, setCanvasFallback] = useState(false);
	useEffect(() => {
		setCanvasFallback(false);
	}, [linkId, view.data?.contentUrl]);
	const owner = view.data?.you?.owner === true;
	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const frame = ownFrame.current;
			if (!frame || event.source !== frame.contentWindow) return;
			const url = readRenderLinkRequest(event.data);
			if (!url) return;
			// Only while the reader is using this frame: a page can post on load.
			if (document.activeElement !== frame || navigator.userActivation?.isActive === false) return;
			if (owner) openLink(url);
			else setPendingLink((current) => current ?? new URL(url));
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [owner, openLink]);
	// Each is said once per link shown: a refetch for a fresh token is not another open.
	const viewed = view.data;
	const viewedSaid = useRef(false);
	useEffect(() => {
		if (!viewed || viewedSaid.current) return;
		viewedSaid.current = true;
		onViewedRef.current?.(viewed, { baseUrl, userId });
	}, [viewed, baseUrl, userId]);
	const failure = view.isError && !view.isFetching
		? isSharedLinkUnavailable(view.error) ? "not_found" : "error"
		: null;
	const failureSaid = useRef(false);
	useEffect(() => {
		if (!failure || failureSaid.current) return;
		failureSaid.current = true;
		onFailedRef.current?.(failure);
	}, [failure]);
	// A message (sign in, gone, error) is something to see; a page is once it loads.
	const showsMessage = !ready || view.isError;
	useEffect(() => {
		if (showsMessage) onShownRef.current?.();
	}, [showsMessage]);
	if (!ready) return <PanelMessage>{t("artifacts.sharedSignIn")}</PanelMessage>;
	if (isSharedLinkUnavailable(view.error)) return <PanelMessage action={unavailableAction}>{t("artifacts.sharedUnavailable")}</PanelMessage>;
	if (view.isError) return <PanelMessage action={<RetryButton onClick={() => { void view.refetch(); }} />}>{t("artifacts.accessError")}</PanelMessage>;
	if (!view.data) return <PanelMessage>{t("files.loading")}</PanelMessage>;
	if (renderMedia) {
		return renderMedia(view.data.contentUrl, () => onShownRef.current?.(), {
			fetchedAt: view.dataUpdatedAt,
			refresh: () => { void view.refetch(); },
		});
	}
	if (isCanvasShareName(view.data.name) && !canvasFallback) {
		return (
			<SharedCanvasFrame
				contentUrl={view.data.contentUrl}
				onFallback={() => setCanvasFallback(true)}
				onShown={() => onShownRef.current?.()}
				title={title}
			/>
		);
	}
	if (isSharedVideo(view.data.contentType, view.data.name)) {
		return (
			<div className="flex h-full w-full items-center justify-center bg-background">
				<video
					aria-label={title}
					className="max-h-full max-w-full"
					controls
					controlsList="nodownload"
					key={view.data.contentUrl}
					onLoadedMetadata={() => onShownRef.current?.()}
					playsInline
					preload="metadata"
					src={view.data.contentUrl}
				/>
			</div>
		);
	}
	return (
		<>
			<iframe
				className="h-full w-full border-0 bg-background"
				key={view.data.contentUrl}
				onLoad={() => onShownRef.current?.()}
				ref={setFrame}
				referrerPolicy="no-referrer"
				sandbox="allow-scripts allow-forms"
				// A page's videos can go fullscreen, autoplay with sound and play
				// picture in picture, which a frame on another origin can only when allowed.
				allow="clipboard-write *; fullscreen; autoplay; picture-in-picture"
				allowFullScreen
				src={view.data.contentUrl}
				title={title}
			/>
			<ConfirmDialog
				confirmLabel={t("artifacts.openLinkConfirm")}
				description={pendingLink ? (
					<>
						<span className="block font-medium text-foreground [overflow-wrap:anywhere]" data-testid="shared-link-host">{pendingLink.hostname}</span>
						<span className="mt-1 block max-h-24 overflow-auto font-mono text-caption [overflow-wrap:anywhere]" data-testid="shared-link-url">{pendingLink.href}</span>
						<span className="mt-2 block">{t("artifacts.openLinkDescription")}</span>
					</>
				) : null}
				initialFocus="cancel"
				// Never back to the frame: the click that closed this is a user
				// gesture, so a frame holding focus again could ask straight away,
				// over and over. Only the reader clicking into the page asks again.
				onCloseAutoFocus={(event) => event.preventDefault()}
				onConfirm={() => {
					if (pendingLink) openLink(pendingLink.href);
					setPendingLink(undefined);
				}}
				onOpenChange={(open) => { if (!open) setPendingLink(undefined); }}
				open={pendingLink !== undefined}
				title={t("artifacts.openLinkTitle")}
			/>
		</>
	);
}

/** Whether a shared link is a video: by its type, or by its name when stored without one. */
function isSharedVideo(contentType: string | undefined, name: string): boolean {
	const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
	if (type.startsWith("video/")) return true;
	return (type === "" || type === "application/octet-stream" || type === "binary/octet-stream") && fileMediaKind(name) === "video";
}

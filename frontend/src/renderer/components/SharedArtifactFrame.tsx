import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useArtifactFrameLinks } from "../hooks/useArtifactFrameLinks";
import { useCloudCp } from "../hooks/useCloudCp";
import { isSharedLinkUnavailable } from "../lib/artifacts";
import type { CloudCpArtifactShareView } from "../lib/cloud-cp";
import { fileMediaKind } from "../lib/file-media";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";

/**
 * A link someone else published, framed from its file host. The URL comes
 * from viewArtifactShare with this person's sign-in, so a private link's
 * carries a short-lived view token and opens only while it is still shared
 * with them. The frame is sandboxed without allow-same-origin, and the file
 * host's own Content-Security-Policy sandboxes the page and blocks its network
 * requests. A link the page follows to another site opens in the browser
 * (useArtifactFrameLinks), and the page reloads in place. A token outlives the frame's load, so an open page keeps showing;
 * reopening takes a fresh one.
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

/** How long a view URL is used before a fresh one is fetched; its token lasts 10 minutes. */
const VIEW_URL_FRESH_MS = 5 * 60_000;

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
		staleTime: VIEW_URL_FRESH_MS,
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
	// The page's frame, for its links, and the caller's ref to it.
	const pageFrame = useRef<HTMLIFrameElement | null>(null);
	const setPageFrame = useCallback((node: HTMLIFrameElement | null) => {
		pageFrame.current = node;
		if (typeof frameRef === "function") frameRef(node);
		else if (frameRef) frameRef.current = node;
	}, [frameRef]);
	// A followed link leaves an error in the frame: show the page again, from a
	// fresh URL once its view token may be near its end.
	const [reloads, setReloads] = useState(0);
	useArtifactFrameLinks(pageFrame, () => {
		if (Date.now() - view.dataUpdatedAt > VIEW_URL_FRESH_MS) void view.refetch();
		else setReloads((count) => count + 1);
	});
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
		<iframe
			className="h-full w-full border-0 bg-background"
			key={`${view.data.contentUrl}#${reloads}`}
			onLoad={() => onShownRef.current?.()}
			ref={setPageFrame}
			referrerPolicy="no-referrer"
			sandbox="allow-scripts allow-forms"
			src={view.data.contentUrl}
			title={title}
		/>
	);
}

/** Whether a shared link is a video: by its type, or by its name when stored without one. */
function isSharedVideo(contentType: string | undefined, name: string): boolean {
	const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
	if (type.startsWith("video/")) return true;
	return (type === "" || type === "application/octet-stream" || type === "binary/octet-stream") && fileMediaKind(name) === "video";
}

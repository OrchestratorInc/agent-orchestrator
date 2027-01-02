import { useArtifactName } from "../hooks/useMoreArtifacts";
import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { useCloudCp } from "../hooks/useCloudCp";
import { isSharedLinkUnavailable, type ArtifactRow } from "../lib/artifacts";
import { isRasterImagePath, isSvgPath } from "../lib/image-files";
import { artifactFileIcon } from "./artifact-file-icon";

const PAGE_WIDTH = 1000;
const PAGE_HEIGHT = 625;

/** How long a card keeps a link's view before asking again: well inside its token's ten minutes. */
const VIEW_STALE_MS = 5 * 60_000;

/** Whether someone else's link is an image: by its type, or by its name when stored without one. */
function isSharedImage(row: ArtifactRow): boolean {
	const type = row.shared?.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
	if (type.startsWith("image/")) return true;
	const untyped = type === "" || type === "application/octet-stream" || type === "binary/octet-stream";
	return untyped && (isRasterImagePath(row.name) || isSvgPath(row.name));
}

/**
 * Someone else's link drawn live on its card, from its file host, never a copy:
 * once the card is near the screen it asks the control plane for the link's
 * view, then shows an image as an image and a page in a frame sandboxed as
 * SharedArtifactFrame's is, scaled to the card, with no autoplay. A page draws
 * only while `previewLive`, which counts toward the page's live preview cap,
 * and only while the card is on screen. Anything else, a link that no longer
 * opens, or no sign-in keeps the file's icon.
 *
 * Its view is cached under its own key, never the preview's: opening the link
 * always checks it again, so a card's earlier answer can neither hand the
 * preview an expired token nor count as an open.
 */
export function SharedArtifactThumbnail({ row, previewLive }: { row: ArtifactRow; previewLive: boolean }) {
	const nameOf = useArtifactName();
	const container = useRef<HTMLSpanElement>(null);
	// Near the screen once (the view is asked for), and near it now (a page is drawn).
	const [seen, setSeen] = useState(false);
	const [onScreen, setOnScreen] = useState(false);
	const [width, setWidth] = useState(0);
	const [failedUrl, setFailedUrl] = useState<string>();
	// Back on screen with a view past its freshness: the icon shows until a new one arrives.
	const [refreshing, setRefreshing] = useState(false);
	const linkId = row.shared?.linkId ?? "";
	const image = isSharedImage(row);
	const page = row.kind === "html" && previewLive;
	const { client, ready, baseUrl, userId } = useCloudCp();
	const view = useQuery({
		queryKey: ["shared-artifact-thumbnail", baseUrl, userId, linkId],
		enabled: ready && seen && Boolean(linkId) && (image || page),
		staleTime: VIEW_STALE_MS,
		gcTime: VIEW_STALE_MS,
		retry: (count, error) => !isSharedLinkUnavailable(error) && count < 1,
		queryFn: ({ signal }) => client.viewArtifactShare(linkId, { signal }),
	});
	// What the observer reads when the card comes back, without being made again each render.
	const latest = useRef({ fetchedAt: 0, drawable: false, refetch: view.refetch });
	latest.current = { fetchedAt: view.dataUpdatedAt, drawable: ready && (image || page), refetch: view.refetch };
	useLayoutEffect(() => {
		const element = container.current;
		if (!element) return;
		const observer = new IntersectionObserver(([entry]) => {
			const near = Boolean(entry?.isIntersecting);
			// Decided in the same update as coming on screen, so an expired URL is never drawn,
			// and asked again only when the card draws something (refetch ignores enabled).
			const { fetchedAt, drawable, refetch } = latest.current;
			if (near && drawable && fetchedAt > 0 && Date.now() - fetchedAt > VIEW_STALE_MS) {
				setRefreshing(true);
				void refetch().finally(() => setRefreshing(false));
			}
			setOnScreen(near);
			if (near) setSeen(true);
		}, { rootMargin: "200px" });
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	useLayoutEffect(() => {
		const element = container.current;
		if (!element || !page) return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [page]);
	const contentUrl = view.data?.contentUrl;
	// An image that failed (an expired token, say) is tried again once a fresh view brings a new URL.
	// A view that could not be renewed keeps the icon rather than an expired URL.
	const showContent = Boolean(contentUrl) && failedUrl !== contentUrl && !refreshing && !view.isRefetchError;
	const Icon = artifactFileIcon(row);
	return (
		<span
			inert
			ref={container}
			aria-hidden="true"
			data-testid="shared-artifact-thumbnail"
			className="pointer-events-none absolute inset-0 block overflow-hidden bg-[var(--solid-muted,var(--muted))]"
		>
			{showContent && image ? (
				<img alt="" className="size-full object-cover object-top" decoding="async" draggable={false} key={contentUrl} onError={() => setFailedUrl(contentUrl)} referrerPolicy="no-referrer" src={contentUrl} />
			) : showContent && page && onScreen && width > 0 ? (
				<iframe
					allow="autoplay 'none'; fullscreen 'none'; microphone 'none'; camera 'none'"
					className="absolute left-0 top-0 origin-top-left border-0 bg-background"
					key={contentUrl}
					loading="eager"
					referrerPolicy="no-referrer"
					sandbox="allow-scripts"
					src={contentUrl}
					style={{ width: PAGE_WIDTH, height: PAGE_HEIGHT, transform: `scale(${width / PAGE_WIDTH})` }}
					tabIndex={-1}
					title={nameOf(row.name)}
				/>
			) : (
				<span className="absolute inset-0 grid place-items-center text-passive">
					<Icon className="size-7" />
				</span>
			)}
		</span>
	);
}

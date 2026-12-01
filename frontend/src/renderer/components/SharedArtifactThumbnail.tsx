import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { useCloudCp } from "../hooks/useCloudCp";
import { CloudCpError } from "../lib/cloud-cp";
import type { ArtifactRow } from "../lib/artifacts";
import { isRasterImagePath, isSvgPath } from "../lib/image-files";
import { artifactFileIcon } from "./artifact-file-icon";

const PAGE_WIDTH = 1000;
const PAGE_HEIGHT = 625;

/** How long a link's view stays fresh, as in SharedArtifactFrame (its token lasts about ten minutes). */
const VIEW_STALE_MS = 5 * 60_000;

/**
 * Someone else's link drawn live on its card, from its file host, never a copy:
 * once the card is near the screen it asks the control plane for the link's
 * view (the same request, cached by the same key, as opening it), then shows an
 * image as an image and a page in a frame sandboxed as SharedArtifactFrame's
 * is, scaled to the card. A page draws only while `previewLive`, which counts
 * toward the page's live preview cap. Anything else, a link that no longer
 * opens, or no sign-in keeps the file's icon.
 */
export function SharedArtifactThumbnail({ row, previewLive }: { row: ArtifactRow; previewLive: boolean }) {
	const container = useRef<HTMLSpanElement>(null);
	const [visible, setVisible] = useState(false);
	const [width, setWidth] = useState(0);
	const [failed, setFailed] = useState(false);
	const linkId = row.shared?.linkId ?? "";
	const image = isRasterImagePath(row.name) || isSvgPath(row.name);
	const page = row.kind === "html" && previewLive;
	const { client, ready, baseUrl, userId } = useCloudCp();
	const view = useQuery({
		queryKey: ["shared-artifact-view", baseUrl, userId, linkId],
		enabled: ready && visible && Boolean(linkId) && (image || page),
		staleTime: VIEW_STALE_MS,
		gcTime: VIEW_STALE_MS,
		retry: (count, error) => !(error instanceof CloudCpError && error.status === 404) && count < 1,
		queryFn: ({ signal }) => client.viewArtifactShare(linkId, { signal }),
	});
	useLayoutEffect(() => {
		const element = container.current;
		if (!element) return;
		const observer = new IntersectionObserver(([entry]) => {
			if (!entry?.isIntersecting) return;
			setVisible(true);
			observer.disconnect();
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
	const Icon = artifactFileIcon(row);
	const showContent = Boolean(contentUrl) && !failed;
	return (
		<span
			inert
			ref={container}
			aria-hidden="true"
			data-testid="shared-artifact-thumbnail"
			className="pointer-events-none absolute inset-0 block overflow-hidden bg-[var(--solid-muted,var(--muted))]"
		>
			{showContent && image ? (
				<img alt="" className="size-full object-cover object-top" decoding="async" draggable={false} onError={() => setFailed(true)} referrerPolicy="no-referrer" src={contentUrl} />
			) : showContent && page && width > 0 ? (
				<iframe
					className="absolute left-0 top-0 origin-top-left border-0 bg-background"
					loading="eager"
					onError={() => setFailed(true)}
					referrerPolicy="no-referrer"
					sandbox="allow-scripts"
					src={contentUrl}
					style={{ width: PAGE_WIDTH, height: PAGE_HEIGHT, transform: `scale(${width / PAGE_WIDTH})` }}
					tabIndex={-1}
					title={row.name}
				/>
			) : (
				<span className="absolute inset-0 grid place-items-center text-passive">
					<Icon className="size-7" />
				</span>
			)}
		</span>
	);
}

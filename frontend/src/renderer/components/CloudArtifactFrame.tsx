import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { acquireArtifactFrame, commitArtifactFramesInside, evictArtifactFrameGroup, invalidateArtifactFrame, type ArtifactFrameOwner } from "../lib/artifact-frame-cache";
import { aoBridge } from "../lib/bridge";
import { cloudCpFetch } from "../lib/cloud-cp/renderer-client";
import { handleRenderClipboardWrite } from "../lib/render-frame";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";

let nextUncachedCloudFrameId = 0;

function useFrameClipboardFallback(frame: HTMLIFrameElement | null, enabled: boolean): void {
	useEffect(() => {
		if (!frame || !enabled) return;
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow) return;
			const active = document.activeElement === frame && navigator.userActivation?.isActive !== false && document.hasFocus();
			handleRenderClipboardWrite(event.data, frame, active, (text) => aoBridge.clipboard.writeText(text));
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [enabled, frame]);
}

function CachedCloudIframe({ cacheGroup, cacheKey, onFrameName, onLoad, owner, title, url, zoom }: {
	cacheGroup: string;
	cacheKey: string;
	onFrameName?: (name: string | undefined) => void;
	onLoad: () => void;
	owner?: ArtifactFrameOwner;
	title: string;
	url: string;
	zoom: number;
}) {
	const slotRef = useRef<HTMLDivElement>(null);
	const [frameState, setFrameState] = useState<{ frame: HTMLIFrameElement; reused: boolean } | null>(null);
	const frame = frameState?.frame ?? null;
	const reused = frameState?.reused ?? false;
	const urlRef = useRef(url);
	urlRef.current = url;
	const titleRef = useRef(title);
	titleRef.current = title;
	const onLoadRef = useRef(onLoad);
	onLoadRef.current = onLoad;
	const onFrameNameRef = useRef(onFrameName);
	onFrameNameRef.current = onFrameName;
	const ownerRef = useRef(owner);
	ownerRef.current = owner;

	useLayoutEffect(() => {
		const slot = slotRef.current;
		if (!slot) return;
		const acquired = acquireArtifactFrame(slot, {
			key: cacheKey,
			group: cacheGroup,
			src: urlRef.current,
			title: titleRef.current,
			className: "block h-full w-full border-0 bg-white",
			sandbox: "allow-scripts allow-forms",
			allow: "clipboard-write *",
			referrerPolicy: "no-referrer",
			owner: ownerRef.current,
		});
		onFrameNameRef.current?.(acquired.frame.name || undefined);
		setFrameState({ frame: acquired.frame, reused: acquired.reused });
		return () => {
			onFrameNameRef.current?.(undefined);
			acquired.release();
		};
	}, [cacheGroup, cacheKey]);

	useFrameClipboardFallback(frame, true);

	useLayoutEffect(() => {
		if (!frame) return;
		frame.title = title;
		if (zoom !== 1) {
			frame.style.width = `${100 / zoom}%`;
			frame.style.height = `${100 / zoom}%`;
			frame.style.transform = `scale(${zoom})`;
			frame.style.transformOrigin = "0 0";
		} else {
			frame.style.width = "";
			frame.style.height = "";
			frame.style.transform = "";
			frame.style.transformOrigin = "";
		}
	}, [frame, title, zoom]);

	useEffect(() => {
		if (slotRef.current) commitArtifactFramesInside(slotRef.current);
		if (!frame) return;
		if (reused) onLoadRef.current();
		const handleLoad = () => onLoadRef.current();
		frame.addEventListener("load", handleLoad);
		return () => frame.removeEventListener("load", handleLoad);
	}, [frame, reused]);

	return <div className="contents" ref={slotRef} />;
}

/**
 * A cloud session's HTML artifact, framed from the control plane. The frame
 * is sandboxed without allow-same-origin or popups, so the page runs in an
 * opaque origin and cannot open a window; the control plane's own
 * Content-Security-Policy sandboxes it too and blocks its network requests.
 * A file whose stored object is gone shows as unavailable; a refused link
 * calls onAccessRefused so the caller can take a fresh one. When the page
 * opens another file of its session, onNavigate gets that file's path, and a
 * link refused on the way (the frame shows "Link expired") calls
 * onAccessRefused. A zoom scales the frame as browser zoom does: the page
 * gets a viewport of the pane's size over zoom, shown scaled by zoom, so it
 * reflows and pans with its own scrolling.
 *
 * With source "host" it frames a remote host's page instead, from that host's
 * loopback proxy artifact origin, checked with a GET whose body is dropped. The proxy drops the host's own sandbox
 * policy for its preview origins, so this frame's sandbox is what keeps the
 * page in an opaque origin, as for a Cloud page.
 */
export function CloudArtifactFrame({ title, url, source = "cloud", cacheKey, cacheGroup, owner, onAccessRefused, onAccessGranted, onNavigate, onThumbnailState, thumbnail, zoom = 1 }: {
	title: string;
	url: string;
	/** Where the page is read from: the control plane, or a remote host's loopback proxy. */
	source?: "cloud" | "host";
	cacheKey?: string;
	cacheGroup?: string;
	owner?: ArtifactFrameOwner;
	onAccessRefused?: () => void;
	onAccessGranted?: () => void;
	onNavigate?: (path: string) => void;
	/** A thumbnail's state: loading until the file's status is known and its page has loaded, failed while it shows the fallback, ready once the page is drawn. */
	onThumbnailState?: (state: "loading" | "failed" | "ready") => void;
	/** Scale only the page; gallery fallbacks keep the card's normal size. */
	thumbnail?: { width: number; height?: number; fallback: ReactNode };
	/** The artifact viewer's zoom, 1 at fit. */
	zoom?: number;
}) {
	const { t } = useTranslation();
	// The URL whose page has finished loading, so a new URL starts over.
	const [loadedUrl, setLoadedUrl] = useState<string>();
	const [uncachedFrame, setUncachedFrame] = useState<HTMLIFrameElement | null>(null);
	const isThumbnail = Boolean(thumbnail);
	const frameNameRef = useRef<string | undefined>(undefined);
	const setUncachedFrameNode = useCallback((node: HTMLIFrameElement | null) => {
		frameNameRef.current = node?.name || undefined;
		setUncachedFrame(node);
	}, []);
	useFrameClipboardFallback(uncachedFrame, !isThumbnail && !cacheKey);
	useEffect(() => {
		const prefix = source === "cloud" ? artifactFilesPrefix(url) : undefined;
		if (!prefix) return;
		const currentPath = artifactPathUnder(prefix, url);
		return aoBridge.cloudArtifact.onFrameNavigated((navigation) => {
			if (navigation.frameName && navigation.frameName !== frameNameRef.current) return;
			const path = artifactPathUnder(prefix, navigation.url);
			if (path === undefined) return;
			const refusedNav = navigation.status === 401 || navigation.status === 403;
			const navigatedAway = Boolean(path && path !== currentPath);
			if (cacheKey && (refusedNav || navigatedAway)) invalidateArtifactFrame(cacheKey);
			if (refusedNav) onAccessRefused?.();
			if (!isThumbnail && path) onNavigate?.(path);
		});
	}, [url, source, isThumbnail, cacheKey, onAccessRefused, onNavigate]);
	const status = useQuery({
		queryKey: [source === "host" ? "host-artifact-status" : "cloud-artifact-status", url],
		queryFn: async ({ signal }) => {
			if (source === "cloud") return (await cloudCpFetch(url, { method: "HEAD" })).status;
			// A host's file route answers GET only (a HEAD gets 405): the body is dropped once the status is in.
			const response = await fetch(url, { cache: "no-store", signal });
			await response.body?.cancel().catch(() => undefined);
			return response.status;
		},
		retry: false,
	});
	// Only a Cloud link expires and is renewed; a host that refuses is an error.
	const refused = source === "cloud" && (status.data === 401 || status.data === 403);
	useEffect(() => {
		if (refused) onAccessRefused?.();
	}, [refused, onAccessRefused]);
	useEffect(() => {
		if (status.data !== undefined && status.data >= 200 && status.data < 400) onAccessGranted?.();
	}, [status.data, status.dataUpdatedAt, onAccessGranted]);
	const thumbnailState = !thumbnail ? undefined : status.isPending ? "loading" : refused || status.isError || (status.data !== undefined && status.data >= 400) ? "failed" : loadedUrl === url ? "ready" : "loading";
	useEffect(() => {
		if (thumbnailState) onThumbnailState?.(thumbnailState);
	}, [thumbnailState, onThumbnailState]);
	const unavailable = status.isError || (status.data !== undefined && status.data >= 400);
	const renderUncachedFrame = !status.isPending && !refused && !unavailable && (isThumbnail || !cacheKey);
	const uncachedFrameName = useMemo(
		() => (renderUncachedFrame ? `ao-cloud-frame-${++nextUncachedCloudFrameId}` : undefined),
		[renderUncachedFrame],
	);
	useEffect(() => {
		if (!thumbnail && unavailable && !refused && (cacheGroup ?? cacheKey)) {
			evictArtifactFrameGroup(cacheGroup ?? cacheKey!);
		}
	}, [thumbnail, unavailable, refused, cacheGroup, cacheKey]);
	if (thumbnail && (status.isPending || refused || unavailable)) return thumbnail.fallback;
	if (status.isPending || refused) return <PanelMessage>{t("files.loading")}</PanelMessage>;
	if (status.data === 404) return <PanelMessage>{t("artifacts.unavailable")}</PanelMessage>;
	if (unavailable) {
		return <PanelMessage action={<RetryButton onClick={() => void status.refetch()} />}>{t("artifacts.accessError")}</PanelMessage>;
	}
	if (!thumbnail && cacheKey) {
		return (
			<CachedCloudIframe
				cacheGroup={cacheGroup ?? cacheKey}
				cacheKey={cacheKey}
				onFrameName={(name) => { frameNameRef.current = name; }}
				onLoad={() => setLoadedUrl(url)}
				owner={owner}
				title={title}
				url={url}
				zoom={zoom}
			/>
		);
	}
	return (
		<iframe
			allow={thumbnail ? undefined : "clipboard-write *"}
			className={thumbnail ? "absolute left-0 top-0 origin-top-left border-0 bg-white" : "block h-full w-full border-0 bg-white"}
			name={uncachedFrameName}
			ref={setUncachedFrameNode}
			style={thumbnail
				? { width: 1000, height: thumbnail.height ?? 625, transform: `scale(${thumbnail.width / 1000})` }
				: zoom !== 1 ? { width: `${100 / zoom}%`, height: `${100 / zoom}%`, transform: `scale(${zoom})`, transformOrigin: "0 0" } : undefined}
			referrerPolicy="no-referrer"
			sandbox="allow-scripts allow-forms"
			src={url}
			title={title}
			onLoad={() => setLoadedUrl(url)}
		/>
	);
}

/** The origin and access prefix of a cloud artifact file URL. */
function artifactFilesPrefix(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		const prefix = /^(.*\/api\/cloud\/v1\/artifact-files\/[^/]+\/)/.exec(parsed.pathname)?.[1];
		return prefix ? parsed.origin + prefix : undefined;
	} catch {
		return undefined;
	}
}

/** The artifact path of url under prefix, or undefined for a URL elsewhere. */
export function artifactPathUnder(prefix: string, url: string): string | undefined {
	try {
		const parsed = new URL(url);
		const full = parsed.origin + parsed.pathname;
		if (!full.startsWith(prefix)) return undefined;
		return full.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
	} catch {
		return undefined;
	}
}

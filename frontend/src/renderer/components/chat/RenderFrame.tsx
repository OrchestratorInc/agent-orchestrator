import { apiErrorException } from "../../lib/api-error-exception";
import { Code2, Download, ExternalLink, FilePlus, Loader2, Maximize2, WrapText } from "@/components/app-icons";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { apiClient, getApiBaseUrl, subscribeApiBaseUrl } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { cloudCpFetch, useCloudCp } from "../../hooks/useCloudCp";
import { refreshSessionArtifacts } from "../../hooks/useWorkspaceQuery";
import {
	clampRenderHeight,
	cloudRenderTarget,
	handleRenderClipboardWrite,
	measuredRenderHeight,
	readRenderContentHeight,
	readRenderImageRequest,
	readRenderLinkRequest,
	readRenderTheme,
	renderFileName,
	renderThemeFragment,
	renderThemeMessage,
	renderThemesEqual,
	type RenderDisplayMode,
	type RenderTheme,
} from "../../lib/render-frame";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import type { RenderRef } from "../../types/conversation";
import { BrowserIcon } from "../icons";
import { Button, type ButtonProps } from "../ui/button";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { ChatImageDialog } from "./ChatImage";
import { useChatAttachmentSource, useChatRemoteHost, useChatRemoteSession } from "./chat-image-source";
import { useChatBrowserOpen } from "./ChatMarkdown";

type RenderImage = { src: string; alt: string };

/** What a frame shows: a page the agent rendered. */
interface FramePage {
	title: string;
	/** Daemon-relative route the page is served from. */
	path: string;
	height: number;
	heights?: Array<[number, number]>;
	/** The file Save writes. */
	fileName: string;
	/**
	 * A remote host's render on its proxy's render origin, or a cloud session's
	 * on its control plane; framed with the same sandbox as the daemon's route.
	 */
	remoteUrl?: string;
}

/** The app theme as handed to renders; follows data-theme and data-style-theme flips on <html>. */
function useRenderTheme(): RenderTheme {
	const [theme, setTheme] = useState(readRenderTheme);
	useEffect(() => {
		const observer = new MutationObserver(() =>
			setTheme((current) => {
				const next = readRenderTheme();
				return renderThemesEqual(current, next) ? current : next;
			}),
		);
		// Not `style`: only sidebar/zoom geometry writes it, on every animation tick.
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme", "data-style-theme", "class"],
		});
		return () => observer.disconnect();
	}, []);
	return theme;
}

/**
 * An agent's HTML page inline in its turn. The page runs in an opaque-origin
 * sandbox (no allow-same-origin), so it cannot reach the app's session,
 * storage, or the daemon. It reads the theme from its URL fragment before
 * first paint and restyles from posted messages after, so the src never changes.
 * Both carry the display mode; in fullscreen the page centers a width-capped
 * top-level block and shows its scrollbar. In both modes the frame fits the
 * page's height; the expanded frame's class caps it at the window.
 */
function RenderDocument({
	page,
	displayMode,
	wrapContent,
	onOpenImage,
	className,
	pending = false,
	keepLoadedSrc = false,
}: {
	page: FramePage;
	displayMode: RenderDisplayMode;
	wrapContent: boolean;
	onOpenImage: (image: RenderImage) => void;
	className?: string;
	pending?: boolean;
	/**
	 * Once the page has loaded, keep its src when the page's URL changes: a
	 * cloud render's access URL is renewed while the frame stays, and a new
	 * src would reload the page and lose its state.
	 */
	keepLoadedSrc?: boolean;
}) {
	const theme = useRenderTheme();
	const frameRef = useRef<HTMLIFrameElement>(null);
	const themeRef = useRef(theme);
	themeRef.current = theme;
	const wrapContentRef = useRef(wrapContent);
	wrapContentRef.current = wrapContent;
	const onOpenImageRef = useRef(onOpenImage);
	onOpenImageRef.current = onOpenImage;
	// The daemon can come back on another port, so the src follows the API base
	// (a frame not yet loaded would otherwise point at a dead port). Theme and
	// wrapping ride in the fragment only for the first paint; later changes are
	// posted, so they never reload the page.
	const baseUrl = useSyncExternalStore(subscribeApiBaseUrl, getApiBaseUrl, getApiBaseUrl);
	const src = useMemo(
		() => `${page.remoteUrl ?? `${baseUrl}${page.path}`}${renderThemeFragment(themeRef.current, displayMode, wrapContentRef.current)}`,
		[baseUrl, page.path, page.remoteUrl, displayMode],
	);
	const [loadedSrc, setLoadedSrc] = useState<string>();
	const shownSrc = keepLoadedSrc && loadedSrc !== undefined ? loadedSrc : src;
	if (loadedSrc !== undefined && loadedSrc !== shownSrc) setLoadedSrc(undefined);
	const cache = useChatAttachmentSource()?.renderHeights;
	const placeholder = useRef<HTMLDivElement>(null);
	const [contentHeight, setContentHeight] = useState<number>();
	// The frame's width picks its measured first height; read before the first
	// paint, so the frame opens at that height rather than the agent's.
	const [width, setWidth] = useState<number>();
	const { heights } = page;
	const key = JSON.stringify([page.path, displayMode, wrapContent, width]);
	useLayoutEffect(() => {
		const frame = frameRef.current ?? placeholder.current;
		if (!frame || (!heights && !cache)) return;
		setWidth(frame.getBoundingClientRect().width);
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setWidth(entry.contentRect.width);
		});
		observer.observe(frame);
		return () => observer.disconnect();
	}, [heights, pending, cache]);
	const postTheme = () =>
		frameRef.current?.contentWindow?.postMessage(renderThemeMessage(themeRef.current, displayMode, wrapContent), "*");
	useEffect(() => {
		postTheme();
	}, [theme, wrapContent]);
	// Layout effect: a fast page can post its height before a passive effect runs.
	useLayoutEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const frame = frameRef.current;
			if (!frame || event.source !== frame.contentWindow) return;
			const height = readRenderContentHeight(event.data);
			if (height !== undefined) {
				if (cache && width && displayMode === "inline") {
					cache.delete(key);
					cache.set(key, height);
					if (cache.size > 128) cache.delete(cache.keys().next().value!);
				}
				setLoadedSrc(shownSrc);
				setContentHeight(height);
				return;
			}
			// Only while the reader is using this frame: a page can post on load.
			const active = document.activeElement === frame && navigator.userActivation?.isActive !== false;
			if (handleRenderClipboardWrite(event.data, frame, active && document.hasFocus(), (text) => aoBridge.clipboard.writeText(text))) return;
			if (!active) return;
			const url = readRenderLinkRequest(event.data);
			if (url) window.open(url, "_blank", "noopener,noreferrer");
			const image = readRenderImageRequest(event.data);
			if (image) onOpenImageRef.current(image);
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [cache, key, width, displayMode, shownSrc]);
	const height = clampRenderHeight(contentHeight ?? cache?.get(key) ?? (heights && width ? measuredRenderHeight(heights, width) : page.height));
	const loading = displayMode === "inline" && (pending || loadedSrc !== shownSrc);
	return (
		<>
			{loading && (
				<div ref={placeholder} aria-busy="true" className="flex items-center justify-center bg-muted text-muted-foreground" style={{ height }}>
					<Loader2 aria-hidden="true" className="size-icon-lg motion-safe:animate-spin" />
				</div>
			)}
			{!pending && <iframe
				key={shownSrc}
				ref={frameRef}
				src={shownSrc}
				title={page.title}
				allow="clipboard-write *"
				sandbox="allow-scripts allow-forms"
				onLoad={() => {
					postTheme();
					setLoadedSrc(shownSrc);
				}}
				className={cn("block w-full border-0", loading && "invisible absolute inset-x-0 top-0", className)}
				style={{ height }}
			/>}
		</>
	);
}

/** An icon-only ghost button, named by its tooltip. */
function RenderAction({ label, children, ...props }: ButtonProps & { label: string }) {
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

/** Where the render is served: its remote host's render origin, its control plane, or this computer's daemon. */
function renderUrl(page: FramePage): string {
	return page.remoteUrl ?? `${getApiBaseUrl()}${page.path}`;
}

/**
 * How a render is fetched: plain fetch from the daemon or a remote host, and
 * through the main process for a cloud render, as the control plane sends no
 * CORS headers.
 */
type RenderFetch = typeof fetch;

/** The render as the daemon serves it; `?source=1` is the page as the agent wrote it. */
async function fetchRender(url: string, signal?: AbortSignal, fetcher: RenderFetch = fetch): Promise<Response> {
	const response = await fetcher(url, { signal });
	if (!response.ok) throw new Error(`render ${url}: HTTP ${response.status}`);
	return response;
}

/**
 * A remote host's render on its proxy's render origin. The proxy URL itself is
 * not framed: its path carries the proxy's token, which the page could read.
 * undefined while it is looked up, null when the host cannot serve it.
 */
function useRemoteRenderUrl(path: string | undefined): string | null | undefined {
	const remote = useChatRemoteSession();
	const hostId = remote?.hostId;
	const sessionId = remote?.sessionId;
	// The proxy's base changes when it reconnects, and with it the render's origin.
	const baseUrl = remote?.baseUrl;
	// A result counts only for the inputs that produced it.
	const key = JSON.stringify([hostId, sessionId, baseUrl, path]);
	const [lookup, setLookup] = useState<{ key: string; url: string | null }>();
	useEffect(() => {
		if (!sessionId || !path || !hostId || !baseUrl) return;
		let live = true;
		aoBridge.remotes.previewUrl(hostId, sessionId, path).then(
			(next) => {
				if (live) setLookup({ key, url: /^http:\/\//.test(next) ? next : null });
			},
			(error: unknown) => {
				console.error("remote render url", error);
				if (live) setLookup({ key, url: null });
			},
		);
		return () => {
			live = false;
		};
	}, [hostId, sessionId, baseUrl, path, key]);
	if (!sessionId || !path) return undefined;
	if (!hostId || !baseUrl) return null;
	return lookup?.key === key ? lookup.url : undefined;
}

/** How long before a cloud render's access path expires it is asked for again. */
const CLOUD_RENDER_ACCESS_MARGIN_MS = 2 * 60_000;
/** How often a mounted row checks, by the wall clock, whether its path needs renewing. */
const CLOUD_RENDER_RENEW_CHECK_MS = 30_000;
/** A path closer than this to expiring is not framed first: the page might not load in time. */
const CLOUD_RENDER_MIN_LIFE_MS = 10_000;
/** How long the control plane grants an access path for. */
const CLOUD_RENDER_ACCESS_TTL_MS = 10 * 60_000;

/** A granted access path, and when it expires by this computer's clock. */
type CloudRenderAccess = { url: string; expiresAt: number };

/**
 * When a path granted to a request sent at sentAt expires by this computer's
 * clock. The grant's lifetime is measured against the send time, so a clock
 * that runs ahead or behind the control plane's still sees it live; a lifetime
 * no grant has (already over, or longer than granted) is taken as the TTL.
 */
function cloudRenderAccessExpiry(serverExpiresAt: string, sentAt: number): number {
	const lifetime = Date.parse(serverExpiresAt) - sentAt;
	return sentAt + (lifetime > 0 && lifetime <= CLOUD_RENDER_ACCESS_TTL_MS ? lifetime : CLOUD_RENDER_ACCESS_TTL_MS);
}

/** How long a cloud render's access path is used before it is asked for again. */
function cloudRenderAccessFreshFor(access: CloudRenderAccess | undefined, now = Date.now()): number {
	return access ? Math.max(0, access.expiresAt - now - CLOUD_RENDER_ACCESS_MARGIN_MS) : 0;
}

/**
 * A cloud session's render on its control plane, through a short-lived path
 * that names only this page (createSessionRenderAccess), so a frame needs no
 * bearer header and a page that reads its own URL learns nothing it could
 * not already read. While the row is mounted the path is renewed before it
 * expires, checked by the wall clock (a sleeping computer's timers stop, its
 * clock does not) every half minute and whenever the window comes back, and
 * on demand (fresh) when it has gone stale, so Expand, Open, Save and View
 * source never use a dead one.
 */
function useCloudRenderUrl(path: string): CloudRenderUrl {
	const target = cloudRenderTarget(path);
	const { client, ready, loading, baseUrl, userId } = useCloudCp(target !== undefined, { bindAccount: true });
	const queryClient = useQueryClient();
	const queryKey = ["cloud-render-access", baseUrl, userId, target?.orgId, target?.sessionId, target?.renderId];
	const queryFn = async ({ signal }: { signal?: AbortSignal }): Promise<CloudRenderAccess> => {
		const sentAt = Date.now();
		const access = await client.createSessionRenderAccess(target!.orgId, target!.sessionId, target!.renderId, { signal });
		return { url: `${baseUrl.replace(/\/+$/, "")}${access.url}`, expiresAt: cloudRenderAccessExpiry(access.expiresAt, sentAt) };
	};
	const staleTime = (current: { state: { data?: CloudRenderAccess } }) => cloudRenderAccessFreshFor(current.state.data);
	const query = useQuery<CloudRenderAccess>({
		queryKey,
		enabled: target !== undefined && ready,
		// A frame mounted later gets a path that has not expired.
		staleTime,
		// Renewal is the effect below's, by the wall clock; a loaded frame keeps
		// the page it loaded whatever these would fetch.
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		retry: 1,
		queryFn,
	});
	const { refetch } = query;
	const hasAccess = query.data !== undefined;
	useEffect(() => {
		if (!hasAccess) return;
		const renewIfStale = () => {
			const state = queryClient.getQueryState<CloudRenderAccess>(queryKey);
			if (state?.fetchStatus === "idle" && cloudRenderAccessFreshFor(state.data) === 0) void refetch();
		};
		const onVisible = () => {
			if (document.visibilityState === "visible") renewIfStale();
		};
		const timer = setInterval(renewIfStale, CLOUD_RENDER_RENEW_CHECK_MS);
		window.addEventListener("focus", renewIfStale);
		window.addEventListener("online", renewIfStale);
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			window.removeEventListener("focus", renewIfStale);
			window.removeEventListener("online", renewIfStale);
			document.removeEventListener("visibilitychange", onVisible);
		};
		// queryKey is rebuilt each render; these name it.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [hasAccess, refetch, queryClient, baseUrl, userId, target?.orgId, target?.sessionId, target?.renderId]);
	const fresh = async (): Promise<string> => (await queryClient.fetchQuery({ queryKey, queryFn, staleTime })).url;
	// A path a remounted row finds in the cache may have expired: it is not
	// framed first, and the stale query asks for a new one on mount. A row
	// already showing its page keeps it (RenderFrameView).
	const usable = query.data && query.data.expiresAt - Date.now() > CLOUD_RENDER_MIN_LIFE_MS ? query.data : undefined;
	const state: CloudRenderUrl["state"] = usable
		? "ready"
		: !target || (!ready && !loading)
			? "signedOut"
			: query.isError
				? "error"
				: "loading";
	return { scope: JSON.stringify(queryKey), url: usable?.url, state, fresh, retry: () => void query.refetch() };
}

/**
 * A cloud render's framed URL once it is known, and its state: loading,
 * ready, signed out of Cloud, or refused. fresh resolves to a URL that has
 * not expired, for an action taken now.
 */
type CloudRenderUrl = {
	scope: string;
	url?: string;
	state: "loading" | "ready" | "signedOut" | "error";
	fresh: () => Promise<string>;
	retry: () => void;
};

/** The served page, bootstrap included, so the saved file renders on its own. */
async function saveRender(pageUrl: string, fileName: string, fetcher?: RenderFetch) {
	const url = URL.createObjectURL(await (await fetchRender(pageUrl, undefined, fetcher)).blob());
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Keeps the page as a session artifact; resolves to the saved file's name. */
async function saveRenderAsArtifact(queryClient: QueryClient, render: RenderRef): Promise<string> {
	// readRenderRef only accepts /api/v1/sessions/{sessionId}/renders/{renderId}.
	const sessionId = decodeURIComponent(render.path.split("/")[4] ?? "");
	const { data, error } = await apiClient.POST("/api/v1/sessions/{sessionId}/renders/{renderId}/artifact", {
		params: { path: { sessionId, renderId: render.id } },
		body: { title: render.title },
	});
	if (!data) throw apiErrorException(error, "save render as artifact failed");
	void refreshSessionArtifacts(queryClient, sessionId);
	return data.name;
}

/** The page's HTML as plain text. No highlighting: a page can run to 25 MiB. */
function RenderSource({ url, fetcher }: { url: string; fetcher?: RenderFetch }) {
	const { t } = useTranslation();
	// undefined while loading, null when the fetch failed.
	const [source, setSource] = useState<string | null>();
	useEffect(() => {
		const controller = new AbortController();
		fetchRender(`${url}?source=1`, controller.signal, fetcher)
			.then((response) => response.text())
			.then(setSource, () => {
				if (!controller.signal.aborted) setSource(null);
			});
		return () => controller.abort();
	}, [url, fetcher]);
	if (source === undefined) {
		return (
			<div aria-busy="true" className="flex h-20 items-center justify-center">
				<Loader2 aria-hidden="true" className="size-icon-md animate-spin text-muted-foreground" />
			</div>
		);
	}
	if (source === null) {
		return (
			<p role="alert" className="px-2 text-xs text-destructive">
				{t("chat.render.sourceError")}
			</p>
		);
	}
	return (
		<pre className="max-h-[calc(100svh-8rem)] w-full overflow-auto px-2 font-mono text-xs whitespace-pre select-text">{source}</pre>
	);
}

/**
 * A render inline in its turn and expandable to a dialog sized to the page.
 * A reported artifact is not framed in the thread: see ReportedArtifactRow.
 */
export function RenderFrame({ render }: { render: RenderRef }) {
	return cloudRenderTarget(render.path) ? <CloudRenderFrame render={render} /> : <RenderFrameView render={render} />;
}

/** A cloud session's render, framed from its control plane. */
function CloudRenderFrame({ render }: { render: RenderRef }) {
	const cloudRender = useCloudRenderUrl(render.path);
	return <RenderFrameView key={cloudRender.scope} render={render} cloudRender={cloudRender} />;
}

function RenderFrameView({ render, cloudRender }: { render: RenderRef; cloudRender?: CloudRenderUrl }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const remoteHost = useChatRemoteHost();
	const remoteUrl = useRemoteRenderUrl(cloudRender ? undefined : render.path);
	// A cloud row's latest live path. Once it has had one, it keeps showing its
	// page whatever happens to the access after (expiry, a failed renewal, a
	// sleep): the loaded page needs no path any more, and actions get a fresh one.
	const [cloudUrl, setCloudUrl] = useState<string>();
	if (cloudRender?.url && cloudRender.url !== cloudUrl) setCloudUrl(cloudRender.url);
	const cloudShown = cloudUrl !== undefined;
	const page: FramePage = {
		title: render.title, path: render.path, height: render.height, heights: render.heights, fileName: renderFileName(render.title),
		remoteUrl: (cloudRender ? cloudUrl : remoteUrl) ?? undefined,
	};
	const [expanded, setExpanded] = useState(false);
	const [wrapContent, setWrapContent] = useState(false);
	const [showSource, setShowSource] = useState(false);
	const [saving, setSaving] = useState(false);
	const [savingArtifact, setSavingArtifact] = useState(false);
	const [image, setImage] = useState<RenderImage>();
	const [imageOpen, setImageOpen] = useState(false);
	const openImage = (next: RenderImage) => {
		setImage(next);
		setImageOpen(true);
	};
	const openInBrowserPanel = useChatBrowserOpen();
	if (remoteHost && remoteUrl === null) {
		return (
			<p className="text-xs text-muted-foreground">
				{page.title} · {t("chat.render.remoteHost")}
			</p>
		);
	}

	if (cloudRender && !cloudShown && cloudRender.state === "signedOut") {
		return (
			<p className="text-xs text-muted-foreground">
				{page.title} · {t("chat.render.cloudUnavailable")}
			</p>
		);
	}
	if (cloudRender && !cloudShown && cloudRender.state === "error") {
		return (
			<p className="flex items-center gap-1 text-xs text-muted-foreground">
				<span className="min-w-0 truncate">
					{page.title} · {t("chat.render.cloudError")}
				</span>
				<Button variant="ghost" size="xs" onClick={cloudRender.retry}>
					{t("chat.render.retry")}
				</Button>
			</p>
		);
	}
	const pending = Boolean((remoteHost && !remoteUrl) || (cloudRender && !cloudShown));
	// The page's URL for an action taken now: a cloud render's is renewed if it has gone stale.
	const currentUrl = (): Promise<string> => (cloudRender ? cloudRender.fresh() : Promise.resolve(renderUrl(page)));
	const fetcher = cloudRender ? cloudCpFetch : undefined;
	const save = () => {
		setSaving(true);
		currentUrl()
			.then((url) => saveRender(url, page.fileName, fetcher))
			.catch((error: unknown) => {
				console.error("save render", error);
				useUiStore.getState().showGlobalToast(t("chat.render.saveError"), undefined, "error");
			})
			.finally(() => setSaving(false));
	};
	const saveArtifact = (target: RenderRef) => {
		setSavingArtifact(true);
		saveRenderAsArtifact(queryClient, target)
			.then((name) => useUiStore.getState().showGlobalToast(t("chat.render.savedAsArtifact", { name })))
			.catch((error: unknown) => {
				console.error("save render as artifact", error);
				useUiStore.getState().showGlobalToast(t("chat.render.saveArtifactError"), undefined, "error");
			})
			.finally(() => setSavingArtifact(false));
	};
	const wrapAction = (
		<RenderAction
			label={t("chat.render.wrapContent")}
			aria-pressed={wrapContent}
			className="aria-pressed:bg-muted"
			onClick={() => setWrapContent((current) => !current)}
		>
			<WrapText aria-hidden="true" className="size-icon-sm" />
		</RenderAction>
	);
	// The page on its own, as a tab opens it: from its render route, whose
	// sandbox CSP keeps it off the daemon (or the control plane) wherever it is
	// opened. A remote host's render opens only in its frame here.
	const opensStandalone = !remoteHost;
	const openStandalone = (open: (url: string) => void) => {
		const fragment = renderThemeFragment(readRenderTheme(), "fullscreen", wrapContent);
		currentUrl().then(
			(url) => open(`${url}${fragment}`),
			(error: unknown) => {
				console.error("open render", error);
				useUiStore.getState().showGlobalToast(t("chat.render.cloudError"), undefined, "error");
			},
		);
	};
	const browserPanelAction = openInBrowserPanel && opensStandalone ? (
		<RenderAction
			label={t("inspector.openInAOBrowser")}
			onClick={() => {
				setExpanded(false);
				openStandalone(openInBrowserPanel);
			}}
		>
			<BrowserIcon aria-hidden="true" className="size-icon-sm" />
		</RenderAction>
	) : null;
	return (
		<div className="min-w-0">
			<div className="overflow-hidden rounded-(--radius-chat-bubble) border border-border">
				{/* Give the host actions their own row so the page can use every pixel of the iframe. */}
				<div className="flex h-9 items-center gap-1 border-b border-border ps-3 pe-1">
					<span className="min-w-0 flex-1 truncate pe-1 text-xs font-medium text-foreground">{page.title}</span>
					{!pending && <>
						{wrapAction}
						{browserPanelAction}
						<RenderAction
							label={t("chat.render.expand")}
							onClick={() => {
								setShowSource(false);
								// The dialog frames the page anew, so a cloud render's from a path that has not expired.
								if (!cloudRender) {
									setExpanded(true);
									return;
								}
								cloudRender.fresh().then(
									() => setExpanded(true),
									(error: unknown) => {
										console.error("expand render", error);
										useUiStore.getState().showGlobalToast(t("chat.render.cloudError"), undefined, "error");
									},
								);
							}}
						>
							<Maximize2 className="size-icon-sm" />
						</RenderAction>
					</>}
				</div>
				<div className="relative">
					<RenderDocument pending={pending} page={page} displayMode="inline" wrapContent={wrapContent} onOpenImage={openImage} keepLoadedSrc={cloudRender !== undefined} />
				</div>
			</div>
			<Dialog open={expanded} onOpenChange={setExpanded}>
				<DialogContent
					aria-describedby={undefined}
					// A reading column wide and as tall as the page, up to the window, in the
					// standard dialog frame.
					className="w-[min(64rem,calc(100vw-4rem))] max-w-none gap-2 p-2"
					// Focus the dialog, not its first action: a focused action opens its tooltip.
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						(event.currentTarget as HTMLElement).focus();
					}}
				>
					{/* pe-9 keeps the actions clear of the dialog's own close button. */}
					<div className="flex h-8 shrink-0 items-center gap-1 ps-2 pe-9">
						<DialogTitle className="min-w-0 flex-1 truncate text-subtitle">{page.title}</DialogTitle>
						{wrapAction}
						<RenderAction
							label={t("chat.render.viewSource")}
							disabled={pending}
							aria-pressed={showSource}
							className="aria-pressed:bg-muted"
							onClick={() => setShowSource((current) => !current)}
						>
							<Code2 className="size-icon-sm" />
						</RenderAction>
						<RenderAction
							label={t("chat.render.save")}
							disabled={pending || saving}
							onClick={save}
						>
							<Download className="size-icon-sm" />
						</RenderAction>
						{!remoteHost && !cloudRender ? (
							<RenderAction label={t("chat.render.saveAsArtifact")} disabled={savingArtifact} onClick={() => saveArtifact(render)}>
								<FilePlus className="size-icon-sm" />
							</RenderAction>
						) : null}
						{browserPanelAction}
						{opensStandalone ? (
							<RenderAction
								label={t("chat.render.openInBrowser")}
								onClick={() => openStandalone((url) => window.open(url, "_blank", "noopener,noreferrer"))}
							>
								<ExternalLink className="size-icon-sm" />
							</RenderAction>
						) : null}
					</div>
					<span role="status" className="sr-only">{pending ? t("common.loading") : null}</span>
					{!expanded ? null : pending ? (
						<Loader2 aria-hidden="true" className="mx-auto size-icon-lg motion-safe:animate-spin" />
					) : showSource ? (
						<RenderSource url={renderUrl(page)} fetcher={fetcher} />
					) : (
						<RenderDocument page={page} displayMode="fullscreen" wrapContent={wrapContent} onOpenImage={openImage} className="max-h-[calc(100svh-8rem)]" keepLoadedSrc={cloudRender !== undefined} />
					)}
				</DialogContent>
			</Dialog>
			{image ? <ChatImageDialog open={imageOpen} onOpenChange={setImageOpen} url={image.src} label={image.alt} /> : null}
		</div>
	);
}

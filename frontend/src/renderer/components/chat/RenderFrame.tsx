import { apiErrorException } from "../../lib/api-error-exception";
import { Code2, Download, FilePlus, Loader2, Maximize2, WrapText } from "@/components/app-icons";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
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
import { CHAT_RENDER_FRAME, PACKAGED_CHAT_RENDER_FRAME } from "../../../shared/agent-page-url";
import { Button, type ButtonProps } from "../ui/button";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { ChatImageDialog } from "./ChatImage";
import { useChatAttachmentSource } from "./chat-image-source";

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
	html?: string;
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
}: {
	page: FramePage;
	displayMode: RenderDisplayMode;
	wrapContent: boolean;
	onOpenImage: (image: RenderImage) => void;
	className?: string;
}) {
	const theme = useRenderTheme();
	const frameRef = useRef<HTMLIFrameElement>(null);
	const delivered = useRef(false);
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
	const frameUrl = page.html === undefined ? `${baseUrl}${page.path}`
		: window.location.protocol === "app:" ? PACKAGED_CHAT_RENDER_FRAME : CHAT_RENDER_FRAME;
	const src = useMemo(
		() => frameUrl + renderThemeFragment(themeRef.current, displayMode, wrapContentRef.current),
		[frameUrl, displayMode],
	);
	const [contentHeight, setContentHeight] = useState<number>();
	// The frame's width picks its measured first height; read before the first
	// paint, so the frame opens at that height rather than the agent's.
	const [width, setWidth] = useState<number>();
	const { heights } = page;
	useLayoutEffect(() => {
		const frame = frameRef.current;
		if (!frame || !heights) return;
		setWidth(frame.getBoundingClientRect().width);
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setWidth(entry.contentRect.width);
		});
		observer.observe(frame);
		return () => observer.disconnect();
	}, [heights]);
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
			if (page.html !== undefined && !delivered.current && event.data === "ao/render-ready" && event.origin === "null" && event.ports[0]) {
				delivered.current = true;
				event.ports[0].postMessage({ html: page.html, offline: page.path.includes("/renders/offline-") });
				event.ports[0].close();
				return;
			}
			const height = readRenderContentHeight(event.data);
			if (height !== undefined) {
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
	}, [page.html, page.path]);
	return (
		<iframe
			ref={frameRef}
			src={src}
			referrerPolicy="no-referrer"
			title={page.title}
			allow="clipboard-write *"
			sandbox="allow-scripts allow-forms"
			onLoad={postTheme}
			className={cn("block w-full border-0", className)}
			style={{ height: clampRenderHeight(contentHeight ?? (heights && width ? measuredRenderHeight(heights, width) : page.height)) }}
		/>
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

async function fetchRender(url: string, signal?: AbortSignal, account?: string): Promise<Response> {
	const response = account ? await cloudCpFetch(url, { signal }, account) : await fetch(url, { signal });
	if (!response.ok) throw new Error(`render HTTP ${response.status}`);
	return response;
}

async function saveRender(page: FramePage) {
	const blob = page.html === undefined
		? await (await fetchRender(`${getApiBaseUrl()}${page.path}`)).blob()
		: new Blob([page.html], { type: "text/html;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = page.fileName;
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
function RenderSource({ url, account }: { url: string; account?: string }) {
	const { t } = useTranslation();
	// undefined while loading, null when the fetch failed.
	const [source, setSource] = useState<string | null>();
	useEffect(() => {
		const controller = new AbortController();
		fetchRender(`${url}?source=1`, controller.signal, account)
			.then((response) => response.text())
			.then(setSource, () => {
				if (!controller.signal.aborted) setSource(null);
			});
		return () => controller.abort();
	}, [url, account]);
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
	const source = useChatAttachmentSource();
	const target = cloudRenderTarget(render.path);
	if (source?.cloud?.orgId && !source.remoteHost) {
		if (!target || source.cloud.orgId !== target.orgId || source.sessionId !== target.sessionId || target.renderId !== render.id) return null;
		return <CloudRenderFrame render={render} />;
	}
	if (target) return null;
	if (source?.remoteHost) {
		if (render.path !== `/api/v1/sessions/${encodeURIComponent(source.sessionId)}/renders/${render.id}` ||
			!/^[-a-zA-Z0-9_]{1,200}$/.test(render.id) || render.id === "check") return null;
		const url = source.baseUrl && `${source.baseUrl}${render.path}`;
		return <PrivateRenderFrame key={url} render={render} url={url} />;
	}
	return <RenderFrameView render={render} />;
}

function CloudRenderFrame({ render }: { render: RenderRef }) {
	const { ready, loading, baseUrl, userId } = useCloudCp();
	const url = ready && userId ? `${baseUrl.replace(/\/+$/, "")}${render.path}` : undefined;
	return <PrivateRenderFrame key={JSON.stringify([url, userId])} render={render} url={url} account={userId} loading={loading} />;
}

function PrivateRenderFrame({ render, url, account, loading }: {
	render: RenderRef; url?: string; account?: string; loading?: boolean;
}) {
	const { t } = useTranslation();
	const [html, setHtml] = useState<string | null>();
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		if (!url) return;
		const controller = new AbortController();
		fetchRender(url, controller.signal, account)
			.then((response) => response.text())
			.then((text) => { if (!controller.signal.aborted) setHtml(text); }, () => {
				if (!controller.signal.aborted) setHtml(null);
			});
		return () => controller.abort();
	}, [url, account, attempt]);
	if (!url && !loading) {
		return <p className="text-xs text-muted-foreground">{render.title} · {t(account === undefined ? "chat.render.remoteHost" : "chat.render.cloudUnavailable")}</p>;
	}
	if (html === null) {
		return (
			<p className="flex items-center gap-1 text-xs text-muted-foreground">
				<span className="min-w-0 truncate">
					{render.title} · {t(account === undefined ? "chat.render.remoteHost" : "chat.render.cloudError")}
				</span>
				<Button variant="ghost" size="xs" onClick={() => { setHtml(undefined); setAttempt((n) => n + 1); }}>
					{t("chat.render.retry")}
				</Button>
			</p>
		);
	}
	if (!url || html === undefined) return <div aria-busy="true" style={{ height: clampRenderHeight(render.height) }} />;
	return <RenderFrameView render={render} html={html} sourceUrl={url} account={account} />;
}

function RenderFrameView({ render, html, sourceUrl, account }: {
	render: RenderRef; html?: string; sourceUrl?: string; account?: string;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const page: FramePage = { ...render, fileName: renderFileName(render.title), html };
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
	const save = () => {
		setSaving(true);
		saveRender(page)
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
	return (
		<div className="min-w-0">
			<div className="overflow-hidden rounded-(--radius-chat-bubble) border border-border">
				{/* Give the host actions their own row so the page can use every pixel of the iframe. */}
				<div className="flex h-9 items-center gap-1 border-b border-border ps-3 pe-1">
					<span className="min-w-0 flex-1 truncate pe-1 text-xs font-medium text-foreground">{page.title}</span>
					{wrapAction}
					<RenderAction
						label={t("chat.render.expand")}
						onClick={() => {
							setShowSource(false);
							setExpanded(true);
						}}
					>
						<Maximize2 className="size-icon-sm" />
					</RenderAction>
				</div>
				<RenderDocument page={page} displayMode="inline" wrapContent={wrapContent} onOpenImage={openImage} />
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
							aria-pressed={showSource}
							className="aria-pressed:bg-muted"
							onClick={() => setShowSource((current) => !current)}
						>
							<Code2 className="size-icon-sm" />
						</RenderAction>
						<RenderAction
							label={t("chat.render.save")}
							disabled={saving}
							onClick={save}
						>
							<Download className="size-icon-sm" />
						</RenderAction>
						{html === undefined ? (
							<RenderAction label={t("chat.render.saveAsArtifact")} disabled={savingArtifact} onClick={() => saveArtifact(render)}>
								<FilePlus className="size-icon-sm" />
							</RenderAction>
						) : null}
					</div>
					{!expanded ? null : showSource ? (
						<RenderSource url={sourceUrl ?? `${getApiBaseUrl()}${page.path}`} account={account} />
					) : (
						<RenderDocument page={page} displayMode="fullscreen" wrapContent={wrapContent} onOpenImage={openImage} className="max-h-[calc(100svh-8rem)]" />
					)}
				</DialogContent>
			</Dialog>
			{image ? <ChatImageDialog open={imageOpen} onOpenChange={setImageOpen} url={image.src} label={image.alt} /> : null}
		</div>
	);
}

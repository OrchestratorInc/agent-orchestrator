import { BrowserIcon } from "./icons";
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { measureFaviconTone, type FaviconTone } from "../lib/favicon-tone";
import { cn } from "../lib/utils";
import { useResolvedTheme } from "../stores/ui-store";
import { openLinkInSystemBrowser } from "../lib/external-link-policy";
import type { LinkPreview } from "../hooks/useLinkPreview";
import { PreviewCard, PreviewCardContent, PreviewCardDescription, PreviewCardPicture } from "./PreviewCard";
import { Skeleton } from "./ui/skeleton";

function parseLink(url: string): { domain: string; path: string } {
	try {
		const parsed = new URL(url);
		const path = `${parsed.pathname}${parsed.search}`;
		return { domain: parsed.hostname.replace(/^www\./, ""), path: path === "/" ? "" : path };
	} catch {
		return { domain: url, path: "" };
	}
}

function linkDomain(url: string): string {
	return parseLink(url).domain;
}

/** The page's own picture, in the 1200 by 630 shape pages are asked to provide. */
function PreviewImage({ src }: { src: string }) {
	const [failed, setFailed] = useState(false);
	if (failed) return null;
	return (
		<PreviewCardPicture className="aspect-40/21">
			<img src={src} alt="" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="size-full object-cover" />
		</PreviewCardPicture>
	);
}

const FAVICON_TONE_CLASS: Record<FaviconTone, string> = {
	// A one-colour glyph drawn for the opposite theme is inverted to match this one.
	dark: "dark:invert",
	light: "invert dark:invert-0",
	fixed: "",
	// Unreadable pixels: most favicons are drawn for a light tab, so give them one in dark themes.
	unknown: "dark:bg-white/90",
};

/** How long a link's icon may take before the plain globe stands in for good. */
const FAVICON_TIMEOUT_MS = 4_000;

/** The neutral mark for a link, shimmering while its site icon is on the way. */
function GlobeMark({ className, loading }: { className: string; loading?: boolean }) {
	return <BrowserIcon aria-hidden="true" className={cn(className, loading && "link-favicon-shimmer")} />;
}

/**
 * How each icon settled this run: its tone once loaded, or "failed". A link
 * shown again (leaving a session and coming back) draws its settled state on
 * the first frame instead of loading and measuring it all over again.
 */
const settledFavicons = new Map<string, FaviconTone | "failed">();
const MAX_SETTLED_FAVICONS = 500;

/** For tests: forget every settled icon. */
export function forgetSettledFavicons() {
	settledFavicons.clear();
}

function settleFavicon(src: string, result: FaviconTone | "failed") {
	settledFavicons.delete(src);
	settledFavicons.set(src, result);
	if (settledFavicons.size > MAX_SETTLED_FAVICONS) settledFavicons.delete(settledFavicons.keys().next().value as string);
}

function PreviewFavicon({ src, className, fallback }: { src: string; className: string; fallback?: ReactNode }) {
	const settled = settledFavicons.get(src);
	// Pixels are only readable from a CORS load, which hosts without CORS headers
	// reject, so the second attempt loads the icon plainly and leaves it unmeasured.
	// An icon already known to need that starts there, from the same cached load.
	const [corsFailed, setCorsFailed] = useState(settled === "unknown");
	const [failed, setFailed] = useState(settled === "failed");
	// Unset until the icon has loaded; the shimmering globe holds its place until then.
	const [tone, setTone] = useState<FaviconTone | undefined>(settled === "failed" ? undefined : settled);
	// Each source gets its own window to shimmer, so switching to a theme's other
	// icon later is not cut off by the first one's. The window only stills the
	// globe: the image stays mounted, so a slow icon still replaces it in place.
	const [expired, setExpired] = useState(false);
	useEffect(() => {
		if (tone || failed) return;
		const timer = window.setTimeout(() => setExpired(true), FAVICON_TIMEOUT_MS);
		return () => window.clearTimeout(timer);
	}, [failed, tone]);
	if (failed) return fallback ?? <GlobeMark className={className} />;
	return (
		<>
			{tone ? null : fallback ?? <GlobeMark className={className} loading={!expired} />}
			<img
				key={corsFailed ? "plain" : "cors"}
				src={src}
				alt=""
				aria-hidden="true"
				referrerPolicy="no-referrer"
				crossOrigin={corsFailed ? undefined : "anonymous"}
				onLoad={(event) => {
					const measured = corsFailed ? "unknown" : measureFaviconTone(event.currentTarget);
					settleFavicon(src, measured);
					setTone(measured);
				}}
				onError={() => {
					if (!corsFailed) setCorsFailed(true);
					else {
						settleFavicon(src, "failed");
						setFailed(true);
					}
				}}
				className={cn(className, "rounded-xs", tone ? FAVICON_TONE_CLASS[tone] : "hidden")}
			/>
		</>
	);
}

/**
 * A site's favicon for the app's color scheme (the page's dark icon in a dark
 * theme, when it names one). The globe shimmers while the icon is on its way
 * (`pending`, then the image loading) and stays, still, once there is none, it
 * fails, or FAVICON_TIMEOUT_MS passes for the lookup or the image. An icon
 * that arrives after that still replaces the still globe. Both fill
 * the same box, so nothing around it moves when it settles.
 */
export function LinkFavicon({ faviconUrl, faviconDarkUrl, pending = false, className = "size-icon-sm shrink-0", fallback }: {
	faviconUrl?: string;
	faviconDarkUrl?: string;
	/** The icon's address is still being looked up. */
	pending?: boolean;
	className?: string;
	/** Stands in for the globe while there is no icon to show. */
	fallback?: ReactNode;
}) {
	const src = (useResolvedTheme() === "dark" && faviconDarkUrl) || faviconUrl;
	// Only the lookup's shimmer is timed here: an address that arrives after it
	// stops still shows its icon. Once there is one, the image times itself.
	const hasSrc = Boolean(src);
	const [lookupExpired, setLookupExpired] = useState(false);
	useEffect(() => {
		if (hasSrc) return;
		const timer = window.setTimeout(() => setLookupExpired(true), FAVICON_TIMEOUT_MS);
		return () => window.clearTimeout(timer);
	}, [hasSrc]);
	return src
		? <PreviewFavicon key={src} src={src} className={className} fallback={fallback} />
		: fallback ?? <GlobeMark className={className} loading={!src && pending && !lookupExpired} />;
}

type OpenLinkProps = {
	href: string;
	onClick: (event: React.MouseEvent<HTMLAnchorElement>) => void;
};

function openLinkProps(url: string, onBrowserOpen?: (url: string) => void): OpenLinkProps {
	return {
		href: url,
		onClick: (event) => {
			event.preventDefault();
			if (onBrowserOpen && !event.ctrlKey && !event.metaKey && !event.altKey) onBrowserOpen(url);
			else void openLinkInSystemBrowser(url);
		},
	};
}

const LINK_CLASS = "hover:underline focus-visible:underline";

export function LinkPreviewCardLoading({ url }: { url: string }) {
	const { t } = useTranslation();
	return (
		<PreviewCard
			data-testid="link-preview-loading"
			role="status"
			aria-label={t("session.statusChecking")}
			icon={<LinkFavicon pending className="" />}
			title={linkDomain(url)}
		>
			<Skeleton className="-mt-1 h-2.5 w-4/5" />
		</PreviewCard>
	);
}

/** Where the link goes, for when the page offers nothing to preview. */
export function LinkPreviewFallback({ url, preview, onBrowserOpen }: {
	url: string;
	preview?: LinkPreview;
	onBrowserOpen?: (url: string) => void;
}) {
	const { t } = useTranslation();
	const { domain, path } = parseLink(preview?.url || url);
	return (
		<PreviewCard
			data-testid="link-preview-fallback"
			icon={<LinkFavicon faviconUrl={preview?.faviconUrl} faviconDarkUrl={preview?.faviconDarkUrl} className="" />}
			title={<a {...openLinkProps(url, onBrowserOpen)} className={LINK_CLASS}>{domain}</a>}
			meta={<span role="status">{t("artifactLink.noPreview")}</span>}
		>
			{path ? <p className="ink-trim truncate font-mono text-caption text-muted-foreground">{path}</p> : null}
		</PreviewCard>
	);
}

export function LinkPreviewCard({ url, preview, onBrowserOpen }: {
	url: string;
	preview: LinkPreview;
	onBrowserOpen?: (url: string) => void;
}) {
	const linkProps = openLinkProps(url, onBrowserOpen);
	if (!preview.title && !preview.description) return <LinkPreviewFallback url={url} preview={preview} onBrowserOpen={onBrowserOpen} />;
	const domain = linkDomain(preview.url || url);
	return (
		<PreviewCard
			data-testid="link-preview-card"
			picture={preview.imageUrl ? <PreviewImage key={preview.imageUrl} src={preview.imageUrl} /> : null}
			icon={<LinkFavicon faviconUrl={preview.faviconUrl} faviconDarkUrl={preview.faviconDarkUrl} className="" />}
			title={<a {...linkProps} className={LINK_CLASS}>{preview.title || domain}</a>}
			meta={preview.title ? <a {...linkProps} className={LINK_CLASS}>{domain}</a> : null}
		>
			{preview.description ? <PreviewCardDescription>{preview.description}</PreviewCardDescription> : null}
		</PreviewCard>
	);
}

/** The hover overlay for a web link: settles into content or the compact fallback. */
export function LinkPreviewHoverCard({ url, query, onBrowserOpen, ...contentProps }: Omit<ComponentProps<typeof PreviewCardContent>, "children"> & {
	url: string;
	query: { data?: LinkPreview; isPending: boolean };
	onBrowserOpen?: (url: string) => void;
}) {
	return (
		<PreviewCardContent {...contentProps}>
			{query.data ? (
				<LinkPreviewCard url={url} preview={query.data} onBrowserOpen={onBrowserOpen} />
			) : query.isPending ? (
				<LinkPreviewCardLoading url={url} />
			) : (
				<LinkPreviewFallback url={url} onBrowserOpen={onBrowserOpen} />
			)}
		</PreviewCardContent>
	);
}

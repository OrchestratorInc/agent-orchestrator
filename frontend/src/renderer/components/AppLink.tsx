import { BrowserIcon } from "./icons";
import { use, createContext, useContext, useEffect, useImperativeHandle, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Copy, ExternalLink, FileText, } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import { isSystemBrowserLink, isWebLink, openLinkInSystemBrowser } from "../lib/external-link-policy";
import { useCloudPullRequestSessions } from "../hooks/useCloudSessionDiscovery";
import { useLinkPreview } from "../hooks/useLinkPreview";
import { ChatPROwners } from "../hooks/usePullRequestPreview";
import { canonicalPRUrl } from "../lib/pr-display";
import { observeLinkForPreload } from "../lib/link-preload";
import { LinkPreviewHoverCard } from "./LinkPreviewCard";
import {
	ContextMenu,
	ContextMenuTrigger,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
} from "./ui/context-menu";
import { ChatPathMenuContext, ChatPathMenuItems } from "./ChatPathMenu";
import { HoverCard, HoverCardTrigger } from "./ui/hover-card";

export const AppBrowserLinkContext = createContext<((url: string) => void) | undefined>(undefined);

/** Reads a pull request's Cloud sessions while the pointer rests on its link, so its card opens on them. */
function PullRequestSessionsPreload({ url }: { url: string }) {
	useCloudPullRequestSessions(url, NO_WORKSPACES);
	return null;
}

const NO_WORKSPACES: [] = [];

/** Shared web-link behavior; native fragments and special schemes retain their handlers. */
export function AppLink({ href, onClick, onAuxClick, onBrowserOpen, inAppLink, systemBrowser, inAppOnly, filePath, menuPath, onFileOpen, hoverPreview, noHoverPreview, ref, ...props }: ComponentProps<"a"> & {
	onBrowserOpen?: (url: string) => void;
	inAppLink?: (url: string) => boolean;
	/**
	 * Open every activation (click, modifier click, Enter, middle click, and the
	 * hover card's links) in the OS browser and never in the Orchestrator
	 * Browser. Schemes other than http(s) and mailto open nothing.
	 */
	systemBrowser?: boolean;
	inAppOnly?: boolean;
	filePath?: string;
	/** A displayed filesystem path whose click navigates elsewhere, such as an artifact link. */
	menuPath?: string;
	onFileOpen?: (path: string) => void;
	hoverPreview?: (open: boolean) => ReactNode;
	/** For links in a dense list, where a preview card would cover the rows around it. */
	noHoverPreview?: boolean;
}) {
	const { t } = useTranslation();
	const sessionBrowserOpen = useContext(AppBrowserLinkContext);
	const pathMenuContext = useContext(ChatPathMenuContext);
	const contextPath = menuPath ?? filePath;
	const openBrowser = systemBrowser ? undefined : onBrowserOpen ?? sessionBrowserOpen;
	const webLink = !!href && isWebLink(href);
	const browserLink = !systemBrowser && !!href && (inAppLink?.(href) ?? webLink);
	const showBrowserAction = browserLink && !(contextPath && pathMenuContext);
	const hasHoverPreview = !noHoverPreview && (webLink || Boolean(hoverPreview));
	const [previewOpen, setPreviewOpen] = useState(false);
	// A link with its own card (a session, an artifact, a pull request) never
	// asks for the page's Open Graph preview.
	const previewQuery = useLinkPreview(href ?? "", previewOpen && webLink && !hoverPreview);
	const anchorRef = useRef<HTMLAnchorElement>(null);
	useImperativeHandle(ref, () => anchorRef.current as HTMLAnchorElement);
	// Gaining or losing a card remounts the anchor, so that re-runs this too.
	const prUrl = hoverPreview && href ? canonicalPRUrl(href) : undefined;
	const owners = prUrl ? use(ChatPROwners) : undefined;
	const tracked = Boolean(prUrl && owners?.findPR(prUrl));
	const [resting, setResting] = useState(false);
	useEffect(() => (hasHoverPreview && !tracked ? observeLinkForPreload(anchorRef.current, href, Boolean(prUrl)) : undefined), [hasHoverPreview, href, prUrl, tracked]);
	const anchor = (
		<a
			{...props}
			ref={anchorRef}
			href={href}
			onClick={(event) => {
				onClick?.(event);
				if (event.defaultPrevented || !href) return;
				if (systemBrowser) {
					event.preventDefault();
					if (isSystemBrowserLink(href)) void openLinkInSystemBrowser(href);
					return;
				}
				if (!browserLink) return;
				event.preventDefault();
				if (openBrowser && (inAppOnly || !webLink || (!event.ctrlKey && !event.metaKey && !event.altKey))) openBrowser(href);
				else if (!inAppOnly) void openLinkInSystemBrowser(href);
			}}
			onAuxClick={(event) => {
				onAuxClick?.(event);
				// Middle click would otherwise open a window the shell routes on its own.
				if ((!systemBrowser && !inAppOnly) || event.button !== 1 || event.defaultPrevented || !href) return;
				event.preventDefault();
				if (inAppOnly) openBrowser?.(href);
				else if (isSystemBrowserLink(href)) void openLinkInSystemBrowser(href);
			}}
		/>
	);
	if (!href || href.startsWith("#") || (href.startsWith("/") && !browserLink && !filePath)) return anchor;
	const trigger = hasHoverPreview ? (
		<ContextMenuTrigger asChild>
			<HoverCardTrigger
				asChild
				onPointerEnter={() => setResting(true)}
				onPointerLeave={() => setResting(false)}
				onBlur={() => setResting(false)}
				onFocus={(event) => {
					// Keyboard focus opens the preview. Focus returning to a clicked
					// link, as when the window regains focus, must not.
					if (!event.currentTarget.matches(":focus-visible")) event.preventDefault();
					else setResting(true);
				}}
			>
				{anchor}
			</HoverCardTrigger>
		</ContextMenuTrigger>
	) : (
		<ContextMenuTrigger asChild>{anchor}</ContextMenuTrigger>
	);
	const menu = (
		<ContextMenu>
			{trigger}
			<ContextMenuContent className="min-w-52">
				{showBrowserAction && (
					<ContextMenuItem disabled={!openBrowser} onSelect={() => openBrowser?.(href)}>
						<BrowserIcon aria-hidden="true" />
						{t("link.openInAOBrowser")}
					</ContextMenuItem>
				)}
				{filePath && onFileOpen && (
					<ContextMenuItem onSelect={() => onFileOpen(filePath)}>
						<FileText aria-hidden="true" />
						{t("link.openInAO")}
					</ContextMenuItem>
				)}
				{webLink && !inAppOnly && (
					<ContextMenuItem onSelect={() => void openLinkInSystemBrowser(href)}>
						<ExternalLink aria-hidden="true" />
						{t("link.openInExternalBrowser")}
					</ContextMenuItem>
				)}
				{(showBrowserAction || (filePath && onFileOpen)) && <ContextMenuSeparator />}
				{contextPath && pathMenuContext ? <ChatPathMenuItems path={contextPath} /> : (
					<ContextMenuItem onSelect={() => void aoBridge.clipboard.writeText(href)}>
						<Copy aria-hidden="true" />
						{t("link.copy")}
					</ContextMenuItem>
				)}
			</ContextMenuContent>
		</ContextMenu>
	);
	if (!hasHoverPreview) return menu;
	return (
		<HoverCard onOpenChange={setPreviewOpen}>
			{menu}
			{resting && owners && prUrl ? <PullRequestSessionsPreload url={prUrl} /> : null}
			{previewOpen && webLink && !hoverPreview && <LinkPreviewHoverCard url={href} query={previewQuery} onBrowserOpen={openBrowser} />}
			{previewOpen && hoverPreview?.(previewOpen)}
		</HoverCard>
	);
}

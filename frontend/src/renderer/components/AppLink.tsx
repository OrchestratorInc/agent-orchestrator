import { BrowserIcon } from "./icons";
import { use, createContext, useContext, useEffect, useImperativeHandle, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Copy, ExternalLink, FileText, } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import { isSystemBrowserLink, isWebLink, openLinkInSystemBrowser } from "../lib/external-link-policy";
import { useLinkPreview } from "../hooks/useLinkPreview";
import { ChatPROwners } from "../hooks/usePullRequestPreview";
import { canonicalPRUrl } from "../lib/pr-display";
import { readPullRequestLink } from "../lib/pull-request-link";
import { PullRequestContextMenu } from "./PullRequestContextMenu";
import { usePointerRest } from "../hooks/usePointerRest";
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

/** Shared web-link behavior; native fragments and special schemes retain their handlers. */
export function AppLink({ href, onClick, onAuxClick, onBrowserOpen, inAppLink, systemBrowser, inAppOnly, webAddress, filePath, menuPath, onFileOpen, hoverPreview, onHoverIntent, noHoverPreview, ref, ...props }: ComponentProps<"a"> & {
	onBrowserOpen?: (url: string) => void;
	inAppLink?: (url: string) => boolean;
	/**
	 * Open every activation (click, modifier click, Enter, middle click, and the
	 * hover card's links) in the OS browser and never in the Orchestrator
	 * Browser. Schemes other than http(s) and mailto open nothing.
	 */
	systemBrowser?: boolean;
	inAppOnly?: boolean;
	/** For a link that is not a web page itself: renders the menu's external browser item with the page's address, when it has one. */
	webAddress?: (item: (url: string) => ReactNode) => ReactNode;
	filePath?: string;
	/** A displayed filesystem path whose click navigates elsewhere, such as an artifact link. */
	menuPath?: string;
	onFileOpen?: (path: string) => void;
	hoverPreview?: (open: boolean) => ReactNode;
	/** The pointer has rested on the link: read what its own card shows, before it opens. */
	onHoverIntent?: () => void;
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
	const [resting, setResting] = useState(false);
	const rest = usePointerRest();
	const previewQuery = useLinkPreview(href ?? "", (previewOpen || resting) && webLink && !hoverPreview);
	const anchorRef = useRef<HTMLAnchorElement>(null);
	useImperativeHandle(ref, () => anchorRef.current as HTMLAnchorElement);
	// Gaining or losing a card remounts the anchor, so that re-runs this too.
	const prUrl = hoverPreview && href ? canonicalPRUrl(href) : undefined;
	const owners = use(ChatPROwners);
	const tracked = Boolean(prUrl && owners?.findPR(prUrl));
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
		<HoverCardTrigger
			asChild
			onPointerEnter={() => rest.start(() => {
				setResting(true);
				onHoverIntent?.();
			})}
			onPointerLeave={() => {
				rest.stop();
				setResting(false);
			}}
			onFocus={(event) => {
				// Keyboard focus opens the preview. Focus returning to a clicked
				// link, as when the window regains focus, must not.
				if (!event.currentTarget.matches(":focus-visible")) event.preventDefault();
			}}
		>
			{anchor}
		</HoverCardTrigger>
	) : anchor;
	const externalBrowserItem = (url: string) => (
		<ContextMenuItem onSelect={() => void openLinkInSystemBrowser(url)}>
			<ExternalLink aria-hidden="true" />
			{t("link.openInExternalBrowser")}
		</ContextMenuItem>
	);
	const pullRequest = readPullRequestLink(href);
	const menu = pullRequest ? (
		<PullRequestContextMenu copyUrl={href} hostId={owners?.hostId} onOpen={() => anchorRef.current?.click()} sessionId={owners?.sessionId} url={pullRequest.url}>
			{trigger}
		</PullRequestContextMenu>
	) : (
		<ContextMenu>
			<ContextMenuTrigger asChild>{trigger}</ContextMenuTrigger>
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
				{webLink ? !inAppOnly && externalBrowserItem(href) : webAddress?.(externalBrowserItem)}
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
			{previewOpen && webLink && !hoverPreview && <LinkPreviewHoverCard url={href} query={previewQuery} onBrowserOpen={openBrowser} />}
			{previewOpen && hoverPreview?.(previewOpen)}
		</HoverCard>
	);
}

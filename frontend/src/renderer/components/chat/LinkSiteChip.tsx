/**
 * A web link as a chip: its site's icon, then its site's name (`anthropic.com`,
 * `localhost:3000`), or GitHub's mark and `repo#N` for an issue. A link with its
 * own words keeps them beside the icon (ChatMarkdown).
 */

import { useEffect, useMemo, type ReactNode } from "react";
import { cn } from "../../lib/utils";
import { isHostLocalWebLink } from "../../lib/loopback";
import { canLoadLinkFavicon, preloadLinkFavicon } from "../../lib/link-preload";
import { useCachedLinkFavicons } from "../../hooks/useLinkPreview";
import { LinkFavicon } from "../LinkPreviewCard";
import { AppLink } from "../AppLink";
import { ChipLabel } from "./ComposerChip";
import { GitHubMark, PULL_REQUEST_CHIP_CLASS } from "./PullRequestLink";

/** Where a link points, as a chip or a list row names it: `anthropic.com`, `localhost:3000`. */
export function linkSiteLabel(url: string): string {
	try {
		const parsed = new URL(url);
		if (isHostLocalWebLink(url)) return parsed.host;
		return parsed.hostname.replace(/^www\./, "");
	} catch {
		return url;
	}
}

/**
 * A plain GitHub issue URL as GitHub writes it, `electron#41322`: the repository's
 * name and the number. Pull requests have their own chip, with their state.
 */
export function githubIssueLabel(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" || parsed.host !== "github.com" || parsed.search || parsed.username) return undefined;
		const match = /^\/[\w.-]+\/([\w.-]+)\/issues\/(\d+)\/?$/.exec(parsed.pathname);
		return match ? `${match[1]}#${match[2]}` : undefined;
	} catch {
		return undefined;
	}
}

/** The pill a link is drawn as; `relative` holds the address under a shortened label. */
export const LINK_CHIP_CLASS = cn(PULL_REQUEST_CHIP_CLASS, "relative max-w-full");

/**
 * What a bare link's chip shows: GitHub's mark and `repo#N` for an issue, else the
 * site's icon and name. `children` is the address as the message wrote it. An
 * `untrusted` address gets a globe: even a cached icon can be requested from its site.
 */
export function LinkSiteChipContent({ url, untrusted, children }: { url: string; untrusted?: boolean; children?: ReactNode }) {
	const issue = githubIssueLabel(url);
	const label = issue ?? linkSiteLabel(url);
	return (
		<>
			{issue ? <GitHubMark className="size-icon-sm shrink-0 self-center" /> : untrusted ? <LinkFavicon className="size-icon-sm shrink-0 self-center" /> : <LinkSiteIcon url={url} />}
			{children ? <ChipLabel label={label} data-link-site="">{children}</ChipLabel> : <span data-link-site="" className="min-w-0 truncate">{label}</span>}
		</>
	);
}

/** A link's site icon: asked for as it renders, a globe for a local page or none. */
export function LinkSiteIcon({ url, className }: { url: string; className?: string }) {
	const cachedState = useCachedLinkFavicons(url);
	const favicons = cachedState === "failed" ? undefined : cachedState;
	const loadable = useMemo(() => canLoadLinkFavicon(url), [url]);
	useEffect(() => {
		if (!favicons && loadable) preloadLinkFavicon(url);
	}, [favicons, loadable, url]);
	return (
		<LinkFavicon
			faviconUrl={favicons?.faviconUrl}
			faviconDarkUrl={favicons?.faviconDarkUrl}
			pending={cachedState === undefined && loadable}
			// Centred on the chip's line, as a pull request's mark is (the chip lines up by baseline).
			className={cn("size-icon-sm shrink-0 self-center", className)}
		/>
	);
}

/**
 * A web link outside a reply's markdown, as the chip it would be inside one: a bare
 * address reads as its site, a link with words shows its site after them. Its address
 * may be untrusted: it is the tooltip and part of the name, and nothing is fetched from it.
 */
export function SiteLinkChip({ href, children }: { href: string; children?: string }) {
	return (
		<AppLink
			href={href}
			target="_blank"
			rel="noreferrer noopener"
			systemBrowser
			noHoverPreview
			title={href}
			aria-label={children ? `${children} ${href}` : href}
			data-chat-chip=""
			data-link-chip=""
			className={LINK_CHIP_CLASS}
		>
			{children ? (
				<>
					<LinkFavicon className="size-icon-sm shrink-0 self-center" />
					<span className="shrink-0">{children}</span>
					<span className="min-w-0 truncate font-normal text-muted-foreground">{linkSiteLabel(href)}</span>
				</>
			) : (
				<LinkSiteChipContent url={href} untrusted />
			)}
		</AppLink>
	);
}

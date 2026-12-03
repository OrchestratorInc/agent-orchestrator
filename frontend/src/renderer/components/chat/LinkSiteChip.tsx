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
import { openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { AppLink } from "../AppLink";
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

/** What a bare link's chip shows: GitHub's mark and `repo#N` for an issue, else the site's icon and name. */
export function LinkSiteChipContent({ url }: { url: string }) {
	const issue = githubIssueLabel(url);
	return (
		<>
			{issue ? <GitHubMark className="size-3.5 shrink-0 self-center text-foreground" /> : <LinkSiteIcon url={url} />}
			<span data-link-site="">{issue ?? linkSiteLabel(url)}</span>
		</>
	);
}

/** A link's site icon: asked for once it is on screen, a globe for a local page or none. */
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
			className={cn("size-3.5 shrink-0 self-center", className)}
		/>
	);
}

/**
 * A web link outside a reply's markdown, as the chip it would be inside one: a bare
 * address reads as its site, a link with words keeps them beside the site's icon.
 */
export function SiteLinkChip({ href, children }: { href: string; children?: ReactNode }) {
	return (
		<AppLink
			href={href}
			target="_blank"
			rel="noreferrer noopener"
			onClick={(event) => {
				event.preventDefault();
				void openLinkInSystemBrowser(href);
			}}
			data-chat-chip=""
			className={cn(PULL_REQUEST_CHIP_CLASS, "max-w-full")}
		>
			{children ? (
				<>
					<LinkSiteIcon url={href} />
					<span className="min-w-0 truncate">{children}</span>
				</>
			) : (
				<LinkSiteChipContent url={href} />
			)}
		</AppLink>
	);
}

/**
 * A web link as a chip: its site's icon, then its site's name (`anthropic.com`,
 * `localhost:3000`), or GitHub's mark and `repo#N` for an issue, `3f2a91c` for a
 * commit. A link with its own words keeps them beside the icon (ChatMarkdown).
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
		if (parsed.protocol !== "https:" || parsed.host !== "github.com" || parsed.username) return undefined;
		const match = /^\/[\w.-]+\/([\w.-]+)\/issues\/(\d+)\/?$/.exec(parsed.pathname);
		return match ? `${match[1]}#${match[2]}` : undefined;
	} catch {
		return undefined;
	}
}

/** A GitHub commit's short id, as GitHub writes it: `3f2a91c`. */
export function githubCommitLabel(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" || parsed.host !== "github.com" || parsed.username) return undefined;
		return /^\/[\w.-]+\/[\w.-]+\/commit\/([\da-f]{7})[\da-f]{0,33}\/?$/i.exec(parsed.pathname)?.[1];
	} catch {
		return undefined;
	}
}

/** A GitHub issue's or commit's own label, for the links that are chips in every chat. */
export function githubLinkLabel(url: string): string | undefined {
	return githubIssueLabel(url) ?? githubCommitLabel(url);
}

/** The pill a link is drawn as; `relative` holds the address under a shortened label. */
export const LINK_CHIP_CLASS = cn(PULL_REQUEST_CHIP_CLASS, "relative max-w-full");

/**
 * What a bare link's chip shows: GitHub's mark and `repo#N` for an issue or the
 * short id of a commit, else the site's icon and name. `children` is the address as the message wrote it. An
 * `untrusted` address gets a globe: even a cached icon can be requested from its site.
 */
export function LinkSiteChipContent({ url, untrusted, children }: { url: string; untrusted?: boolean; children?: ReactNode }) {
	const github = githubLinkLabel(url);
	// A host too long for the chip is cut from its start: its end says whose site it is.
	const label = github ?? <bdi dir="ltr">{linkSiteLabel(url)}</bdi>;
	const dir = github ? undefined : "rtl";
	return (
		<>
			{github ? <GitHubMark className="size-icon-sm shrink-0 self-center" /> : untrusted ? <LinkFavicon className="size-icon-sm shrink-0 self-center" /> : <LinkSiteIcon url={url} />}
			{children ? <ChipLabel label={label} data-link-site="" dir={dir}>{children}</ChipLabel> : <span data-link-site="" dir={dir} className="min-w-0 truncate">{label}</span>}
		</>
	);
}

/** A link's site icon: asked for as it renders, a globe for a local page or none. */
export function LinkSiteIcon({ url }: { url: string }) {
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
			className="size-icon-sm shrink-0 self-center"
		/>
	);
}

/**
 * A web address outside a reply's markdown, as the site chip it would be inside one.
 * It may be untrusted: the whole address is its tooltip and name, and nothing is fetched from it.
 */
export function SiteLinkChip({ href }: { href: string }) {
	return (
		<AppLink
			href={href}
			target="_blank"
			rel="noreferrer noopener"
			systemBrowser
			noHoverPreview
			title={href}
			aria-label={href}
			data-chat-chip=""
			data-link-chip=""
			className={LINK_CHIP_CLASS}
		>
			<LinkSiteChipContent url={href} untrusted />
		</AppLink>
	);
}

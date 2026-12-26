const PENDING_SHARE = "ao.web.pendingShare";

export type AddressLink = { share: string } | { route: string };

/** What a web address that the desktop app also answers opens: a share to redeem, or a page of this app. */
export function linkFromAddress(url: Pick<URL, "pathname" | "searchParams" | "hash">): AddressLink | null {
	const code = /^\/s\/([A-Za-z0-9]{22})\/?$/.exec(url.pathname)?.[1];
	if (code) return { share: `ao-app://share/${code}` };
	if (/^\/app\/share\/?$/.test(url.pathname) && /^#[^/]+\/[^/]+$/.test(url.hash)) return { share: `ao-app://share/${url.hash.slice(1)}` };
	const host = /^h_[A-Za-z0-9_-]{1,126}$/.exec(url.searchParams.get("host") ?? "")?.[0];
	const [, project, session] = /^\/open\/session\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname) ?? [];
	if (project && session) return { route: host ? `/host/${host}/project/${project}/session/${session}` : `/projects/${project}/sessions/${session}` };
	const only = /^\/open\/project\/([^/]+)\/?$/.exec(url.pathname)?.[1];
	return only ? { route: host ? `/host/${host}/project/${only}` : `/projects/${only}` } : null;
}

/** Keeps a share link in this tab through sign-in and takes it out of the address, so its token is never sent along or bookmarked. */
export function openAddressLink(): void {
	const link = linkFromAddress(new URL(location.href));
	if (link && "share" in link) sessionStorage.setItem(PENDING_SHARE, link.share);
	if (link && "route" in link) history.replaceState(null, "", `/#${link.route}`);
	else if (link) history.replaceState(null, "", "/");
	else if (location.pathname !== "/") history.replaceState(null, "", `/${location.hash}`);
}

export function takePendingShare(): string | null {
	const share = sessionStorage.getItem(PENDING_SHARE);
	sessionStorage.removeItem(PENDING_SHARE);
	return share;
}

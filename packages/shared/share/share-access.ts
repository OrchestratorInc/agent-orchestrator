// Sharing a Cloud session or project, as the desktop and the phone both read
// it: who has access and how, what a link lets people do, which live link
// general access describes, and the request that makes a new one.
//
// The control plane stays authoritative. Nothing here calls the network or
// carries copy: each app maps these values to its own words and its own client.

export type ShareRole = "viewer" | "editor";
export type ShareScope = "session" | "project";
export type ShareModeCap = "read-only" | "standard" | "trusted";
/** Links may write with Standard at most: Trusted is for people you name. */
export type LinkCap = Extract<ShareModeCap, "read-only" | "standard">;
export type ShareExpiry = "24" | "168" | "720" | "never";

export function hasLiveShare(live: { you: string; viewers: readonly { userId: string; role: "member" | ShareRole }[] }): boolean {
	return Boolean(live.you && live.viewers.some((viewer) => viewer.userId === live.you)
		&& live.viewers.some((viewer) => viewer.userId && viewer.userId !== live.you)
		&& live.viewers.some((viewer) => viewer.userId && (viewer.role === "editor" || viewer.role === "viewer")));
}

export const EXPIRY_HOURS: Record<ShareExpiry, number | undefined> = { "24": 24, "168": 168, "720": 720, never: undefined };
export const DEFAULT_EXPIRY: ShareExpiry = "168";

/** The fields of a share link (the contract's ShareLink) these rules read. */
export type ShareLinkFacts = {
	id: string;
	sessionId?: string;
	role: ShareRole;
	status: "active" | "revoked";
	accessScope: "anyone" | "restricted";
	modeCap?: string;
	expiresAt?: string;
	createdAt: string;
};

/** The fields of one grant in a share's access list (the contract's ShareEntry) these rules read. */
export type ShareEntryFacts = {
	grantId: string;
	subject: { kind: "user" | "email" | "team"; userId?: string; email?: string; name?: string; teamId?: string };
	scope: ShareScope;
	sessionId?: string;
};

const ROLE_RANK: Record<string, number> = { viewer: 1, editor: 2 };
const CAP_RANK: Record<string, number> = { "read-only": 1, standard: 2, trusted: 3 };
const HOUR = 3_600_000;

/** The default limit for a level: read only to watch, standard to write. */
export function defaultCap(role: ShareRole): ShareModeCap {
	return role === "viewer" ? "read-only" : "standard";
}

/** The cap a new link writes with: never Trusted, and a watch-only link is read-only. */
export function linkCap(role: ShareRole, cap: ShareModeCap | string | undefined): LinkCap {
	return role === "editor" && cap !== "read-only" ? "standard" : "read-only";
}

/**
 * What a live link lets people do. Links no longer offer Trusted, but one
 * made before that still writes with it, and sharing says so.
 */
export function actualLinkCap(role: ShareRole, cap: ShareModeCap | string | undefined): ShareModeCap {
	if (role !== "editor") return "read-only";
	return cap === "read-only" || cap === "trusted" ? cap : "standard";
}

function accessRank(role: ShareRole, cap: ShareModeCap | string | undefined): number {
	return (ROLE_RANK[role] ?? 0) * 10 + (CAP_RANK[actualLinkCap(role, cap)] ?? 0);
}

/** Whether a live link is Trusted, which a new link can never be. */
export function isTrustedLink(link: Pick<ShareLinkFacts, "role" | "modeCap"> | undefined): boolean {
	return link !== undefined && actualLinkCap(link.role, link.modeCap) === "trusted";
}

/**
 * Whether a change lets anyone with the link write where they couldn't: to a
 * write link from a watch-only one, or from Read only agent permissions to
 * Standard. Sharing asks first, naming the sandbox and its secrets.
 */
export function widensToWrite(link: Pick<ShareLinkFacts, "role" | "modeCap"> | undefined, next: { role: ShareRole; modeCap: ShareModeCap }): boolean {
	if (next.role !== "editor") return false;
	if (link?.role !== "editor") return true;
	return actualLinkCap(link.role, link.modeCap) === "read-only" && actualLinkCap(next.role, next.modeCap) !== "read-only";
}

/** The request that makes a link for one session, or the whole project (no session). */
export function shareLinkRequest({ scope, role, modeCap, expiresInHours, sessionId }: {
	scope: ShareScope;
	role: ShareRole;
	modeCap: ShareModeCap;
	expiresInHours: number | undefined;
	sessionId: string;
}) {
	const editor = role === "editor";
	return {
		...(scope === "session" ? { sessionId } : {}),
		role: editor ? "editor" as const : "viewer" as const,
		accessScope: "anyone" as const,
		interaction: editor ? "interact" as const : "view" as const,
		modeCap: editor ? linkCap(role, modeCap) : "read-only" as const,
		...(expiresInHours ? { expiresInHours } : {}),
	};
}

/** Whether a link still opens anything: active, for anyone, not past its expiry. */
export function isLiveLink(link: ShareLinkFacts, now: number): boolean {
	return link.status === "active" && link.accessScope === "anyone" && (!link.expiresAt || Date.parse(link.expiresAt) > now);
}

/** The live links of exactly this scope: this session's, or the whole project's. */
export function scopeLinks<L extends ShareLinkFacts>(all: readonly L[], scope: ShareScope, sessionId: string, now: number): L[] {
	return all.filter((link) => isLiveLink(link, now) && (scope === "project" ? !link.sessionId : link.sessionId === sessionId));
}

/** The whole project's live links, which open every session in it too. */
export function projectLinks<L extends ShareLinkFacts>(all: readonly L[], now: number): L[] {
	return all.filter((link) => isLiveLink(link, now) && !link.sessionId);
}

function endsAt(link: Pick<ShareLinkFacts, "expiresAt">): number {
	return link.expiresAt ? Date.parse(link.expiresAt) : Number.POSITIVE_INFINITY;
}

/** The link that lets people do the most: writing over watching, then the higher cap, then the later expiry. */
export function broadestLink<L extends ShareLinkFacts>(links: readonly L[]): L | undefined {
	return [...links].sort((a, b) =>
		accessRank(b.role, b.modeCap) - accessRank(a.role, a.modeCap) ||
		endsAt(b) - endsAt(a) ||
		Date.parse(b.createdAt) - Date.parse(a.createdAt),
	)[0];
}

/**
 * Whether a link is as good as another to copy: the same access, and either
 * ending within the hour a copy of it ends in (see remainingHours), or made
 * after it and ending no later, as a new link with the same access is. That
 * second test uses only the control plane's own times: a copy's hours are
 * counted on this device's clock, so with the two clocks apart it can end
 * well over an hour sooner, and copying would then make another every time.
 */
function copyOf(link: ShareLinkFacts, of: ShareLinkFacts): boolean {
	if (link.role !== of.role || actualLinkCap(link.role, link.modeCap) !== actualLinkCap(of.role, of.modeCap)) return false;
	const [a, b] = [endsAt(link), endsAt(of)];
	if (a === b || Math.abs(a - b) < HOUR) return true;
	return a <= b && Date.parse(link.createdAt) >= Date.parse(of.createdAt);
}

/**
 * The URL to copy for the broadest link: its own when this device has it,
 * else that of a link this device has with the same access standing in for
 * it (see copyOf), the one that ends last. Without this, the copy would rank
 * below the link it copies, and copying would make another every time.
 */
export function urlForBroadest(
	broadest: ShareLinkFacts | undefined,
	links: readonly ShareLinkFacts[],
	urls: Readonly<Record<string, string>>,
): string | undefined {
	if (!broadest) return undefined;
	if (urls[broadest.id]) return urls[broadest.id];
	const copy = links.filter((link) => urls[link.id] && copyOf(link, broadest)).sort((a, b) => endsAt(b) - endsAt(a))[0];
	return copy ? urls[copy.id] : undefined;
}

/**
 * Whole hours until a link expires, rounded down so a new link with the same
 * access never outlasts it; undefined when it never expires. Links are made in
 * whole hours, so under an hour left is one hour. null once it has expired:
 * a new link must not bring it back.
 */
export function remainingHours(link: Pick<ShareLinkFacts, "expiresAt">, now: number): number | undefined | null {
	if (!link.expiresAt) return undefined;
	const left = Date.parse(link.expiresAt) - now;
	if (!(left > 0)) return null;
	return Math.max(1, Math.floor(left / HOUR));
}

/** What copying the link general access describes does. */
export type ShareCopyMode =
	/** Link access is off: nothing to copy. */
	| "off"
	/** This device has the URL. */
	| "ready"
	/** Made elsewhere: a new link with the same access can be made. */
	| "new"
	/** A Trusted link made elsewhere: a new link can't be Trusted, so it can only be replaced. */
	| "replace";

export function shareCopyMode(broadest: ShareLinkFacts | undefined, url: string | undefined): ShareCopyMode {
	if (!broadest) return "off";
	if (url) return "ready";
	return isTrustedLink(broadest) ? "replace" : "new";
}

/**
 * Whether a workspace is someone's own rather than a team's, so it has
 * nobody else in it. Only the control plane's word for it (`kind`) counts: a
 * name or an offering can't tell. Unknown (an older control plane, or the
 * workspace still loading) is a team's: counting the workspace's people never
 * understates who can open the session.
 */
export function isPersonalWorkspace(org: { kind?: string } | undefined): boolean {
	return org?.kind === "personal";
}

/** An email anywhere in a name: "asha@example.com", or "asha@example.com's organization". */
const EMAIL_IN_NAME = /[^\s@]+@[^\s@]+\.[^\s@]{2,}/;

/**
 * A workspace's name when it reads as one, else undefined. A workspace made
 * for one person can be named after their email, which reads as an address
 * rather than a group, so it is left out.
 */
export function workspaceDisplayName(name: string | undefined): string | undefined {
	const trimmed = name?.trim();
	return trimmed && !EMAIL_IN_NAME.test(trimmed) ? trimmed : undefined;
}

/** Whether text typed in the people field is a whole email address. */
export function looksLikeEmail(value: string): boolean {
	return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim());
}

/**
 * One row per team or person at a scope, so a row shared a moment ago and
 * the grant that replaces it are the same row.
 */
export function entryRowKey(entry: Pick<ShareEntryFacts, "subject" | "scope" | "sessionId">): string {
	const subject = entry.subject;
	const who = subject.kind === "team" ? `team:${subject.teamId ?? ""}` : subject.email ? `email:${subject.email.toLowerCase()}` : `user:${subject.userId ?? ""}`;
	return `${entry.scope}:${entry.sessionId ?? ""}:${who}`;
}

/**
 * The list with the grants the control plane made: each replaces its row in
 * place (a pending row, or the same subject's older grant), the rest go at
 * the end, and rows in `drop` that nothing replaced go away.
 */
export function withCreatedEntries<E extends ShareEntryFacts, A extends { entries: E[] }>(data: A, created: E[], drop: ReadonlySet<string>): A {
	const byRow = new Map(created.map((entry) => [entryRowKey(entry), entry]));
	const placed = new Set<string>();
	const entries = data.entries.flatMap((entry) => {
		const next = byRow.get(entryRowKey(entry));
		if (next && !placed.has(next.grantId)) {
			placed.add(next.grantId);
			return [next];
		}
		return drop.has(entry.grantId) ? [] : [entry];
	});
	return { ...data, entries: [...entries, ...created.filter((entry) => !placed.has(entry.grantId))] };
}

/**
 * Broadest to most specific, as Figma lists access: what comes from the whole
 * project, then teams, then people, then emails still waiting for sign-in.
 */
export function orderEntries<E extends ShareEntryFacts>(entries: readonly E[], scope: ShareScope): E[] {
	const rank = (entry: E) =>
		scope === "session" && entry.scope === "project" ? 0
			: entry.subject.kind === "team" ? 1
				: entry.subject.name ? 2
					: 3;
	return entries.map((entry, index) => ({ entry, index }))
		.sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
		.map(({ entry }) => entry);
}

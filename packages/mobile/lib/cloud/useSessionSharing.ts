import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	actualLinkCap,
	broadestLink,
	defaultCap,
	EXPIRY_HOURS,
	isTrustedLink,
	orderEntries,
	projectLinks as projectLinksOf,
	remainingHours,
	scopeLinks,
	shareCopyMode,
	shareLinkRequest,
	urlForBroadest,
	withCreatedEntries,
	type ShareCopyMode,
	type ShareExpiry,
	type ShareModeCap,
	type ShareRole,
} from "../../../shared/share/share-access";
import type { CloudClient } from "./client";
import { CloudError } from "./errors";
import { forgetShareLinkUrls, recallShareLinkUrls, rememberShareLinkUrl } from "./shareLinkUrls";
import { LINK_CHANGED, LINK_EXPIRED, LINK_OFF, linkError, LinkRevokeError, MISSING_URL } from "./shareLinkErrors";
import { recipientKey, type ShareRecipient } from "./sharePeople";
import { createdShareLinkUrl } from "./shareLinks";
import type { CloudShareAccess, CloudShareEntry, CloudShareLink } from "./types";

// Sharing one Cloud session of one's own, as the desktop's Share session
// dialog drives it (frontend/src/renderer/components/ShareSessionDialog.tsx
// and share/linkAccess.ts), with the rules both read from
// packages/shared/share/share-access. People and teams get a grant each;
// general access is the session's live links, "Anyone with the link" while
// one works. Phase 1 shares the session itself: a whole project's access shows
// on its rows, but changes on the desktop.

type SharingClient = Pick<CloudClient,
	"baseUrl" | "getShareAccess" | "createShareGrants" | "updateShareEntry" | "revokeShareGrant" | "createShareLink" | "listShareLinks" | "revokeShareLink">;

/** A control plane from before teams answers the access routes 404 with no code: only links share. */
export function teamsUnavailable(error: unknown): boolean {
	return error instanceof CloudError && error.status === 404 && !error.code;
}

function alreadyRevoked(error: unknown): boolean {
	return error instanceof CloudError && error.status === 404;
}

const PENDING = "pending:";

/** A row shared before the control plane answered, until the grant replaces it. */
export function isPendingEntry(entry: Pick<CloudShareEntry, "grantId">): boolean {
	return entry.grantId.startsWith(PENDING);
}

function pendingEntry(recipient: ShareRecipient, role: ShareRole, modeCap: ShareModeCap, projectId: string, sessionId: string): CloudShareEntry {
	return {
		grantId: `${PENDING}${recipientKey(recipient)}`,
		subject: recipient.kind === "team"
			? { kind: "team", teamId: recipient.teamId, teamName: recipient.name, memberCount: recipient.memberCount }
			: { kind: recipient.name ? "user" : "email", email: recipient.email, ...(recipient.name ? { name: recipient.name } : {}) },
		scope: "session",
		sessionId,
		projectId,
		projectName: "",
		role,
		modeCap,
		deniedCommands: [],
		source: "direct",
		createdAt: new Date().toISOString(),
	};
}

type Load<T> = { data?: T; error?: unknown; loading: boolean };

type GrantEdits = {
	/** The number of the latest change asked. */
	latest: number;
	/** Changes still waiting for Cloud. */
	pending: number;
	/** The row as Cloud last confirmed it, and the change that did (0: before any). */
	confirmed?: CloudShareEntry;
	confirmedBy: number;
	/** When Cloud last took a change to it, on the hook's count of changes taken: a read started before then is older. */
	confirmedAt: number;
	/** Whether Cloud refused the latest change, so the row shows `confirmed`. */
	latestRefused: boolean;
};

export type SessionSharing = ReturnType<typeof useSessionSharing>;

export function useSessionSharing({ client, orgId, projectId, sessionId, userId, active }: {
	client: SharingClient;
	orgId: string;
	projectId: string;
	sessionId: string;
	userId: string;
	/** Whether the page is showing: reads happen only then. */
	active: boolean;
}) {
	const baseUrl = client.baseUrl;
	// null: the control plane predates teams, so only links share.
	const [access, setAccess] = useState<Load<CloudShareAccess | null>>({ loading: true });
	const [allLinks, setAllLinks] = useState<Load<CloudShareLink[]>>({ loading: true });
	const [urls, setUrls] = useState<Record<string, string>>({});
	const [linkBusy, setLinkBusy] = useState(false);
	const [sharing, setSharing] = useState(false);
	const reads = useRef({ access: 0, links: 0 });
	const accessRef = useRef(access);
	accessRef.current = access;
	// Each grant's changes on their way: the latest asked, so an older one that
	// fails never undoes it, and the access Cloud last confirmed, which the row
	// goes back to when the latest is refused.
	const edits = useRef(new Map<string, GrantEdits>());
	// Changes Cloud has taken so far, counted so a read knows which happened after it started.
	const taken = useRef(0);

	const readAccess = useCallback(async () => {
		const read = ++reads.current.access;
		const startedAt = taken.current;
		setAccess((current) => ({ ...current, loading: current.data === undefined }));
		try {
			const data = await client.getShareAccess(orgId, projectId, sessionId).catch((error: unknown) => {
				if (teamsUnavailable(error)) return null;
				throw error;
			});
			if (read !== reads.current.access) return;
			// What Cloud said is what a refused change goes back to, unless Cloud took a change after the read started.
			for (const [id, state] of edits.current) {
				if (state.confirmedAt <= startedAt) state.confirmed = data?.entries.find((other) => other.grantId === id);
			}
			setAccess({ data, loading: false });
		} catch (error) {
			if (read === reads.current.access) setAccess((current) => ({ data: current.data, error, loading: false }));
		}
	}, [client, orgId, projectId, sessionId]);

	/** Reads the links again; resolves to them, or undefined when the read fails (it throws instead with `strict`). */
	const readLinks = useCallback(async (strict = false): Promise<CloudShareLink[] | undefined> => {
		const read = ++reads.current.links;
		setAllLinks((current) => ({ ...current, loading: current.data === undefined }));
		try {
			const { links } = await client.listShareLinks(orgId, projectId);
			if (read === reads.current.links) setAllLinks({ data: links, loading: false });
			return links;
		} catch (error) {
			if (read === reads.current.links) setAllLinks((current) => ({ data: current.data, error, loading: false }));
			if (strict) throw error;
			return undefined;
		}
	}, [client, orgId, projectId]);

	useEffect(() => {
		if (!active) return;
		void readAccess();
		void readLinks();
	}, [active, readAccess, readLinks]);

	const now = Date.now();
	const links = useMemo(() => scopeLinks(allLinks.data ?? [], "session", sessionId, now), [allLinks.data, now, sessionId]);
	const linkIds = links.map((link) => link.id).sort().join(",");
	useEffect(() => {
		if (!linkIds) return;
		let current = true;
		void recallShareLinkUrls(baseUrl, userId, linkIds.split(",")).then((found) => {
			if (current) setUrls((known) => ({ ...known, ...found }));
		});
		return () => { current = false; };
	}, [baseUrl, linkIds, userId]);

	const broadest = broadestLink(links);
	const url = urlForBroadest(broadest, links, urls);
	const copyMode: ShareCopyMode = shareCopyMode(broadest, url);

	// ---- People and teams -----------------------------------------------------

	const patchAccess = (change: (data: CloudShareAccess) => CloudShareAccess) =>
		setAccess((current) => (current.data ? { ...current, data: change(current.data) } : current));

	/** Shares with these people and teams. The rows show at once; each becomes its grant when Cloud answers. */
	const share = useCallback(async (recipients: readonly ShareRecipient[], role: ShareRole, modeCap: ShareModeCap) => {
		const pending = recipients.map((recipient) => pendingEntry(recipient, role, modeCap, projectId, sessionId));
		const pendingIds = new Set(pending.map((entry) => entry.grantId));
		patchAccess((data) => ({ ...data, entries: [...data.entries, ...pending] }));
		setSharing(true);
		try {
			const { entries: created } = await client.createShareGrants(orgId, projectId, {
				sessionId,
				subjects: recipients.map((recipient) => (recipient.kind === "team" ? { teamId: recipient.teamId } : { email: recipient.email })),
				role,
				modeCap,
			});
			patchAccess((data) => withCreatedEntries(data, created, pendingIds));
		} catch (error) {
			patchAccess((data) => ({ ...data, entries: data.entries.filter((entry) => !pendingIds.has(entry.grantId)) }));
			throw error;
		} finally {
			setSharing(false);
			void readAccess();
		}
	}, [client, orgId, projectId, readAccess, sessionId]);

	/**
	 * Changes what a person or team can do. Each change sets the whole role and
	 * cap, so the latest asked decides the row, whatever happens to an older
	 * one. If Cloud refuses the latest, the row shows the access Cloud last
	 * confirmed for the grant (an older change it took, or what it had before)
	 * and is read again.
	 */
	const update = useCallback(async (entry: CloudShareEntry, role: ShareRole, modeCap: ShareModeCap) => {
		const id = entry.grantId;
		const known = edits.current.get(id);
		// A new round of changes starts from what Cloud last confirmed, kept from the round before, so a
		// read that started before that confirmation still can't replace it.
		const state: GrantEdits = known && known.pending > 0
			? known
			: {
				latest: 0,
				pending: 0,
				confirmed: known?.confirmed ?? accessRef.current.data?.entries.find((other) => other.grantId === id),
				confirmedBy: 0,
				confirmedAt: known?.confirmedAt ?? 0,
				latestRefused: false,
			};
		edits.current.set(id, state);
		const change = ++state.latest;
		state.pending += 1;
		state.latestRefused = false;
		const show = (row: CloudShareEntry) => patchAccess((data) => ({ ...data, entries: data.entries.map((other) => (other.grantId === id ? row : other)) }));
		patchAccess((data) => ({ ...data, entries: data.entries.map((other) => (other.grantId === id ? { ...other, role, modeCap } : other)) }));
		try {
			await client.updateShareEntry(orgId, projectId, id, { role, modeCap });
			if (state.confirmed && change > state.confirmedBy) {
				state.confirmed = { ...state.confirmed, role, modeCap };
				state.confirmedBy = change;
				state.confirmedAt = ++taken.current;
				if (state.latestRefused) show(state.confirmed);
			}
		} catch (error) {
			if (state.latest === change) {
				state.latestRefused = true;
				if (state.confirmed) show(state.confirmed);
				void readAccess();
			}
			throw error;
		} finally {
			state.pending -= 1;
		}
	}, [client, orgId, projectId, readAccess]);

	/** Stops a person's or team's access; the row comes back where it was if Cloud refuses. */
	const stop = useCallback(async (entry: CloudShareEntry) => {
		const index = accessRef.current.data?.entries.findIndex((other) => other.grantId === entry.grantId) ?? -1;
		patchAccess((data) => ({ ...data, entries: data.entries.filter((other) => other.grantId !== entry.grantId) }));
		try {
			await client.revokeShareGrant(orgId, projectId, entry.grantId);
		} catch (error) {
			if (index >= 0) {
				patchAccess((data) => {
					if (data.entries.some((other) => other.grantId === entry.grantId)) return data;
					const entries = [...data.entries];
					entries.splice(Math.min(index, entries.length), 0, entry);
					return { ...data, entries };
				});
			}
			throw error;
		}
	}, [client, orgId, projectId]);

	// ---- Links ------------------------------------------------------------------

	const make = async (role: ShareRole, modeCap: ShareModeCap, expiresInHours: number | undefined): Promise<string> => {
		const { link } = await client.createShareLink(orgId, projectId, shareLinkRequest({ scope: "session", role, modeCap, expiresInHours, sessionId }));
		const made = createdShareLinkUrl(baseUrl, orgId, link);
		if (!made) throw linkError(MISSING_URL);
		await rememberShareLinkUrl(baseUrl, userId, link.id, made);
		setUrls((known) => ({ ...known, [link.id]: made }));
		// Listed at once, without its secrets, so a list read that fails afterwards doesn't offer to make it again.
		const { token: _token, url: _url, code: _code, shortUrl: _shortUrl, ...listed } = link;
		setAllLinks((current) => (current.data && !current.data.some((other) => other.id === link.id) ? { ...current, data: [...current.data, listed] } : current));
		return made;
	};

	/**
	 * Turns links off, each whatever happens to the others. One already revoked
	 * counts as off. Resolves to how many grants removing who joined changed, as
	 * Cloud counted them; undefined when it didn't say.
	 */
	const revokeAll = async (targets: readonly CloudShareLink[], removeJoined: boolean): Promise<number | undefined> => {
		const results = await Promise.allSettled(targets.map((link) => client.revokeShareLink(orgId, projectId, link.id, removeJoined)));
		const ended = targets.filter((_link, index) => {
			const result = results[index]!;
			return result.status === "fulfilled" || alreadyRevoked(result.reason);
		});
		const failures = results.flatMap((result) => (result.status === "rejected" && !alreadyRevoked(result.reason) ? [result.reason as unknown] : []));
		if (ended.length > 0) {
			// Gone at once, so a list read that fails afterwards never offers to share a link that no longer works.
			const gone = new Set(ended.map((link) => link.id));
			setAllLinks((current) => (current.data ? { ...current, data: current.data.filter((link) => !gone.has(link.id)) } : current));
			setUrls((known) => Object.fromEntries(Object.entries(known).filter(([id]) => !gone.has(id))));
			await forgetShareLinkUrls([...gone]);
		}
		if (failures.length > 0) throw new LinkRevokeError(failures.length, failures[0]);
		const counts = results.flatMap((result) => (result.status === "fulfilled" && typeof result.value.removedGrants === "number" ? [result.value.removedGrants] : []));
		return counts.length > 0 ? counts.reduce((sum, count) => sum + count, 0) : undefined;
	};

	const hoursLeft = (link: CloudShareLink): number | undefined => {
		const hours = remainingHours(link, Date.now());
		if (hours === null) throw linkError(LINK_EXPIRED);
		return hours;
	};

	/** The session's live links as Cloud has them now; the ones shown when Cloud can't be read. */
	const liveLinks = async (): Promise<CloudShareLink[]> => {
		const fresh = await readLinks();
		return fresh ? scopeLinks(fresh, "session", sessionId, Date.now()) : links;
	};

	/**
	 * The session's live links as Cloud has them now, and the broadest of them,
	 * for a change that makes a link. Only Cloud's answer will do: when it can't
	 * be read the change fails, and with no live link left (it expired, or was
	 * turned off elsewhere, since the page showed it) nothing is made, so making
	 * a link never turns link access back on or starts a new expiry.
	 */
	const liveForNewLink = async (): Promise<{ live: CloudShareLink[]; top: CloudShareLink }> => {
		const live = scopeLinks((await readLinks(true)) ?? [], "session", sessionId, Date.now());
		const top = broadestLink(live);
		if (top) return { live, top };
		// The link the page showed: hoursLeft says LINK_EXPIRED when it ran out.
		if (broadest) hoursLeft(broadest);
		throw linkError(LINK_OFF);
	};

	/** Runs one link change at a time, then reads the links (and, when people may have lost access, the access list) again. */
	const linkChange = <T,>(change: () => Promise<T>, accessToo: boolean) => async (): Promise<T> => {
		setLinkBusy(true);
		try {
			return await change();
		} finally {
			setLinkBusy(false);
			void readLinks();
			if (accessToo) void readAccess();
		}
	};

	/** Only people with access → Anyone with the link: one new link that can watch. */
	const turnOn = (expiry: ShareExpiry) => linkChange(() => make("viewer", "read-only", EXPIRY_HOURS[expiry]), false)();
	/** Anyone with the link → Only people with access: every live link of the session stops working. */
	const turnOff = (removeJoined: boolean) => linkChange(async () => revokeAll(await liveLinks(), removeJoined), true)();
	/**
	 * Changes what the link allows. A link keeps the access it was made with, so
	 * this makes a new one, ending no later than the broadest does, then turns
	 * the old ones off. If an old one can't be turned off, the error says it
	 * still works and carries the new URL. It needs Cloud's live links first
	 * (see liveForNewLink).
	 */
	const replace = (role: ShareRole, modeCap: ShareModeCap, removeJoined: boolean) => linkChange(async () => {
		const { live: old, top } = await liveForNewLink();
		const made = await make(role, modeCap, hoursLeft(top));
		try {
			await revokeAll(old, removeJoined);
		} catch (error) {
			throw error instanceof LinkRevokeError ? new LinkRevokeError(error.failed, error.reason, made) : error;
		}
		return made;
	}, true)();
	/**
	 * A new link with the access of the link the page shows, for a phone that
	 * never saw its URL. Never a Trusted one. That link must still be live in
	 * Cloud's list (see liveForNewLink): the copy has exactly the access the
	 * owner saw, and never one another device gave a link since, so sharing
	 * never makes a link that can write without asking.
	 */
	const copyNew = () => linkChange(async () => {
		if (!broadest || isTrustedLink(broadest)) throw linkError(MISSING_URL);
		const shown = broadest;
		const { live } = await liveForNewLink();
		const still = live.find((other) => other.id === shown.id);
		if (!still) {
			hoursLeft(shown);
			throw linkError(LINK_CHANGED);
		}
		return make(shown.role, actualLinkCap(shown.role, shown.modeCap), hoursLeft(still));
	}, false)();
	const revoke = (link: CloudShareLink, removeJoined: boolean) => linkChange(() => revokeAll([link], removeJoined), true)();

	const entries = useMemo(() => orderEntries(access.data?.entries ?? [], "session"), [access.data]);
	return {
		/** null once Cloud says it predates teams: only links share. */
		access: access.data,
		accessLoading: access.loading,
		accessError: access.error,
		/** The access list, broadest first: the whole project's, then teams, then people, then invited emails. */
		entries,
		sharing,
		share,
		update,
		stop,
		linksLoading: allLinks.loading,
		linksError: allLinks.error,
		/** Whether the links have been read at least once: until then, "no links" isn't known. */
		linksKnown: allLinks.data !== undefined,
		/** The session's live links. */
		links,
		/** The whole project's live links, which open this session too. */
		projectLinks: projectLinksOf(allLinks.data ?? [], now),
		/** The link general access describes. */
		broadest,
		/** The URL that shares the broadest link's access, when this phone made one. */
		url,
		/** Every live link's URL this phone made, by link id. */
		urls,
		copyMode,
		/** People who hold access because they opened one of the session's links. */
		joined: links.reduce((sum, link) => sum + (link.joinedCount ?? 0), 0),
		/** Whether this Cloud reports, and so can remove, the people who joined by a link. */
		canRemoveJoined: (allLinks.data ?? []).some((link) => typeof link.joinedCount === "number"),
		linkBusy,
		refreshLinks: () => readLinks(),
		refresh: () => { void readAccess(); void readLinks(); },
		turnOn,
		turnOff,
		replace,
		copyNew,
		revoke,
	};
}

/** The cap a row shows for its grant: the one it carries, else its level's default. */
export function entryCap(entry: Pick<CloudShareEntry, "role" | "modeCap">): ShareModeCap {
	return entry.modeCap ?? defaultCap(entry.role);
}

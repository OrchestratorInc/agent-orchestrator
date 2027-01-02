/**
 * Which share link each local artifact file was last published to, so Share
 * on a published file opens to its link instead of offering to publish it
 * again. A record is only a hint: the renderer shows a link when the
 * signed-in user's own list has it active, so a record for another account
 * or for a link unpublished elsewhere is ignored.
 */
import { type CloudShareAccess, type CloudShareLink, artifactShareUrl, isPrivateShare } from "../shared/cloud-share";

/**
 * The record key of one file by its control plane, session and path. A file
 * with an artifact ID is recorded under artifactRecordKey instead; this key
 * still names records written before artifacts had one.
 */
export function shareRecordKey(baseUrl: string, sessionId: string, relativePath: string): string {
	return JSON.stringify([baseUrl, sessionId, relativePath]);
}

/**
 * The record key of one artifact: its control plane, session and ID. The ID
 * survives a rename, so the renamed file finds the link it was published to.
 * The empty third part keeps it apart from every path key.
 */
export function artifactRecordKey(baseUrl: string, sessionId: string, artifactId: string): string {
	return JSON.stringify([baseUrl, sessionId, "", artifactId]);
}

/** An HTML page's own SHA-256 when it was published, and that of the copy uploaded: rewritten when it loads libraries copied with it. */
export interface PublishedPage {
	pageSha256: string;
	uploadedSha256: string;
}

/** One file's record: the link it was published to, and what it held then. */
interface ShareLinkRecord extends Partial<PublishedPage> {
	shareId: string;
	/** The file's fingerprint when it was published; see shareFileFingerprint (a cloud file's SHA-256). */
	fingerprint?: string;
	url?: string;
	/** Who the link opens for, as last known; the daemon serves it with the URL. */
	access?: CloudShareAccess;
	/**
	 * For an HTML page published with the files it uses: each file's path in
	 * the session's artifacts and its fingerprint then, "" for one the page
	 * used that was missing. A change to any shows the page changed.
	 */
	pageFiles?: Record<string, string>;
}

/** One record as list returns it: its key, and the link it holds while that link is active. */
export interface ShareLinkRecordEntry {
	key: string;
	url?: string;
	access?: CloudShareAccess;
}

export interface ShareLinkRecordStore {
	get(key: string): Promise<string | undefined>;
	/** Every record, for the files no daemon reads the records for: a remote host's. */
	list(): Promise<ShareLinkRecordEntry[]>;
	/** The fingerprint the file had when it was last published, if recorded. */
	publishedFingerprint(key: string): Promise<string | undefined>;
	/** The files a published page used and their fingerprints then; see ShareLinkRecord.pageFiles. Null when the records cannot be read. */
	publishedPageFiles(key: string): Promise<Record<string, string> | null | undefined>;
	/** A published page's two SHA-256s; undefined for another file, or a record from before they were kept. */
	publishedPage(key: string): Promise<PublishedPage | undefined>;
	set(key: string, shareId: string, fingerprint?: string, url?: string, access?: CloudShareAccess, pageFiles?: Record<string, string>, page?: PublishedPage): Promise<void>;
	/** Records who a link opens for now, on every record of it. */
	setAccess(shareId: string, access: CloudShareAccess): Promise<void>;
	/** Moves the record at `from` to `to`, unless `to` already has one. */
	adopt(to: string, from: string): Promise<void>;
	/** Drops every record of a link, after it is unpublished. */
	forgetShare(shareId: string): Promise<void>;
	/**
	 * The current write generation. Taken before a link list is requested and
	 * passed to syncLinks, so a list that was in flight while a link was
	 * published, changed or unpublished does not undo that write.
	 */
	generation(): Promise<number>;
	/**
	 * Brings records up to date with a link list. With `since`, a link written
	 * here after that generation is left as written: the list predates it.
	 */
	syncLinks(baseUrl: string, shares: CloudShareLink[], since?: number): Promise<void>;
}

/** A request to the local daemon's API; resolves to the parsed JSON body, undefined for none. */
export type DaemonRequest = (method: string, apiPath: string, body?: unknown) => Promise<unknown>;

interface DaemonShareLinks {
	records: Record<string, ShareLinkRecord>;
	generation: number;
}

/** The share-link records the daemon keeps; a failed read reads as none. */
export class DaemonShareLinkRecords implements ShareLinkRecordStore {
	constructor(private readonly request: DaemonRequest) {}

	private async read(): Promise<DaemonShareLinks> {
		const body = (await this.request("GET", "/api/v1/share-links")) as Partial<DaemonShareLinks> | undefined;
		return { records: body?.records ?? {}, generation: body?.generation ?? 0 };
	}

	private async load(): Promise<DaemonShareLinks> {
		try {
			return await this.read();
		} catch {
			return { records: {}, generation: 0 };
		}
	}

	private async write(method: string, apiPath: string, body?: unknown): Promise<void> {
		try {
			await this.request(method, apiPath, body);
		} catch (error) {
			console.warn("AO: unable to record a share link", error);
		}
	}

	async generation(): Promise<number> {
		return (await this.load()).generation;
	}

	async get(key: string): Promise<string | undefined> {
		return (await this.load()).records[key]?.shareId;
	}

	async list(): Promise<ShareLinkRecordEntry[]> {
		return Object.entries((await this.load()).records).map(([key, record]) => ({
			key,
			...(record.url ? { url: record.url } : {}),
			...(record.access ? { access: record.access } : {}),
		}));
	}

	async publishedFingerprint(key: string): Promise<string | undefined> {
		return (await this.load()).records[key]?.fingerprint;
	}

	async publishedPageFiles(key: string): Promise<Record<string, string> | null | undefined> {
		try {
			return (await this.read()).records[key]?.pageFiles;
		} catch {
			return null;
		}
	}

	async publishedPage(key: string): Promise<PublishedPage | undefined> {
		const { pageSha256, uploadedSha256 } = (await this.load()).records[key] ?? {};
		return pageSha256 && uploadedSha256 ? { pageSha256, uploadedSha256 } : undefined;
	}

	async set(key: string, shareId: string, fingerprint?: string, url?: string, access?: CloudShareAccess, pageFiles?: Record<string, string>, page?: PublishedPage): Promise<void> {
		const record = {
			shareId,
			...(fingerprint ? { fingerprint } : {}),
			...(url ? { url } : {}),
			...(access ? { access } : {}),
			...(pageFiles && Object.keys(pageFiles).length > 0 ? { pageFiles } : {}),
			...page,
		};
		await this.write("PUT", "/api/v1/share-links", { key, record });
	}

	async setAccess(shareId: string, access: CloudShareAccess): Promise<void> {
		await this.write("POST", "/api/v1/share-links/access", { shareId, access });
	}

	async adopt(to: string, from: string): Promise<void> {
		if (to === from) return;
		await this.write("POST", "/api/v1/share-links/adopt", { to, from });
	}

	async forgetShare(shareId: string): Promise<void> {
		await this.write("DELETE", `/api/v1/share-links/${encodeURIComponent(shareId)}`);
	}

	async syncLinks(baseUrl: string, shares: CloudShareLink[], since?: number): Promise<void> {
		const links = shares.filter((share) => !share.revokedAt).map((share) => ({ shareId: share.id, url: artifactShareUrl(share), access: shareAccess(share) }));
		await this.write("POST", "/api/v1/share-links/sync", { baseUrl, links, since: since ?? Number.MAX_SAFE_INTEGER });
	}
}

/** Who a link opens for; a control plane that predates private links names none, and those are public. */
export function shareAccess(share: Pick<CloudShareLink, "access">): CloudShareAccess {
	return isPrivateShare(share) ? "restricted" : "anyone";
}

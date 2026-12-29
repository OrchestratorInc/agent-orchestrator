import { promises as fs } from "node:fs";
import path from "node:path";
import type { CloudShareAccess, CloudShareLink } from "../../shared/cloud-share";
import { artifactShareUrl } from "../../shared/cloud-share";
import { type PublishedPage, type ShareLinkRecordEntry, type ShareLinkRecordStore, shareAccess } from "../cloud-share-links";

interface ShareLinkRecord extends Partial<PublishedPage> {
	shareId: string;
	fingerprint?: string;
	url?: string;
	access?: CloudShareAccess;
	pageFiles?: Record<string, string>;
}

/** The daemon's share-links.json (sessionartifacts.ShareLinks) for tests: the same file format and rules. */
export class FileShareLinkRecords implements ShareLinkRecordStore {
	private records: Record<string, string | ShareLinkRecord> | undefined;
	private writing: Promise<void> = Promise.resolve();
	/** Bumped by every write of a link's record, here; each link keeps the one it was last written at. */
	private writes = 0;
	private writtenAt = new Map<string, number>();

	constructor(private readonly file: string) {}

	async generation(): Promise<number> {
		return this.writes;
	}

	private written(shareId: string): void {
		this.writes += 1;
		this.writtenAt.set(shareId, this.writes);
	}

	async get(key: string): Promise<string | undefined> {
		return asRecord((await this.load())[key])?.shareId;
	}

	async list(): Promise<ShareLinkRecordEntry[]> {
		return Object.entries(await this.load()).flatMap(([key, value]) => {
			const record = asRecord(value);
			return record ? [{ key, ...(record.url ? { url: record.url } : {}), ...(record.access ? { access: record.access } : {}) }] : [];
		});
	}

	async publishedFingerprint(key: string): Promise<string | undefined> {
		return asRecord((await this.load())[key])?.fingerprint;
	}

	async publishedPageFiles(key: string): Promise<Record<string, string> | null | undefined> {
		return asRecord((await this.load())[key])?.pageFiles;
	}

	async publishedPage(key: string): Promise<PublishedPage | undefined> {
		const { pageSha256, uploadedSha256 } = asRecord((await this.load())[key]) ?? {};
		return pageSha256 && uploadedSha256 ? { pageSha256, uploadedSha256 } : undefined;
	}

	async set(key: string, shareId: string, fingerprint?: string, url?: string, access?: CloudShareAccess, pageFiles?: Record<string, string>, page?: PublishedPage): Promise<void> {
		const records = await this.load();
		this.written(shareId);
		records[key] = encodeRecord({ shareId, fingerprint, url, access, pageFiles, ...page });
		await this.save();
	}

	async setAccess(shareId: string, access: CloudShareAccess): Promise<void> {
		const records = await this.load();
		this.written(shareId);
		let changed = false;
		for (const [key, value] of Object.entries(records)) {
			const record = asRecord(value);
			if (record?.shareId !== shareId || record.access === access) continue;
			records[key] = encodeRecord({ ...record, access });
			changed = true;
		}
		if (changed) await this.save();
	}

	async adopt(to: string, from: string): Promise<void> {
		const records = await this.load();
		if (to === from || records[to] !== undefined || records[from] === undefined) return;
		records[to] = records[from];
		delete records[from];
		await this.save();
	}

	async syncLinks(baseUrl: string, shares: CloudShareLink[], since?: number): Promise<void> {
		const byId = new Map(shares.map((share) => [share.id, share]));
		const records = await this.load();
		let changed = false;
		for (const [key, value] of Object.entries(records)) {
			const record = asRecord(value);
			if (!record || recordBaseUrl(key) !== baseUrl) continue;
			// Written here after the list was requested: the list is older than the record.
			if (since !== undefined && (this.writtenAt.get(record.shareId) ?? 0) > since) continue;
			const share = byId.get(record.shareId);
			const active = share && !share.revokedAt ? share : undefined;
			const url = active ? artifactShareUrl(active) : undefined;
			const access = active ? shareAccess(active) : undefined;
			if (record.url === url && record.access === access) continue;
			records[key] = encodeRecord({ ...record, url, access });
			changed = true;
		}
		if (changed) await this.save();
	}

	async forgetShare(shareId: string): Promise<void> {
		const records = await this.load();
		this.written(shareId);
		let changed = false;
		for (const [key, record] of Object.entries(records)) {
			if (asRecord(record)?.shareId === shareId) {
				delete records[key];
				changed = true;
			}
		}
		if (changed) await this.save();
	}

	private async load(): Promise<Record<string, string | ShareLinkRecord>> {
		if (this.records) return this.records;
		try {
			const parsed: unknown = JSON.parse(await fs.readFile(this.file, "utf8"));
			this.records = isRecordMap(parsed) ? parsed : {};
		} catch {
			this.records = {};
		}
		return this.records;
	}

	// Writes are serialized and atomic: a crash leaves the old file or the new.
	private save(): Promise<void> {
		const snapshot = JSON.stringify(this.records ?? {});
		this.writing = this.writing.then(async () => {
			await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
			const temporary = `${this.file}.${process.pid}.tmp`;
			await fs.writeFile(temporary, snapshot, { mode: 0o600 });
			await fs.rename(temporary, this.file);
		}).catch(() => undefined);
		return this.writing;
	}
}

// Writes only the fields it knows.
function encodeRecord({ shareId, fingerprint, url, access, pageFiles, pageSha256, uploadedSha256 }: ShareLinkRecord): string | ShareLinkRecord {
	const hasPageFiles = pageFiles !== undefined && Object.keys(pageFiles).length > 0;
	if (!fingerprint && !url && !access && !hasPageFiles && !pageSha256) return shareId;
	return {
		shareId,
		...(fingerprint ? { fingerprint } : {}),
		...(url ? { url } : {}),
		...(access ? { access } : {}),
		...(hasPageFiles ? { pageFiles } : {}),
		...(pageSha256 ? { pageSha256, uploadedSha256 } : {}),
	};
}

function recordBaseUrl(key: string): string | undefined {
	try {
		const parts: unknown = JSON.parse(key);
		return Array.isArray(parts) && typeof parts[0] === "string" ? parts[0] : undefined;
	} catch {
		return undefined;
	}
}

function asRecord(value: string | ShareLinkRecord | undefined): ShareLinkRecord | undefined {
	return typeof value === "string" ? { shareId: value } : value;
}

function isRecordMap(value: unknown): value is Record<string, string | ShareLinkRecord> {
	return typeof value === "object" && value !== null && !Array.isArray(value) &&
		Object.values(value).every((record) => typeof record === "string" || (
			typeof record === "object" && record !== null && typeof (record as ShareLinkRecord).shareId === "string" &&
			((record as ShareLinkRecord).fingerprint === undefined || typeof (record as ShareLinkRecord).fingerprint === "string") &&
			((record as ShareLinkRecord).url === undefined || typeof (record as ShareLinkRecord).url === "string") &&
			((record as ShareLinkRecord).access === undefined || (record as ShareLinkRecord).access === "restricted" || (record as ShareLinkRecord).access === "anyone") &&
			isPageFiles((record as ShareLinkRecord).pageFiles)
		));
}

function isPageFiles(value: unknown): boolean {
	return value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value) &&
		Object.values(value).every((fingerprint) => typeof fingerprint === "string"));
}

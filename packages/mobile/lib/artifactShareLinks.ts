import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ArtifactsBackend } from "./artifactsBackend";
import { shareLinkUrl, verifiedShareLink } from "./artifactPublish";
import type { SessionArtifact } from "./artifacts";
import { forgetOnCloudAccountChange } from "./cloud/accountCaches";
import type { CloudClient } from "./cloud/client";
import type { CloudArtifactShareList } from "./cloud/types";

// Which link the phone last published each file to, and the person's link
// list from Orchestrator Cloud. A record is only a hint: a file shows a link
// only when the person's own list has it active (see verifiedShareLink).

const RECORDS_KEY = "ao.artifactShareLinks.v2";
/** v1 also held links guessed for Cloud files by name and content, which can be another session's. */
const OLD_RECORDS_KEY = "ao.artifactShareLinks.v1";
/** How the key of a Cloud file's record starts (see recordKey and cloudArtifactsBackend's key). */
const CLOUD_RECORD_PREFIX = '["[\\"cloud\\",';
/** Per link the phone published a page to: each file the page used, with its SHA-256 then. */
const PAGE_FILES_KEY = "ao.artifactSharePageFiles.v1";
/** How long a read of the person's links is reused before asking again. */
const LIST_TTL_MS = 30_000;

type Records = Record<string, string>;
type PageFileRecords = Record<string, Record<string, string>>;

let records: Promise<Records> | null = null;
let pageFiles: Promise<PageFileRecords> | null = null;
/** Bumped when the records are forgotten, so a write begun before then can't bring them back. */
let generation = 0;

/** Pass to a record write, read when the work behind it began: the write is dropped if the records were forgotten since. */
export function shareRecordsGeneration(): number {
	return generation;
}

let writes: Promise<unknown> = Promise.resolve();
/** Runs each read, merge and save of the records after the last, so none overwrites another's change. */
function serially(write: () => Promise<void>): Promise<void> {
	const run = writes.then(write);
	writes = run.catch(() => undefined);
	return run;
}

function recordKey(host: string, sessionId: string, path: string): string {
	return JSON.stringify([host, sessionId, path]);
}

export function hasSessionShareRecords(all: Records, host: string, sessionId: string): boolean {
	const prefix = JSON.stringify([host, sessionId]).slice(0, -1) + ",";
	return Object.keys(all).some((key) => key.startsWith(prefix));
}

async function readRecords(key: string): Promise<Records | null> {
	const raw = await AsyncStorage.getItem(key);
	const parsed: unknown = raw ? JSON.parse(raw) : null;
	return parsed && typeof parsed === "object" ? parsed as Records : null;
}

/** v1's records but the Cloud ones, where a guess can't be told from a publish. */
async function readOldRecords(): Promise<Records> {
	const old = await readRecords(OLD_RECORDS_KEY) ?? {};
	return Object.fromEntries(Object.entries(old).filter(([key]) => !key.startsWith(CLOUD_RECORD_PREFIX)));
}

/** The phone's publish records; an unreadable store reads as none. */
export function loadShareRecords(): Promise<Records> {
	records ??= readRecords(RECORDS_KEY).then((found) => found ?? readOldRecords()).catch(() => ({}));
	return records;
}

async function saveRecords(next: Records): Promise<void> {
	records = Promise.resolve(next);
	await AsyncStorage.setItem(RECORDS_KEY, JSON.stringify(next)).catch(() => undefined);
}

/**
 * The link the phone last published this file to, by its path or a path it
 * had before a rename. A former path another of the session's files now has
 * (currentPaths) is that file's: a new file at a renamed file's old path keeps
 * the link, as publishing it would update that same document.
 */
export function recordedShareId(all: Records, host: string, sessionId: string, artifact: Pick<SessionArtifact, "path" | "previousPaths">, currentPaths: ReadonlySet<string>): string | undefined {
	const former = [...(artifact.previousPaths ?? [])].reverse().filter((path) => !currentPaths.has(path));
	for (const path of [artifact.path, ...former]) {
		const id = all[recordKey(host, sessionId, path)];
		if (id) return id;
	}
	return undefined;
}

/** The files each page link was published with, by link id; an unreadable store reads as none. */
export function loadSharePageFiles(): Promise<PageFileRecords> {
	pageFiles ??= AsyncStorage.getItem(PAGE_FILES_KEY)
		.then((raw) => {
			const parsed: unknown = raw ? JSON.parse(raw) : {};
			return parsed && typeof parsed === "object" ? parsed as PageFileRecords : {};
		})
		.catch(() => ({}));
	return pageFiles;
}

async function savePageFiles(next: PageFileRecords): Promise<void> {
	pageFiles = Promise.resolve(next);
	await AsyncStorage.setItem(PAGE_FILES_KEY, JSON.stringify(next)).catch(() => undefined);
}

/** Records the link a file was published to and, for a page, the files it went with. */
export function recordShare(host: string, sessionId: string, path: string, shareId: string, { since, files }: { since: number; files?: Record<string, string> }): Promise<void> {
	return serially(async () => {
		const all = await loadShareRecords();
		if (since !== generation) return;
		await saveRecords({ ...all, [recordKey(host, sessionId, path)]: shareId });
		const { [shareId]: _previous, ...others } = await loadSharePageFiles();
		if (since !== generation) return;
		await savePageFiles(files ? { ...others, [shareId]: files } : others);
	});
}

/** Drops every record of a link, once it is unpublished. */
export function forgetShare(shareId: string): Promise<void> {
	const since = generation;
	return serially(async () => {
		const all = await loadShareRecords();
		if (since !== generation) return;
		await saveRecords(Object.fromEntries(Object.entries(all).filter(([, id]) => id !== shareId)));
		const { [shareId]: _published, ...others } = await loadSharePageFiles();
		if (since !== generation) return;
		await savePageFiles(others);
	});
}

/** Forgets every record, when the account that published them signs out or gives way to another. */
export function forgetShareRecords(): Promise<void> {
	generation++;
	records = Promise.resolve({});
	pageFiles = Promise.resolve({});
	// After any write already under way, so its save can't land after the removal.
	return serially(async () => {
		await Promise.all([AsyncStorage.removeItem(RECORDS_KEY), AsyncStorage.removeItem(OLD_RECORDS_KEY), AsyncStorage.removeItem(PAGE_FILES_KEY)]);
	});
}

let list: { baseUrl: string; at: number; value: Promise<CloudArtifactShareList | null> } | null = null;
forgetOnCloudAccountChange(() => {
	list = null;
});

/**
 * The person's links, read at most every LIST_TTL_MS; null where they can't
 * be read (signed out, offline, a control plane without links), which shows
 * no link on any file.
 */
export function readShareList(client: CloudClient, { fresh = false }: { fresh?: boolean } = {}): Promise<CloudArtifactShareList | null> {
	const now = Date.now();
	if (!fresh && list && list.baseUrl === client.baseUrl && now - list.at < LIST_TTL_MS) return list.value;
	const value = client.listArtifactShares().catch(() => null);
	list = { baseUrl: client.baseUrl, at: now, value };
	return value;
}

/** Forgets the cached list after publishing, unpublishing or changing a link. */
export function invalidateShareList(): void {
	list = null;
}

/**
 * Each file with shareUrl set only where the person's own Cloud list has the
 * link: one the phone recorded publishing, or the one the machine reports
 * (reportedShareUrl) when it is exactly one of those. `shares` null (signed
 * out, unreadable) shows no link on any file.
 */
export function verifyShareLinks(
	files: readonly SessionArtifact[],
	shares: CloudArtifactShareList | null,
	all: Records,
	host: string,
	sessionId: string,
): SessionArtifact[] {
	const currentPaths = new Set(files.map((file) => file.path));
	return files.map((file) => {
		const { shareUrl: _unverified, shareAccess: _access, ...rest } = file;
		const link = shares ? verifiedShareLink(shares.shares, { recordedShareId: recordedShareId(all, host, sessionId, file, currentPaths), machineUrl: file.reportedShareUrl }) : undefined;
		// A link with no access stated is from a control plane without private links: anyone.
		return link ? { ...rest, shareUrl: shareLinkUrl(link), shareAccess: link.access ?? "anyone" } : rest;
	});
}

/**
 * A machine's backend whose files show only links the person's own Cloud list
 * has: the URL the machine reports is a claim anything on that machine could
 * have written, so it counts only when it matches. `readShares` gives null
 * when the list can't be read, which shows no link.
 */
export function withVerifiedShareLinks(backend: ArtifactsBackend, readShares: () => Promise<CloudArtifactShareList | null>): ArtifactsBackend {
	const verifyLinks = async (sessionId: string, files: SessionArtifact[]) => {
		const [shares, all] = await Promise.all([readShares(), loadShareRecords()]);
		return verifyShareLinks(files, shares, all, backend.key, sessionId);
	};
	return {
		...backend,
		list: async (sessionId, signal) => verifyLinks(sessionId, await backend.list(sessionId, signal)),
		verifyLinks,
	};
}

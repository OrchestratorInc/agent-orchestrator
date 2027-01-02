import { useCallback, useEffect, useState } from "react";
import type { ArtifactAssetLoader } from "../artifactPageInliner";
import { resolveArtifactReference } from "../artifactPageInliner";
import { isSafeArtifactPath, parseArtifacts, sortArtifacts } from "../artifacts";
import type { ArtifactsBackend, ArtifactSource } from "../artifactsBackend";
import { parseVersion, parseVersionSummaries } from "../artifactVersions";
import { hasSessionShareRecords, loadShareRecords, verifyShareLinks } from "../artifactShareLinks";
import { forgetOnCloudAccountChange } from "./accountCaches";
import type { CloudClient } from "./client";
import type { CloudArtifactShareList } from "./types";
import { cloudErrorMessage } from "./errors";
import { request } from "../request";
import { AoError } from "../../../shared/telemetry/ao-error";

const ARTIFACT_FILE_TIMEOUT_MS = 30_000;

// A cloud session's artifacts, as the desktop shows them (useCloudArtifacts,
// CloudArtifactFrame): the control plane lists them, and their files load
// from a signed prefix that needs no header, good for ten minutes. A web view
// loads a page from it as it is, which keeps the control plane's sandboxing
// and lets the page's own links work.

type Access = { root: string; expiresAt: number; galleryScope: object };
type Entry = { key: string; access?: Access; pending?: Promise<Access>; listeners: Set<() => void>; renewedAt?: number };

// Keyed by API, organization and session but not account: the client is the
// same for every account. So the whole map is forgotten when the account
// changes, and an answer that arrives after that is not kept.
const entries = new Map<string, Entry>();
/** Access this close to expiry is renewed before a new load uses it. */
const RENEW_MARGIN_MS = 30_000;
/** At most one renewal for a refused load in this long, so a file that stays refused cannot loop. */
const RENEW_COOLDOWN_MS = 10_000;

function entryFor(client: CloudClient, orgId: string, sessionId: string): Entry {
	const key = JSON.stringify([client.baseUrl, orgId, sessionId]);
	let entry = entries.get(key);
	if (!entry) {
		entry = { key, listeners: new Set() };
		entries.set(key, entry);
	}
	return entry;
}

/** False once the account changed after the entry was made. */
function current(entry: Entry): boolean {
	return entries.get(entry.key) === entry;
}

function usable(access: Access | undefined): Access | undefined {
	return access && access.expiresAt - Date.now() > RENEW_MARGIN_MS ? access : undefined;
}

/** Forget every session's access: on sign-out and an account switch, and in tests. */
export function clearCloudArtifactAccess() {
	const previous = [...entries.values()];
	entries.clear();
	for (const entry of previous) entry.listeners.forEach((listener) => listener());
}
forgetOnCloudAccountChange(clearCloudArtifactAccess);

/**
 * The session's signed files prefix: the one held while it is good, else a
 * new one (one request however many ask at once). `renew` asks for a new one
 * whatever is held, for a load that was refused.
 */
export async function cloudArtifactAccess(client: CloudClient, orgId: string, sessionId: string, { renew = false }: { renew?: boolean } = {}): Promise<Access> {
	const entry = entryFor(client, orgId, sessionId);
	if (!renew) {
		const held = usable(entry.access);
		if (held) return held;
	}
	if (entry.pending) return entry.pending;
	const pending = client.createArtifactAccess(orgId, sessionId).then((answer) => {
		// Asked under an account that has since changed: keep none of it, and
		// answer with access asked under the current one.
		if (!current(entry)) return cloudArtifactAccess(client, orgId, sessionId);
		const expiresAt = Date.parse(answer.expiresAt);
		const access = { galleryScope: {}, root: `${client.baseUrl}${answer.filesPrefix.endsWith("/") ? answer.filesPrefix : `${answer.filesPrefix}/`}`, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 9 * 60_000 };
		entry.access = access;
		entry.pending = undefined;
		for (const listener of entry.listeners) listener();
		return access;
	}, (cause: unknown) => {
		entry.pending = undefined;
		if (!current(entry)) return cloudArtifactAccess(client, orgId, sessionId);
		throw cause;
	});
	entry.pending = pending;
	return pending;
}

/**
 * The signed prefix for a screen: read at mount (a fresh one when the held one
 * is nearly spent), then kept, so the files on screen keep their addresses
 * and their image cache. It changes only when a load is refused and `renew`
 * fetches another, which every screen of the session then takes.
 */
export function useCloudArtifactAccess(client: CloudClient, orgId: string | undefined, sessionId: string, enabled: boolean): { root?: string; error?: string; renew(): void } {
	const entry = enabled && orgId && sessionId ? entryFor(client, orgId, sessionId) : undefined;
	const [granted, setGranted] = useState<{ entry: Entry; root: string }>();
	const [error, setError] = useState<string>();
	useEffect(() => {
		setGranted(undefined);
		setError(undefined);
		if (!entry || !orgId) return;
		// An answer for an earlier organization, session or account, or one that
		// lands after the screen closed, is dropped.
		let wanted = true;
		const take = () => { if (wanted) setGranted(current(entry) && entry.access ? { entry, root: entry.access.root } : undefined); };
		entry.listeners.add(take);
		cloudArtifactAccess(client, orgId, sessionId).then(take, (cause: unknown) => { if (wanted) setError(cloudErrorMessage(cause)); });
		return () => {
			wanted = false;
			entry.listeners.delete(take);
		};
	}, [client, entry, orgId, sessionId]);
	const renew = useCallback(() => {
		if (!orgId || !sessionId) return;
		const entry = entryFor(client, orgId, sessionId);
		if (entry.renewedAt && Date.now() - entry.renewedAt < RENEW_COOLDOWN_MS) return;
		entry.renewedAt = Date.now();
		void cloudArtifactAccess(client, orgId, sessionId, { renew: true }).catch(() => {});
	}, [client, orgId, sessionId]);
	return { root: granted && granted.entry === entry ? granted.root : undefined, error, renew };
}

function escapedPath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

/** The control plane's refusals in its own words; a status left on them would read as a machine's. */
async function inCloudWords<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (cause) {
		if (cause instanceof Error && cause.name === "AbortError") throw cause;
		throw new Error(cloudErrorMessage(cause), { cause });
	}
}

/** The person's links, or null where they can't be read: the files list all the same. */
async function readShareLinks(client: CloudClient, signal?: AbortSignal): Promise<CloudArtifactShareList | null> {
	try {
		return await client.listArtifactShares(signal);
	} catch (cause) {
		if (cause instanceof Error && cause.name === "AbortError") throw cause;
		return null;
	}
}

function cloudArtifactKey(client: CloudClient, orgId: string) {
	return JSON.stringify(["cloud", client.baseUrl, orgId]);
}

export function cloudArtifactListing(client: CloudClient, orgId: string, sessionId: string, canChange: boolean, gallery = false) {
	const key = cloudArtifactKey(client, orgId);
	let previous: {
		page: Awaited<ReturnType<CloudClient["listSessionArtifacts"]>>;
		unshared?: ReturnType<typeof sortArtifacts>;
	} | undefined;
	const read = (signal?: AbortSignal) => inCloudWords(async () => {
		const saved = canChange ? loadShareRecords() : Promise.resolve({});
		const [page, records, shares] = await Promise.all([
			gallery ? client.listSessionArtifacts(orgId, sessionId, signal, { previous: previous?.page }) : client.listSessionArtifacts(orgId, sessionId, signal),
			saved,
			saved.then((all) => !signal?.aborted && hasSessionShareRecords(all, key, sessionId) ? readShareLinks(client, signal) : null),
		]);
		if (!shares && previous?.page === page && previous.unshared) return previous.unshared;
		const files = sortArtifacts(verifyShareLinks(parseArtifacts(page.artifacts, true), shares, records, key, sessionId));
		if (gallery && !signal?.aborted) previous = { page, unshared: shares ? undefined : files };
		return files;
	});
	let pending: { controller: AbortController; result: ReturnType<typeof read> } | undefined;
	return {
		prepare() {
			const controller = new AbortController();
			const result = read(controller.signal);
			void result.catch(() => {});
			pending = { controller, result };
			return () => {
				if (pending?.controller === controller) pending = undefined;
				controller.abort();
			};
		},
		list(_sessionId: string, signal?: AbortSignal) {
			if (!pending) return read(signal);
			const { controller, result } = pending;
			pending = undefined;
			const abort = () => controller.abort();
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort);
			return result.finally(() => signal?.removeEventListener("abort", abort));
		},
	};
}

export function cloudArtifactsBackend({ client, orgId, sessionId, root, canChange, renew, list }: {
	client: CloudClient;
	orgId: string;
	sessionId: string;
	/** The signed files prefix, ending in a slash. */
	root: string;
	canChange: boolean;
	renew(): void;
	list?: ArtifactsBackend["list"];
}): ArtifactsBackend {
	const urlOf = (path: string, at = root) => isSafeArtifactPath(path) ? `${at}${escapedPath(path)}` : undefined;
	/**
	 * One file, read by `read` inside the request's deadline (a stalled body
	 * gives up with it); a refused load asks once for fresh access and tries
	 * again with it.
	 */
	const fetchFile = async <T,>(path: string, read: (response: Response) => Promise<T>, signal?: AbortSignal): Promise<T> => {
		const url = urlOf(path);
		if (!url) throw new AoError("CLOUD_ARTIFACT_PATH_INVALID", "This artifact's path can't be opened.");
		const load = (at: string) => request(at, { signal, timeoutMs: ARTIFACT_FILE_TIMEOUT_MS }, async (response) => {
			if (response.status === 401 || response.status === 403) return { refused: true as const };
			if (response.status === 404) throw new AoError("CLOUD_ARTIFACT_GONE", "That file is no longer in this session's artifacts.");
			if (!response.ok) throw new AoError("CLOUD_ARTIFACT_SEND_FAILED", `Orchestrator Cloud couldn't send this file (${response.status}).`);
			return { refused: false as const, value: await read(response) };
		});
		let loaded = await load(url);
		if (loaded.refused) {
			const fresh = await cloudArtifactAccess(client, orgId, sessionId, { renew: true });
			loaded = await load(urlOf(path, fresh.root)!);
			if (loaded.refused) throw new AoError("CLOUD_ARTIFACT_REFUSED", "Orchestrator Cloud refused this file.");
		}
		return loaded.value;
	};
	const readText = (response: Response) => response.text();
	const imageSource = (path: string, version?: string): ArtifactSource | undefined => {
		const url = urlOf(path);
		// The version (its modified time) is what makes a rewritten image load again.
		return url ? { uri: version ? `${url}?v=${encodeURIComponent(version)}` : url } : undefined;
	};
	const assetLoader = (_sessionId: string, signal?: AbortSignal): ArtifactAssetLoader => ({
		text: (path) => fetchFile(path, readText, signal).catch((error) => { if (signal) throw error; return undefined; }),
		asset: async (path, maxBytes) => {
			try {
				const read = await fetchFile(path, async (response) => {
					const declared = Number(response.headers.get("content-length"));
					if (declared > maxBytes) {
						void response.body?.cancel().catch(() => {});
						return { declared };
					}
					return { blob: await response.blob() };
				}, signal);
				if (!read.blob) return { uri: "", bytes: read.declared };
				const blob = read.blob;
				if (blob.size > maxBytes) return { uri: "", bytes: blob.size };
				const uri = await new Promise<string>((resolve, reject) => {
					const reader = new FileReader();
					reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("unreadable"));
					reader.onerror = () => reject(reader.error ?? new Error("unreadable"));
					reader.readAsDataURL(blob);
				});
				return { uri, bytes: blob.size };
			} catch (error) {
				if (signal) throw error;
				return undefined;
			}
		},
	});
	// Not the signed prefix: a renewed one reads the same files, and caches keep them.
	const key = cloudArtifactKey(client, orgId);
	const grant = list ? usable(entryFor(client, orgId, sessionId).access) : undefined;
	return {
		key,
		cloud: true,
		galleryScope: grant?.root === root ? grant.galleryScope : undefined,
		canChange,
		list: list ?? cloudArtifactListing(client, orgId, sessionId, canChange).list,
		text: (_sessionId, path, signal) => fetchFile(path, readText, signal),
		bytes: (_sessionId, path, signal) => fetchFile(path, (response) => response.arrayBuffer(), signal),
		// As written: Cloud writes no theme into a page.
		page: (_sessionId, path, signal) => fetchFile(path, readText, signal),
		imageSource: (_sessionId, path, version) => imageSource(path, version),
		readPreviews: async (paths, signal) => parseArtifacts((await client.readArtifactPreviews(orgId, sessionId, paths, signal)).artifacts, true),
		thumbnailSource: (_sessionId, path, digest) => {
			const url = urlOf(path);
			return url && /^[0-9a-f]{64}$/.test(digest) ? { uri: `${url}?thumbnail=${digest}` } : undefined;
		},
		imageStatus: async (path, signal, thumbnail) => {
			const url = urlOf(path);
			if (!url) return 404;
			const source = thumbnail ? `${url}?thumbnail=${encodeURIComponent(thumbnail)}` : url;
			return (await request(source, { method: "HEAD", signal, cache: "no-store" })).status;
		},
		webSource: (_sessionId, path) => {
			const uri = urlOf(path);
			return uri ? { uri } : undefined;
		},
		// The signed address needs no header, so a native player or download reads it as a web view does.
		streamSource: (_sessionId, path, version) => imageSource(path, version),
		markdownImageSource: (_sessionId, documentPath, url, versionOf) => {
			const trimmed = url.trim();
			if (/^(https?:|data:)/i.test(trimmed)) return { uri: trimmed };
			const path = resolveArtifactReference(documentPath, trimmed, sessionId);
			return path ? imageSource(path, versionOf?.(path)) : undefined;
		},
		assetLoader,
		remove: (_sessionId, path) => inCloudWords(() => client.deleteSessionArtifact(orgId, sessionId, path)),
		versions: (_sessionId, path, signal) => inCloudWords(async () => parseVersionSummaries((await client.listArtifactVersions(orgId, sessionId, path, signal)).versions)),
		version: (_sessionId, path, version, signal) => inCloudWords(async () => {
			const parsed = parseVersion(await client.getArtifactVersion(orgId, sessionId, path, version, signal));
			if (!parsed) throw new Error("This version couldn't be read.");
			return parsed;
		}),
		restore: (_sessionId, path, version) => inCloudWords(async () => { await client.restoreArtifactVersion(orgId, sessionId, path, version); }),
		renew,
	};
}

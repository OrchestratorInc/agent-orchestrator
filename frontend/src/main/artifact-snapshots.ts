/**
 * The disk cache of artifact preview images, and the queue that fills it.
 *
 * Cards load a cached image through the snapshot scheme, which `get` answers
 * from disk; `request` renders what is missing, and each artifact once however
 * many cards ask. Work made ahead of a card waits for every card.
 * Files live under the app data dir and are pruned oldest-read first, so the
 * cache stays bounded.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { IpcMain, Protocol } from "electron";
import { fileMediaKind } from "../../../packages/shared/files/file-formats";
import {
	ARTIFACT_SNAPSHOT_RETRY_MS,
	ARTIFACT_SNAPSHOT_SCHEME,
	ARTIFACT_SNAPSHOT_VERSION,
	type ArtifactSnapshotIdentity,
	type ArtifactSnapshotJob,
	DEFAULT_ARTIFACT_SNAPSHOT_SIZE,
	isAccountBoundSnapshot,
	LOCAL_SNAPSHOT_HOST,
	parseArtifactSnapshotFile,
	parseArtifactSnapshotJob,
	parseArtifactSnapshotUrl,
} from "../shared/artifact-snapshot";

/** The most the cache keeps; the oldest-read files go first. */
export const SNAPSHOT_CACHE_MAX_BYTES = 150 * 1024 * 1024;
export const SNAPSHOT_CACHE_MAX_FILES = 4_000;
/** A snapshot that failed is not tried again for this long. */
export const SNAPSHOT_RETRY_MS = ARTIFACT_SNAPSHOT_RETRY_MS;
/** More than this waiting in the queue and the oldest request is dropped, so a long scroll cannot pile up work. */
export const SNAPSHOT_MAX_QUEUED = 64;
/** The most work made ahead that waits; the oldest request is dropped. */
const SNAPSHOT_MAX_AHEAD = 50;
/** A cached file named before its file's id led the name: a deleted file's could not be found, so they are not used. */
const UNNAMED_SNAPSHOT = /^[0-9a-f]{40}\.webp$/;
const PRUNE_EVERY_WRITES = 25;
/** The account-bound folder: Cloud sessions' snapshots and other hosts', both reached only while signed in. */
const CLOUD_FOLDER = "cloud";
/** Names the account the Cloud folder belongs to (a hash of its user id), so another account never sees its files. */
const OWNER_FILE = "cloud-owner";
/** A pause after each render, so a long queue leaves the app room to draw and scroll. */
export const SNAPSHOT_GAP_MS = 50;

export type SnapshotFile = Pick<ArtifactSnapshotIdentity, "hostId" | "cloud" | "sessionId" | "path">;
export type SnapshotRenderer = (job: ArtifactSnapshotJob) => Promise<Buffer>;

/** A file with nothing to draw: asked again it would only fail again, so it is not retried until the app restarts. */
export class SnapshotUnavailableError extends Error {
	readonly code: string = "SNAPSHOT_UNAVAILABLE_ERROR";
}

/** A render that did not happen because nothing is left to show it (the app window closed): not held against its file. */
export class SnapshotCancelledError extends Error {
	readonly code: string = "SNAPSHOT_CANCELLED_ERROR";
}

/** What `request` answers when the request was pushed out of a full queue: not a failure, ask again later. */
export const SNAPSHOT_DROPPED = "dropped" as const;
export type SnapshotResult = Buffer | null | typeof SNAPSHOT_DROPPED;

export type ArtifactSnapshotStore = ReturnType<typeof createArtifactSnapshotStore>;

/**
 * The cache file name for a job: the same file, version, theme and shape share one. URLs are left out, as they carry ports and tokens that change between launches.
 * A 16:9 snapshot names no shape, so the files cached before there were others still match.
 */
export function artifactSnapshotKey(snapshot: ArtifactSnapshotIdentity): string {
	const identity: Array<number | string> = [ARTIFACT_SNAPSHOT_VERSION, snapshot.hostId ?? "", snapshot.cloud?.orgId ?? "", snapshot.sessionId, snapshot.path, snapshot.updatedAt, snapshot.theme, snapshot.styleTheme];
	if (snapshot.size && snapshot.size !== DEFAULT_ARTIFACT_SNAPSHOT_SIZE) identity.push(snapshot.size);
	return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 40);
}

/** Leads the names of all of a file's snapshots, so deleting the file finds every version, theme and shape. */
function snapshotFileId(file: SnapshotFile): string {
	return createHash("sha256").update(JSON.stringify([file.hostId ?? LOCAL_SNAPSHOT_HOST, file.cloud?.orgId ?? "", file.sessionId, file.path])).digest("hex").slice(0, 16);
}

const snapshotName = (snapshot: ArtifactSnapshotIdentity) => `${snapshotFileId(snapshot)}-${artifactSnapshotKey(snapshot)}`;

/** A card of one of these shows only an icon until its picture is made; the others draw their content meanwhile. */
function showsIconMeanwhile(job: ArtifactSnapshotJob): boolean {
	return job.kind === "html" || ["pdf", "video"].includes(fileMediaKind(job.path) ?? "");
}

export function createArtifactSnapshotStore(options: {
	directory: string;
	render: SnapshotRenderer;
	/** A second window's renderer, for a card that would wait on the first; it takes no work made ahead. */
	spareRender?: SnapshotRenderer;
	gapMs?: number;
	now?: () => number;
}) {
	const { directory } = options;
	const now = options.now ?? Date.now;
	const gapMs = options.gapMs ?? SNAPSHOT_GAP_MS;
	// Cloud snapshots live in their own folder so signing out can remove them all at once.
	const cloudDirectory = path.join(directory, CLOUD_FOLDER);
	const fileFor = (key: string, cloud: boolean) => path.join(cloud ? cloudDirectory : directory, `${key}.webp`);
	const inFlight = new Map<string, Promise<SnapshotResult>>();
	const failedAt = new Map<string, number>();
	type Waiting = { key: string; urgent: boolean; start: (render: SnapshotRenderer) => void; drop: () => void };
	// Oldest first; the newest request is at the end.
	const waiting: Waiting[] = [];
	const waitingAhead: Waiting[] = [];
	// One render at a time each: starting a job unmounts the previous one's preview in that
	// renderer's window, so two at once in one would wipe each other mid-render.
	const renderers = options.spareRender ? [options.render, options.spareRender] : [options.render];
	const idle = new Set(renderers);
	// The last word on a file changed or deleted while the app runs: the version still wanted, or none.
	const discarded = new Map<string, { keep?: string }>();
	let writes = 0;
	// Bumped whenever the Cloud snapshots are cleared or change owner, so a render that began for an
	// earlier account is not written after it.
	let cloudEpoch = 0;
	// The account the Cloud folder belongs to, once known: until then (and when signed out) no Cloud snapshot is served or made.
	let cloudOwner: string | undefined;
	let bindSeq = 0;
	let binding: Promise<void> = Promise.resolve();
	// Cloud writes in flight, which a clear waits for so none lands after it.
	const cloudWrites = new Set<Promise<void>>();
	const ownerFile = path.join(directory, OWNER_FILE);
	let pruning: Promise<void> | undefined;

	async function read(key: string, cloud: boolean): Promise<Buffer | null> {
		try {
			const bytes = await fs.readFile(fileFor(key, cloud));
			// Reading marks the file as recent for pruning; a failure to is harmless.
			const at = new Date();
			void fs.utimes(fileFor(key, cloud), at, at).catch(() => undefined);
			return bytes;
		} catch {
			return null;
		}
	}

	async function write(key: string, bytes: Buffer, cloud: boolean): Promise<void> {
		const target = fileFor(key, cloud);
		await fs.mkdir(path.dirname(target), { recursive: true });
		const staging = `${target}.${process.pid}.tmp`;
		await fs.writeFile(staging, bytes);
		await fs.rename(staging, target);
		writes += 1;
		if (writes % PRUNE_EVERY_WRITES === 0) void prune();
	}

	/** Removes the oldest-read files until the cache is within its limits. */
	function prune(): Promise<void> {
		pruning ??= (async () => {
			try {
				const listed = await Promise.all([directory, cloudDirectory].map(async (folder) => {
					const names = await fs.readdir(folder).catch(() => [] as string[]);
					return Promise.all(names.filter((name) => name.endsWith(".webp") || name.endsWith(".tmp")).map(async (name) => {
						const file = path.join(folder, name);
						try {
							const stat = await fs.stat(file);
							return { file, size: stat.size, at: stat.mtimeMs };
						} catch {
							return undefined;
						}
					}));
				}));
				const files = listed.flat().filter((entry): entry is { file: string; size: number; at: number } => entry !== undefined);
				// A staging file left by a crash is garbage once it is not being written.
				const unnamed = (file: string) => UNNAMED_SNAPSHOT.test(path.basename(file));
				const stale = files.filter((entry) => unnamed(entry.file) || (entry.file.endsWith(".tmp") && now() - entry.at > 60_000));
				await Promise.all(stale.map((entry) => fs.rm(entry.file, { force: true })));
				const kept = files.filter((entry) => entry.file.endsWith(".webp") && !unnamed(entry.file)).sort((x, y) => x.at - y.at);
				let bytes = kept.reduce((total, entry) => total + entry.size, 0);
				let count = kept.length;
				for (const entry of kept) {
					if (bytes <= SNAPSHOT_CACHE_MAX_BYTES && count <= SNAPSHOT_CACHE_MAX_FILES) break;
					await fs.rm(entry.file, { force: true });
					bytes -= entry.size;
					count -= 1;
				}
			} catch {
				// A cache that cannot be pruned still works.
			} finally {
				pruning = undefined;
			}
		})();
		return pruning;
	}

	/** Deletes the Cloud folder once the writes already under way have finished, so none recreates it. */
	async function clearCloudFiles(): Promise<void> {
		cloudEpoch += 1;
		await Promise.allSettled([...cloudWrites]);
		await fs.rm(cloudDirectory, { recursive: true, force: true });
	}

	/**
	 * Whether the account an account-bound read began for is still the one signed in once it ends:
	 * a sign-out or another account during the read must not get the earlier account's image.
	 */
	function ownerCheck(accountBound: boolean): () => boolean {
		const owner = cloudOwner;
		const epoch = cloudEpoch;
		return () => !accountBound || (epoch === cloudEpoch && owner === cloudOwner);
	}

	/** The newest urgent request, or else the newest: a card asks once it has been on screen a while, so the last to ask is the one being looked at. */
	function takeNext(queue: Waiting[]): Waiting | undefined {
		const urgent = queue.map((entry) => entry.urgent).lastIndexOf(true);
		return queue.splice(urgent, 1)[0];
	}

	function pump(): void {
		for (const render of renderers) {
			if (!idle.has(render)) continue;
			const next = takeNext(waiting) ?? (idle.size === renderers.length ? takeNext(waitingAhead) : undefined);
			if (!next) return;
			idle.delete(render);
			next.start(render);
		}
	}

	/** A card asks for work waiting to be made ahead: it waits as a card's from now on. */
	function promote(key: string): void {
		const index = waitingAhead.findIndex((entry) => entry.key === key);
		if (index < 0) return;
		waiting.push(...waitingAhead.splice(index, 1));
		pump();
	}

	function enqueue(job: ArtifactSnapshotJob, key: string, ahead: boolean): Promise<SnapshotResult> {
		const cloud = isAccountBoundSnapshot(job);
		const epoch = cloudEpoch;
		const signedOut = () => cloud && (epoch !== cloudEpoch || cloudOwner === undefined);
		const fileId = snapshotFileId(job);
		const known = discarded.get(fileId);
		const checkCurrent = () => {
			const latest = discarded.get(fileId);
			if (latest !== known && latest?.keep !== job.updatedAt) throw new SnapshotCancelledError("the file changed or was deleted");
		};
		return new Promise((resolve) => {
			(ahead ? waitingAhead : waiting).push({
				key,
				urgent: showsIconMeanwhile(job),
				drop: () => resolve(SNAPSHOT_DROPPED),
				start: (render) => {
					void (async () => {
						try {
							if (signedOut()) throw new Error("signed out before the render began");
							checkCurrent();
							const bytes = await render(job);
							if (signedOut()) throw new Error("signed out during the render");
							const writing = write(key, bytes, cloud);
							if (cloud) {
								cloudWrites.add(writing);
								const done = () => void cloudWrites.delete(writing);
								writing.then(done, done);
							}
							await writing;
							try {
								checkCurrent();
							} catch (error) {
								await fs.rm(fileFor(key, cloud), { force: true });
								throw error;
							}
							failedAt.delete(key);
							resolve(bytes);
						} catch (error) {
							if (!(error instanceof SnapshotCancelledError)) failedAt.set(key, error instanceof SnapshotUnavailableError ? Number.POSITIVE_INFINITY : now());
							resolve(null);
						} finally {
							if (gapMs > 0) await new Promise((wait) => setTimeout(wait, gapMs));
							idle.add(render);
							pump();
						}
					})();
				},
			});
			// The oldest request goes first when too many wait.
			while (waiting.length > SNAPSHOT_MAX_QUEUED) waiting.shift()?.drop();
			while (waitingAhead.length > SNAPSHOT_MAX_AHEAD) waitingAhead.shift()?.drop();
			pump();
		});
	}

	return {
		/** The image already cached for the snapshot, or null. */
		async get(snapshot: ArtifactSnapshotIdentity): Promise<Buffer | null> {
			const accountBound = isAccountBoundSnapshot(snapshot);
			if (accountBound && cloudOwner === undefined) return null;
			const stillOwner = ownerCheck(accountBound);
			const bytes = await read(snapshotName(snapshot), accountBound);
			return stillOwner() ? bytes : null;
		},
		/**
		 * The job's image, rendered if it is not cached yet; null when it cannot be rendered,
		 * SNAPSHOT_DROPPED when the queue was full and the request should be made again.
		 * `ahead` is for a file no card shows yet.
		 */
		async request(job: ArtifactSnapshotJob, { ahead = false }: { ahead?: boolean } = {}): Promise<SnapshotResult> {
			const accountBound = isAccountBoundSnapshot(job);
			if (accountBound && cloudOwner === undefined) return null;
			const key = snapshotName(job);
			const stillOwner = ownerCheck(accountBound);
			const cached = await read(key, accountBound);
			if (cached) return stillOwner() ? cached : null;
			const existing = inFlight.get(key);
			if (existing) {
				if (!ahead) promote(key);
				return existing;
			}
			const failed = failedAt.get(key);
			if (failed !== undefined && now() - failed < SNAPSHOT_RETRY_MS) return null;
			const pending = enqueue(job, key, ahead);
			inFlight.set(key, pending);
			void pending.finally(() => {
				if (inFlight.get(key) === pending) inFlight.delete(key);
			});
			return pending;
		},
		prune,
		/**
		 * Drops every request still waiting, each answering as dropped, for when nothing is left to
		 * show the result (the app window closed): the queue must not go on opening windows. A render
		 * already under way finishes or fails by itself.
		 */
		cancel(): void {
			for (const entry of [...waiting.splice(0), ...waitingAhead.splice(0)]) entry.drop();
		},
		/**
		 * Tells the store a file changed to version `keep`, or, without one, was deleted. A render of any
		 * other version still under way is not kept. A deleted file's snapshots are removed; an edited
		 * file's earlier one stays, for a card to show until the new one is ready.
		 */
		async discard(file: SnapshotFile, keep?: string): Promise<void> {
			const fileId = snapshotFileId(file);
			discarded.set(fileId, { keep });
			if (keep !== undefined) return;
			const folder = isAccountBoundSnapshot(file) ? cloudDirectory : directory;
			const names = await fs.readdir(folder).catch(() => [] as string[]);
			await Promise.all(names.filter((name) => UNNAMED_SNAPSHOT.test(name) || (name.startsWith(`${fileId}-`) && name.endsWith(".webp"))).map((name) => fs.rm(path.join(folder, name), { force: true })));
		},
		/** Deletes every Cloud snapshot, for a sign-out: nothing of an account's content stays on disk. */
		async clearCloud(): Promise<void> {
			cloudOwner = undefined;
			bindSeq += 1;
			await clearCloudFiles();
			await fs.rm(ownerFile, { force: true });
		},
		/**
		 * Tells the store which account is signed in, or null for none. The Cloud folder belongs to
		 * one account: when it was left by another (or by none), it is deleted first, and Cloud
		 * snapshots are served only once that has worked. A failed delete leaves the old owner on
		 * record, so the next call (a restart, a new sign-in) tries again, and rejects so the caller can report it.
		 */
		bindCloudAccount(userId: string | null): Promise<void> {
			const owner = userId ? createHash("sha256").update(userId).digest("hex").slice(0, 32) : "";
			// The same account again, with nothing pending (a session refresh says so too): nothing changes, and
			// Cloud renders under way and requests keep going. While a bind is pending the owner is unset, so
			// that never counts as settled, and a lost or different account always takes the full path.
			if (owner && cloudOwner === owner) return Promise.resolve();
			const seq = (bindSeq += 1);
			cloudOwner = undefined;
			cloudEpoch += 1;
			const run = binding.then(async () => {
				const recorded = ((await fs.readFile(ownerFile, "utf8").catch(() => "")) ?? "").trim();
				if (recorded !== owner) {
					await clearCloudFiles();
					if (owner) {
						await fs.mkdir(directory, { recursive: true });
						await fs.writeFile(ownerFile, owner);
					} else {
						await fs.rm(ownerFile, { force: true });
					}
				}
				if (seq === bindSeq && owner) cloudOwner = owner;
			});
			binding = run.catch(() => undefined);
			return run;
		},
	};
}

/** Answers the renderer's request to render a missing snapshot: true once it is cached, false when it failed, null when a full queue dropped it. */
export function registerArtifactSnapshotIpc(deps: { ipcMain: Pick<IpcMain, "handle">; store: Pick<ArtifactSnapshotStore, "request" | "discard"> }): void {
	deps.ipcMain.handle("artifactSnapshot:request", async (_event, value: unknown, ahead: unknown) => {
		const job = parseArtifactSnapshotJob(value);
		if (!job) return false;
		const result = await deps.store.request(job, { ahead: ahead === true });
		return result === SNAPSHOT_DROPPED ? null : result !== null;
	});
	deps.ipcMain.handle("artifactSnapshot:discard", async (_event, value: unknown, keep: unknown) => {
		const file = parseArtifactSnapshotFile(value);
		if (file && (keep === undefined || typeof keep === "string")) await deps.store.discard(file, keep);
	});
}

/**
 * Serves cached snapshots to the cards' <img>s, so a cached card costs one image load and no
 * script. A snapshot that is not cached yet is a 404, which the card answers by drawing live.
 * The image never changes for a URL (the URL names the file's version and theme), so it may be
 * kept, unless it belongs to the signed-in account; a miss may not, as the next visit may find the
 * image rendered.
 */
export function registerArtifactSnapshotProtocol(deps: { protocol: Pick<Protocol, "handle">; store: Pick<ArtifactSnapshotStore, "get"> }): void {
	deps.protocol.handle(ARTIFACT_SNAPSHOT_SCHEME, async (request) => {
		const snapshot = parseArtifactSnapshotUrl(request.url);
		const bytes = snapshot ? await deps.store.get(snapshot) : null;
		if (!bytes) return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
		// An account's image is never kept by the browser: its URL names no account, so a cached copy
		// would outlive a sign-out without this handler being asked.
		const accountBound = Boolean(snapshot && isAccountBoundSnapshot(snapshot));
		return new Response(new Uint8Array(bytes), {
			headers: { "content-type": "image/webp", "cache-control": accountBound ? "no-store" : "max-age=31536000, immutable" },
		});
	});
}

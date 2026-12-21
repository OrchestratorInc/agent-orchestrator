/**
 * Copies a moving session's artifact files to and from Orchestrator Cloud.
 *
 * It runs in the main process because the sign-in token stays here and the
 * files are streamed, never held whole. A copy never fails the move: each
 * file that does not arrive is named with a reason, and its source is never
 * changed or deleted.
 */

import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { IpcMain } from "electron";
import type {
	CloudMoveArtifactFile,
	MoveArtifactFile,
	MoveArtifactLeft,
	MoveArtifactsDownload,
	MoveArtifactsDownloaded,
	MoveArtifactsProgress,
	MoveArtifactsUpload,
	MoveArtifactsUploaded,
} from "../shared/cloud-move-artifacts";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { pinnedTargetUrl } from "./cloud-cp-proxy";
import type { ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import { contentHoldsSecret, secretPathKind } from "./cloud-folder-push";
import { CloudShareError, openResolved, resolveShareFile, VERSIONS_DIR, type ResolvedShareFile } from "./cloud-share";

const API = "/api/cloud/v1/orgs";
const CHUNK = 256 * 1024;
/** The most files one import takes. */
export const MAX_MOVE_ARTIFACT_FILES = 10_000;
const CONCURRENCY = 3;
const ATTEMPTS = 3;
/** Times the list is declared again because files changed or the import expired. */
const ROUNDS = 3;
/** Files in a row that fail on the network before the rest are left: the connection is gone. */
const GIVE_UP_AFTER = 4;
/** A transfer that moves no bytes for this long has stalled. */
const IDLE_MS = 60_000;
/** How long Cloud may take to check and store a file once all of it arrived. */
const ANSWER_MS = 5 * 60_000;
/** Free space kept on the disk the files download to. */
const SPACE_MARGIN = 256 * 1024 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Where a file from outside the session's worktree goes in its Cloud artifacts. */
export const LOCAL_FILES_DIR = "local-files/";
/** The largest file from outside the worktree a move copies; the daemon lists larger ones as staying. */
export const MAX_LOCAL_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SECRET_CHECK_BYTES = 1024 * 1024;

/**
 * A file from outside the session's worktree, checked again here before any
 * of it is read: the daemon chose it, and a secret or an oversized file is
 * refused whatever the renderer asks.
 */
export async function resolveLocalFile(file: MoveArtifactFile): Promise<ResolvedShareFile> {
	const localPath = file.localPath ?? "";
	if (!path.isAbsolute(localPath) || localPath.includes("\0") || !file.path.startsWith(LOCAL_FILES_DIR)) {
		throw new CloudShareError("invalid_file", "Not a file this move copies.");
	}
	let realPath: string;
	try {
		realPath = await fs.realpath(localPath);
	} catch {
		throw new CloudShareError("file_missing", "The file is no longer available.");
	}
	const kinds = [secretPathKind(localPath), secretPathKind(realPath)];
	if (kinds.includes("secret")) throw new CloudShareError("secret", "The file holds credentials.");
	const stat = await fs.stat(realPath);
	if (!stat.isFile()) throw new CloudShareError("invalid_file", "Only files can be copied.");
	if (stat.size > MAX_LOCAL_FILE_BYTES) throw new CloudShareError("too_large", "The file is over the size limit.");
	if (kinds.includes("content")) {
		const holdsSecret = stat.size > MAX_SECRET_CHECK_BYTES || contentHoldsSecret(realPath, await fs.readFile(realPath, "utf8"));
		if (holdsSecret) throw new CloudShareError("secret", "The file holds credentials.");
	}
	return { realPath, name: path.basename(realPath), relativePath: file.path, size: stat.size, dev: stat.dev, ino: stat.ino };
}

export interface MoveArtifactsDeps {
	controlPlaneUrl: ControlPlaneUrlResolver;
	getCredential: () => Promise<{ token: string; userId: string } | null>;
	/** The daemon's data directory, which holds every session's artifacts. */
	dataDir: () => string;
	fetch?: typeof fetch;
	wait?: (ms: number) => Promise<void>;
}

interface RunOptions {
	signal: AbortSignal;
	onProgress?: (progress: Omit<MoveArtifactsProgress, "requestId">) => void;
}

/** A refusal by Cloud, or no answer (status 0). */
class TransferError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

function transient(error: unknown): boolean {
	return !(error instanceof TransferError) || error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
}

function reasonOf(error: unknown): string {
	if (error instanceof TransferError) return error.code || `http_${error.status}`;
	return "unreachable";
}

async function refusal(response: Response): Promise<TransferError> {
	const body = (await response.json().catch(() => null)) as { code?: unknown; message?: unknown } | null;
	return new TransferError(response.status, typeof body?.code === "string" ? body.code : "", typeof body?.message === "string" ? body.message : `Orchestrator Cloud answered ${response.status}.`);
}

/** Counts finished bytes, with a retried file's partial bytes taken back. */
class Progress {
	private done = 0;
	private last = 0;

	constructor(private readonly total: number, private readonly report?: RunOptions["onProgress"]) {}

	add(bytes: number): void {
		this.done += bytes;
		if (Date.now() - this.last < 200 && this.done < this.total) return;
		this.last = Date.now();
		this.report?.({ doneBytes: Math.min(this.done, this.total), totalBytes: this.total });
	}
}

/** Aborts when no bytes move for a while; sending() switches to waiting for the answer. */
function stallGuard(outer: AbortSignal): { signal: AbortSignal; moved: () => void; sent: () => void; end: () => void } {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout>;
	const arm = (ms: number) => {
		clearTimeout(timer);
		timer = setTimeout(() => controller.abort(new TransferError(0, "stalled", "The transfer stalled.")), ms);
	};
	arm(IDLE_MS);
	return { signal: AbortSignal.any([outer, controller.signal]), moved: () => arm(IDLE_MS), sent: () => arm(ANSWER_MS), end: () => clearTimeout(timer) };
}

async function forEachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) await run(items[next++]!);
	}));
}

export function createMoveArtifacts(deps: MoveArtifactsDeps) {
	const fetchImpl: typeof fetch = deps.fetch ?? ((input, init) => fetch(input, init));
	const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

	const url = (baseUrl: string, apiPath: string, method: string) => pinnedTargetUrl({ baseUrl, path: apiPath, method }, deps.controlPlaneUrl);

	const authorization = async (account: string): Promise<string> => {
		const credential = await deps.getCredential();
		if (!credential?.token) throw new TransferError(401, "signed_out", "Sign in to Orchestrator Cloud.");
		if (credential.userId !== account) throw new TransferError(403, "account_changed", "Another Orchestrator Cloud account is signed in.");
		return `Bearer ${credential.token}`;
	};

	/** Runs one request again after a failure that may pass, waiting longer each time. */
	const retried = async <T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> => {
		for (let attempt = 1; ; attempt++) {
			try {
				return await run();
			} catch (error) {
				signal.throwIfAborted();
				if (attempt >= ATTEMPTS || !transient(error)) throw error;
				await wait(1000 * 2 ** (attempt - 1));
				signal.throwIfAborted();
			}
		}
	};

	const json = async <T>(account: string, baseUrl: string, method: string, apiPath: string, body: unknown, signal: AbortSignal): Promise<T> =>
		retried(signal, async () => {
			const response = await fetchImpl(await url(baseUrl, apiPath, method), {
				method,
				headers: { Authorization: await authorization(account), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
			});
			if (!response.ok) throw await refusal(response);
			return (await response.json()) as T;
		});

	async function upload(input: MoveArtifactsUpload, { signal, onProgress }: RunOptions): Promise<MoveArtifactsUploaded> {
		const left: MoveArtifactLeft[] = [];
		const leave = (file: MoveArtifactFile, reason: string) => left.push({ path: file.path, size: file.size, reason });
		const resolve = (file: MoveArtifactFile) => (file.localPath ? resolveLocalFile(file) : resolveShareFile(deps.dataDir(), input.sessionId, file.path));
		// The agent's deliverables first, should there be more files than an import takes.
		const ordered = [...input.files].sort((a, b) => Number(b.registered ?? false) - Number(a.registered ?? false));
		type Entry = { file: MoveArtifactFile; size: number; sha256: string; mtimeMs: number };
		const entries = new Map<string, Entry>();
		// Cloud names paths in NFC, whatever form this disk uses.
		const keyOf = (name: string) => name.normalize("NFC");
		const names = new Set<string>();
		const wanted = ordered.filter((file) => {
			const fresh = !names.has(keyOf(file.path));
			if (!fresh) leave(file, "duplicate_path");
			names.add(keyOf(file.path));
			return fresh;
		});
		for (const file of wanted.splice(MAX_MOVE_ARTIFACT_FILES)) leave(file, "too_many_files");

		/** Reads and hashes a file as it is now; false when it cannot move. */
		const read = async (file: MoveArtifactFile): Promise<boolean> => {
			entries.delete(keyOf(file.path));
			try {
				const handle = await openResolved(await resolve(file));
				try {
					const stat = await handle.stat();
					const hash = createHash("sha256");
					const buffer = Buffer.alloc(1 << 20);
					for (;;) {
						signal.throwIfAborted();
						const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
						if (bytesRead === 0) break;
						hash.update(buffer.subarray(0, bytesRead));
					}
					entries.set(keyOf(file.path), { file, size: stat.size, sha256: hash.digest("hex"), mtimeMs: stat.mtimeMs });
					return true;
				} finally {
					await handle.close();
				}
			} catch (error) {
				signal.throwIfAborted();
				leave(file, error instanceof CloudShareError ? error.code : "unreadable");
				return false;
			}
		};
		await forEachLimited(wanted, CONCURRENCY, async (file) => void (await read(file)));

		const none = (reason: string): MoveArtifactsUploaded => {
			for (const entry of entries.values()) leave(entry.file, reason);
			return { left };
		};
		let importId = input.importId;
		/** Declares the files and returns the entries still to upload; refused ones are left. */
		const declare = async (): Promise<Entry[]> => {
			const body = {
				files: [...entries.values()].map(({ file, size, sha256, mtimeMs }) => ({
					path: file.path, size, sha256, modifiedAt: new Date(mtimeMs).toISOString(), ...(file.registered ? { registered: true } : {}),
				})),
			};
			const put = () => json<{ missing: string[]; skipped?: { path: string; reason: string }[] }>(
				input.account, input.baseUrl, "PUT", `${API}/${encodeURIComponent(input.orgId)}/artifact-imports/${importId}`, body, signal);
			const answer = await put().catch((error: unknown) => {
				if (!(error instanceof TransferError && error.status === 409)) throw error;
				importId = randomUUID();
				return put();
			});
			for (const skip of answer.skipped ?? []) {
				const entry = entries.get(keyOf(skip.path));
				// A duplicate in another Unicode form keeps the one Cloud took.
				if (!entry || entry.file.path !== skip.path) continue;
				entries.delete(keyOf(skip.path));
				leave(entry.file, skip.reason);
			}
			return answer.missing.flatMap((name) => entries.get(keyOf(name)) ?? []);
		};

		const send = async (entry: Entry, progress: Progress): Promise<void> => {
			const handle = await openResolved(await resolve(entry.file));
			const guard = stallGuard(signal);
			let counted = 0;
			try {
				const stat = await handle.stat();
				if (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) throw new TransferError(422, "checksum_mismatch", "The file changed.");
				let position = 0;
				const body = new ReadableStream<Uint8Array>({
					async pull(controller) {
						const buffer = new Uint8Array(CHUNK);
						const { bytesRead } = await handle.read(buffer, 0, CHUNK, position);
						guard.moved();
						if (bytesRead === 0) {
							guard.sent();
							controller.close();
							return;
						}
						position += bytesRead;
						counted += bytesRead;
						progress.add(bytesRead);
						controller.enqueue(buffer.subarray(0, bytesRead));
					},
				}, { highWaterMark: 0 });
				const target = `${API}/${encodeURIComponent(input.orgId)}/artifact-imports/${importId}/files?path=${encodeURIComponent(entry.file.path)}`;
				const response = await fetchImpl(await url(input.baseUrl, target, "PUT"), {
					method: "PUT",
					headers: { Authorization: await authorization(input.account), "Content-Type": "application/octet-stream", "Content-Length": String(entry.size) },
					// An empty stream would be sent chunked, which Cloud refuses.
					...(entry.size === 0 ? { body: new Uint8Array(0) } : { body, duplex: "half" }),
					redirect: "error",
					signal: guard.signal,
				} as RequestInit);
				if (!response.ok) throw await refusal(response);
				await response.body?.cancel().catch(() => undefined);
			} catch (error) {
				progress.add(-counted);
				throw error;
			} finally {
				guard.end();
				await handle.close().catch(() => undefined);
			}
		};

		try {
			let reported: Progress | undefined;
			for (let round = 0; round < ROUNDS; round++) {
				if (entries.size === 0) return { left };
				const missing = await declare();
				if (entries.size === 0) return { left };
				if (missing.length === 0) return { importId, left };
				if (!reported) {
					const all = [...entries.values()].reduce((sum, entry) => sum + entry.size, 0);
					reported = new Progress(all, onProgress);
					// What an earlier try already uploaded.
					reported.add(all - missing.reduce((sum, entry) => sum + entry.size, 0));
				}
				const progress = reported;
				let failedInARow = 0;
				await forEachLimited(missing, CONCURRENCY, async (entry) => {
					const drop = (reason: string) => {
						entries.delete(keyOf(entry.file.path));
						leave(entry.file, reason);
					};
					if (failedInARow >= GIVE_UP_AFTER) return drop("unreachable");
					try {
						await retried(signal, () => send(entry, progress));
						failedInARow = 0;
					} catch (error) {
						signal.throwIfAborted();
						// The next round declares the file as it is now.
						if (error instanceof TransferError && ["artifact_import_size_mismatch", "checksum_mismatch"].includes(error.code)) return void (await read(entry.file));
						if (error instanceof TransferError && error.code === "artifact_import_file_not_found") return;
						if (error instanceof CloudShareError) return drop(error.code);
						if (transient(error)) failedInARow++;
						drop(reasonOf(error));
					}
				});
			}
			// A create needs every declared file to have arrived, so the ones that
			// never did are taken out of the import.
			for (let round = 0; round < 2 && entries.size > 0; round++) {
				const missing = await declare();
				if (missing.length === 0) return entries.size > 0 ? { importId, left } : { left };
				for (const entry of missing) {
					entries.delete(keyOf(entry.file.path));
					leave(entry.file, "upload_failed");
				}
			}
			return none("upload_failed");
		} catch (error) {
			signal.throwIfAborted();
			return none(reasonOf(error));
		}
	}

	async function download(input: MoveArtifactsDownload, { signal, onProgress }: RunOptions): Promise<MoveArtifactsDownloaded> {
		const root = path.join(deps.dataDir(), "move-artifacts");
		const staged = path.join(root, input.moveId);
		const partial = path.join(root, `${input.moveId}.part`);
		const left: MoveArtifactLeft[] = [];
		const files: MoveArtifactsDownloaded["files"] = [];
		const leave = (file: MoveArtifactFile, reason: string) => left.push({ path: file.path, size: file.size, reason });
		const resolve = (file: MoveArtifactFile) => (file.localPath ? resolveLocalFile(file) : resolveShareFile(deps.dataDir(), input.sessionId, file.path));

		const names = new Set<string>();
		const wanted: CloudMoveArtifactFile[] = [];
		for (const file of input.files) {
			// Most disks here read two names that differ only in case or Unicode form as one file.
			const name = file.path.normalize("NFC").toLowerCase();
			if (!safeRelativePath(file.path)) leave(file, "invalid_path");
			else if (names.has(name)) leave(file, "duplicate_path");
			else {
				names.add(name);
				wanted.push(file);
			}
		}
		const target = (file: CloudMoveArtifactFile) => path.join(staged, ...file.path.split("/"));
		const total = wanted.reduce((sum, file) => sum + file.size, 0);
		const progress = new Progress(total, onProgress);

		const todo: CloudMoveArtifactFile[] = [];
		try {
			await fs.mkdir(staged, { recursive: true, mode: 0o700 });
			await fs.mkdir(partial, { recursive: true, mode: 0o700 });
			await clearOldMoves(root, input.moveId);
			for (const file of wanted) {
				signal.throwIfAborted();
				if (await matches(target(file), file)) {
					files.push({ path: file.path, registered: file.registered === true });
					progress.add(file.size);
				} else todo.push(file);
			}
			const free = await fs.statfs(staged).then((stats) => stats.bavail * stats.bsize, () => Number.POSITIVE_INFINITY);
			if (free < todo.reduce((sum, file) => sum + file.size, 0) + SPACE_MARGIN) {
				for (const file of todo) leave(file, "disk_full");
				return { files, left };
			}

			let access: { prefix: string; until: number } | undefined;
			const filesPrefix = async (): Promise<string> => {
				if (access && access.until > Date.now() + 60_000) return access.prefix;
				const answer = await json<{ filesPrefix: string; expiresAt: string }>(
					input.account, input.baseUrl, "POST", `${API}/${encodeURIComponent(input.orgId)}/sessions/${encodeURIComponent(input.sessionId)}/artifacts/access`, undefined, signal);
				access = { prefix: answer.filesPrefix, until: Date.parse(answer.expiresAt) };
				return access.prefix;
			};
			const fetchFile = async (file: CloudMoveArtifactFile): Promise<void> => {
				const prefix = await filesPrefix();
				const guard = stallGuard(signal);
				const part = path.join(partial, randomUUID());
				let counted = 0;
				let output: fs.FileHandle | undefined;
				try {
					// The prefix is the permission: the token is not sent along.
					const response = await fetchImpl(await url(input.baseUrl, prefix + file.path.split("/").map(encodeURIComponent).join("/"), "GET"), { signal: guard.signal });
					if (!response.ok) {
						// An expired prefix: the next try asks for another.
						if (response.status === 401 || response.status === 403) {
							access = undefined;
							await response.body?.cancel().catch(() => undefined);
							throw new TransferError(0, "access_expired", "The files' access expired.");
						}
						throw await refusal(response);
					}
					output = await fs.open(part, "wx", 0o600);
					const hash = createHash("sha256");
					for await (const chunk of (response.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })) as unknown as AsyncIterable<Uint8Array>) {
						guard.moved();
						counted += chunk.byteLength;
						if (counted > file.size) break;
						hash.update(chunk);
						await output.writeFile(chunk);
						progress.add(chunk.byteLength);
					}
					await output.close();
					output = undefined;
					if (counted !== file.size || hash.digest("hex") !== file.sha256) throw new TransferError(0, "checksum_mismatch", "The file did not arrive whole.");
					const when = new Date(file.modifiedAt ?? Number.NaN);
					if (!Number.isNaN(when.getTime())) await fs.utimes(part, when, when).catch(() => undefined);
					await fs.mkdir(path.dirname(target(file)), { recursive: true, mode: 0o750 });
					await fs.rename(part, target(file));
				} catch (error) {
					progress.add(-Math.min(counted, file.size));
					throw error;
				} finally {
					guard.end();
					await output?.close().catch(() => undefined);
					await fs.rm(part, { force: true }).catch(() => undefined);
				}
			};

			let failedInARow = 0;
			await forEachLimited(todo, CONCURRENCY, async (file) => {
				if (failedInARow >= GIVE_UP_AFTER) return void leave(file, "unreachable");
				try {
					await retried(signal, () => fetchFile(file));
					failedInARow = 0;
					files.push({ path: file.path, registered: file.registered === true });
				} catch (error) {
					signal.throwIfAborted();
					if (transient(error)) failedInARow++;
					leave(file, reasonOf(error));
				}
			});
			return { files, left };
		} catch (error) {
			signal.throwIfAborted();
			// The folder could not be made or read: nothing more arrives.
			const settled = new Set([...files, ...left].map((file) => file.path));
			for (const file of wanted) if (!settled.has(file.path)) leave(file, reasonOf(error));
			return { files, left };
		} finally {
			await fs.rm(partial, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	return { upload, download };
}

/** A slash-separated path that stays in its folder and names a file on every system. */
function safeRelativePath(name: string): boolean {
	if (name === "" || name.includes("\\") || name.includes("\0") || path.win32.isAbsolute(name) || /^[A-Za-z]:/.test(name)) return false;
	const segments = name.split("/");
	return segments[0] !== VERSIONS_DIR && segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

async function matches(full: string, file: CloudMoveArtifactFile): Promise<boolean> {
	const stat = await fs.lstat(full).catch(() => undefined);
	if (!stat?.isFile() || stat.size !== file.size) return false;
	const hash = createHash("sha256");
	const handle = await fs.open(full, "r");
	try {
		for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
	} finally {
		await handle.close();
	}
	return hash.digest("hex") === file.sha256;
}

/** Downloads of moves that never finished are dropped after a week; Cloud still has the files. */
async function clearOldMoves(root: string, keep: string): Promise<void> {
	for (const name of await fs.readdir(root).catch(() => [] as string[])) {
		if (name === keep || name === `${keep}.part`) continue;
		const stat = await fs.stat(path.join(root, name)).catch(() => undefined);
		if (stat && Date.now() - stat.mtimeMs > 7 * 24 * 60 * 60_000) await fs.rm(path.join(root, name), { recursive: true, force: true }).catch(() => undefined);
	}
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function transferInput(value: unknown, ids: string[]): Record<string, unknown> {
	const input = record(value);
	const invalid = ["requestId", "orgId", "sessionId", ...ids].some((name) => typeof input[name] !== "string" || !ID.test(input[name] as string)) ||
		typeof input.baseUrl !== "string" || typeof input.account !== "string" || input.account === "" || !Array.isArray(input.files) ||
		input.files.some((file) => typeof record(file).path !== "string" || !Number.isSafeInteger(record(file).size) ||
			(record(file).localPath !== undefined && typeof record(file).localPath !== "string"));
	if (invalid) throw new AoError("CLOUD_MOVE_ARTIFACTS_INVALID", "Not a session's artifact files.");
	return input;
}

export interface MoveArtifactsSender {
	isDestroyed(): boolean;
	send(channel: string, ...args: unknown[]): void;
}

export const MOVE_ARTIFACTS_PROGRESS_CHANNEL = "cloudMove:artifactsProgress";

export function registerCloudMoveArtifactsIpc(
	ipcMain: Pick<IpcMain, "handle" | "on">,
	deps: MoveArtifactsDeps & { trustedSender: (sender: unknown) => boolean },
): void {
	const transfers = createMoveArtifacts(deps);
	const running = new Map<string, AbortController>();
	const run = <I extends { requestId: string }, O>(ids: string[], start: (input: I, options: RunOptions) => Promise<O>) =>
		async (event: { sender: MoveArtifactsSender }, value: unknown): Promise<O> => {
			if (!deps.trustedSender(event.sender)) throw new AoError("CLOUD_MOVE_UNTRUSTED_SENDER", "Moving artifact files is only available from the app window.");
			const input = transferInput(value, ids) as unknown as I;
			const controller = new AbortController();
			running.set(input.requestId, controller);
			try {
				return await start(input, {
					signal: controller.signal,
					onProgress: (progress) => {
						if (!event.sender.isDestroyed()) event.sender.send(MOVE_ARTIFACTS_PROGRESS_CHANNEL, { requestId: input.requestId, ...progress });
					},
				});
			} finally {
				running.delete(input.requestId);
			}
		};
	ipcMain.handle("cloudMove:uploadArtifacts", run<MoveArtifactsUpload, MoveArtifactsUploaded>(["importId"], transfers.upload));
	ipcMain.handle("cloudMove:downloadArtifacts", run<MoveArtifactsDownload, MoveArtifactsDownloaded>(["moveId"], transfers.download));
	ipcMain.on("cloudMove:cancelArtifacts", (event: { sender: MoveArtifactsSender }, requestId) => {
		if (deps.trustedSender(event.sender) && typeof requestId === "string") running.get(requestId)?.abort();
	});
}

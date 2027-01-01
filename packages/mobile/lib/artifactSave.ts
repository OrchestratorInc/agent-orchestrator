import { requireOptionalNativeModule } from "expo";
import { Directory, File, Paths } from "expo-file-system";
import { AoError } from "../../shared/telemetry/ao-error";
import { formatArtifactSize, type SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { downloadStatus } from "./cloud/attachmentFiles";
import { UnreachableError, userFacingError } from "./connectionError";
import { HELD_WAIT_MS } from "./heldBackend";

/**
 * `modules/file-export`: the system's own save screen, as the desktop's Save
 * dialog. iOS shows Save to Files; Android shows Save as (ACTION_CREATE_DOCUMENT),
 * which starts where the system picks (Downloads, in testing). Resolves true once
 * saved, false when cancelled.
 */
type FileExportModule = { saveAsync(fileUri: string, name: string): Promise<boolean> };

// Optional: a binary built before the module existed has none, and offers no Download.
const fileExport = requireOptionalNativeModule<FileExportModule>("AOFileExport");

/**
 * Where a file waits between its download and the save screen, in the app's
 * own cache. Emptied after every save, and again before the next one starts: a
 * copy left behind (the app closed on the save screen, or a delete that failed)
 * is removed then, if the system has not purged the cache first.
 */
const SAVES_DIRECTORY = "artifact-saves";

/**
 * How long a download runs before the person is told it is under way. Most
 * artifacts arrive sooner and go straight to the save screen, so no message is
 * left behind: an Android snackbar cannot be taken down once it shows.
 */
export const SLOW_DOWNLOAD_MS = 600;

/** The largest file Download brings to the phone: 1 GB. */
export const MAX_ARTIFACT_SAVE_BYTES = 1024 * 1024 * 1024;

/** Room a save leaves free on the phone, so it never takes the last of its storage. */
export const SAVE_SPACE_RESERVE_BYTES = 256 * 1024 * 1024;

/** A file over MAX_ARTIFACT_SAVE_BYTES, or one the phone has no room for. */
export class ArtifactSaveSpaceError extends Error {
	readonly code: string = "ARTIFACT_SAVE_SPACE_ERROR";
	constructor(message: string) {
		super(message);
		this.name = "ArtifactSaveSpaceError";
	}
}

/**
 * Why a file of `size` bytes cannot be saved with `available` bytes free, or
 * undefined when it can. A save holds the file twice for a moment (the
 * downloaded copy, then the saved one) and keeps SAVE_SPACE_RESERVE_BYTES free.
 * An unknown size (undefined) is checked against the reserve alone, and against
 * the limit once downloaded.
 */
export function saveSpaceProblem(size: number | undefined, available: number): string | undefined {
	if (size !== undefined && size > MAX_ARTIFACT_SAVE_BYTES) {
		return `This file is ${sizeLabel(size)}. The phone downloads files up to 1 GB.`;
	}
	return roomProblem((size ?? 0) * 2 + SAVE_SPACE_RESERVE_BYTES, available, "download");
}

/** Why `needed` bytes don't fit in `available`, or undefined when they do. */
function roomProblem(needed: number, available: number, verb: "download" | "save"): string | undefined {
	return available < needed ? `The phone needs ${sizeLabel(needed - available)} more free space to ${verb} this file.` : undefined;
}

/** A size in GB from 1 GB up, else as the artifact list words it. */
function sizeLabel(bytes: number): string {
	const gb = 1024 * 1024 * 1024;
	return bytes >= gb ? `${(bytes / gb).toFixed(1)} GB` : formatArtifactSize(bytes);
}

export type ArtifactSaveResult = "saved" | "cancelled";

/** Whether this build can save an artifact to the phone (see FileExportModule). */
export function canSaveArtifacts(): boolean {
	return fileExport != null;
}

/** A save asked for while another is still downloading or on screen. */
export class ArtifactSaveBusyError extends Error {
	readonly code: string = "ARTIFACT_SAVE_BUSY_ERROR";
	constructor() {
		super("Another file is still downloading.");
		this.name = "ArtifactSaveBusyError";
	}
}

let saving = false;

/**
 * Downloads `artifact` to the phone and opens the system's save screen on it,
 * as the desktop's Download fetches the file and opens its Save dialog. The
 * file waits in the app's cache under its own name (the save screen names the
 * copy after it) and is deleted once the screen closes, saved or not.
 *
 * One save at a time: the save screen is a single system screen. A failure
 * rejects with a message for the person; a refused Cloud download also asks
 * for fresh access, so trying again works. `onSlowDownload` runs once a
 * download is still going after SLOW_DOWNLOAD_MS. A file over the limit, or
 * one the phone has no room for (saveSpaceProblem), rejects with
 * ArtifactSaveSpaceError before it downloads, or right after when it turns
 * out over the limit, or the phone has no room left for the saved copy.
 */
export async function saveArtifactToDevice(backend: ArtifactsBackend, sessionId: string, artifact: Pick<SessionArtifact, "path" | "name" | "size" | "updatedAt">, { onSlowDownload }: { onSlowDownload?: () => void } = {}): Promise<ArtifactSaveResult> {
	if (!fileExport) throw new AoError("ARTIFACT_SAVE_UNSUPPORTED", "This version of the app can't download files. Update it to download them.");
	if (saving) throw new ArtifactSaveBusyError();
	saving = true;
	const directory = new Directory(Paths.cache, SAVES_DIRECTORY);
	try {
		// A copy left by an earlier save (cut short, or its delete failed) goes first.
		clear(directory);
		directory.create({ intermediates: true, idempotent: true });
		// Asking the size and waiting for the connection share one deadline, so a machine
		// that is away holds the lock for HELD_WAIT_MS at most, not once per wait.
		const giveUp = new AbortController();
		const deadline = setTimeout(() => giveUp.abort(), HELD_WAIT_MS);
		let size: number | undefined;
		try {
			// The list gives the size; Cloud's may not, so it is asked (undefined when it cannot say).
			size = artifact.size > 0 ? artifact.size : await backend.size?.(sessionId, artifact.path, giveUp.signal).catch(() => undefined);
			await whenVerified(backend, giveUp.signal);
		} finally {
			clearTimeout(deadline);
		}
		// From here to the download's start nothing waits: the room checked is the room
		// it starts with, and the address and credential are the verified connection's
		// (one taken before a wait may be the last connection's, now another device's).
		const before = saveSpaceProblem(size, Paths.availableDiskSpace);
		if (before) throw new ArtifactSaveSpaceError(before);
		const source = backend.streamSource(sessionId, artifact.path, artifact.updatedAt);
		if (!source) throw new AoError("ARTIFACT_SAVE_PATH_UNREQUESTABLE", "Its path isn't one the phone can request.");
		const slow = onSlowDownload ? setTimeout(onSlowDownload, SLOW_DOWNLOAD_MS) : undefined;
		let downloaded: File;
		try {
			downloaded = await File.downloadFileAsync(source.uri, new File(directory, saveFileName(artifact.name)), { headers: source.headers ?? {}, idempotent: true });
		} catch (cause) {
			throw new AoError("ARTIFACT_SAVE_DOWNLOAD_FAILED", downloadFailure(backend, cause), { cause });
		} finally {
			clearTimeout(slow);
		}
		// Checked again as downloaded, also when the list gave a size: the file may have
		// been rewritten larger since, and one of unknown size was only checked against
		// the reserve. The saved copy still needs room beside the downloaded one.
		const downloadedSize = downloaded.size ?? 0;
		const after = downloadedSize > MAX_ARTIFACT_SAVE_BYTES
			? saveSpaceProblem(downloadedSize, Number.POSITIVE_INFINITY)
			: roomProblem(downloadedSize + SAVE_SPACE_RESERVE_BYTES, Paths.availableDiskSpace, "save");
		if (after) throw new ArtifactSaveSpaceError(after);
		return (await fileExport.saveAsync(downloaded.uri, downloaded.name)) ? "saved" : "cancelled";
	} finally {
		clear(directory);
		saving = false;
	}
}

/**
 * The name the saved copy takes: the artifact's own, without a character no
 * file name may hold. A name of nothing but those (or dots) becomes "artifact".
 */
export function saveFileName(name: string): string {
	// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed.
	const cleaned = name.replace(/[/\\:\u0000-\u001f]/g, "_").trim();
	return /^[._\s]*$/.test(cleaned) ? "artifact" : cleaned;
}

/**
 * Waits for the machine's connection to be verified (see heldBackend) until
 * `giveUp` aborts: a save holds the one-at-a-time lock, so a machine that stays
 * away (or was switched or removed) must end the wait, not keep every later
 * save busy.
 */
async function whenVerified(backend: ArtifactsBackend, giveUp: AbortSignal): Promise<void> {
	if (!backend.whenVerified || (backend.verified?.() ?? false)) return;
	// The deadline may already have passed while the size was asked.
	if (giveUp.aborted) throw new UnreachableError("offline");
	try {
		await backend.whenVerified(giveUp);
	} catch (cause) {
		throw new UnreachableError("offline", { cause });
	}
}

/** Why a download failed, in the person's words. */
function downloadFailure(backend: ArtifactsBackend, cause: unknown): string {
	const status = downloadStatus(cause);
	if (status === 404) return "The file is no longer in this session's artifacts.";
	if ((status === 401 || status === 403) && backend.renew) {
		// Cloud's file address is signed and expires: the next try uses a fresh one.
		backend.renew();
		return "Access to the file expired. Try again.";
	}
	if (status === 401 || status === 403) return "Your machine rejected this phone's password. Re-scan the pairing code on that machine.";
	return userFacingError(cause, "The file didn't download.");
}

function clear(directory: Directory): void {
	try {
		if (directory.exists) directory.delete();
	} catch {
		// Not lost: the next save empties this directory before it starts (see SAVES_DIRECTORY).
	}
}

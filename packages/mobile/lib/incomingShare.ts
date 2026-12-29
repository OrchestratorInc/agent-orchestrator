import * as Application from "expo-application";
import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import { AoError } from "../../shared/telemetry/ao-error";
import { clearSharedPayloads, getResolvedSharedPayloadsAsync, getSharedPayloads, type ResolvedSharePayload, type SharePayload } from "expo-sharing";
import { localPreview } from "./chat/localPreview";
import { shareWaiting } from "./shareLink";
import { MAX_FILE_BYTES, trayFileKey, type PickedSpawnAttachment } from "./spawn-attachments";

const KEPT_FOR_MS = 24 * 60 * 60 * 1000;

export type SharePreview = { key: string; previewUri: string; mimeType: string; name: string };
export type IncomingShare = { text: string; files: PickedSpawnAttachment[] };

export type SharedFile = { name: string; mimeType: string; bytes: number; uri?: string; read?: () => Promise<string> };

/** A share the app copied to a local file, whatever its type: Android types a text file's stream as text. */
function isLocalFile(uri: string | null | undefined): boolean {
	return Boolean(uri && /^file:/i.test(uri));
}

function isText(payload: ResolvedSharePayload): boolean {
	if (payload.shareType !== "url" && isLocalFile(payload.contentUri)) return false;
	if (payload.shareType === "text") return true;
	if (payload.shareType === "url") return !/^file:/i.test(payload.value);
	return !payload.contentUri;
}

function sharedName(payload: ResolvedSharePayload, index: number, mimeType: string): string {
	return payload.originalName || `shared-${index + 1}.${mimeType.split("/")[1]?.split("+")[0] || "bin"}`;
}

/** What a share puts on the New task page: text for the prompt and files to attach, in the order they were shared. */
export async function sharedTask(payloads: readonly ResolvedSharePayload[], keep: (payload: ResolvedSharePayload, name: string, mimeType: string) => Promise<SharedFile>): Promise<IncomingShare> {
	const text: string[] = [];
	const files: PickedSpawnAttachment[] = [];
	for (const [index, payload] of payloads.entries()) {
		if (isText(payload)) {
			const value = payload.value.trim();
			if (value && !text.includes(value)) text.push(value);
			continue;
		}
		const mimeType = payload.contentMimeType || payload.mimeType || "application/octet-stream";
		const file = await keep(payload, sharedName(payload, index, mimeType), mimeType);
		files.push({
			name: file.name,
			mimeType: file.mimeType,
			bytes: file.bytes,
			...(file.uri ? { previewUri: file.uri } : {}),
			readData: file.read ?? (() => Promise.reject(new AoError("SHARE_FILE_UNREADABLE", `Could not read ${file.name}.`))),
		});
	}
	return { text: text.join("\n\n"), files };
}

const KEPT_FOLDER = "shared-into-task";
// Copies older than this run are leftovers.
const startedAt = Date.now();

function keptFolder(): Directory {
	const folder = new Directory(Paths.cache, KEPT_FOLDER);
	folder.create({ intermediates: true, idempotent: true });
	const now = Date.now();
	for (const entry of folder.list()) {
		if (entry instanceof File && now - keptAt(entry) > KEPT_FOR_MS) entry.delete();
	}
	return folder;
}

let keptCount = 0;

/** When a kept file was copied, from its name: a copy can carry the source's older modification time. */
export function keptAt(file: { name: string; modificationTime?: number | null }): number {
	const copied = /^(\d+)-/.exec(file.name);
	return copied ? Number(copied[1]) : file.modificationTime ?? 0;
}

function keepSharedFile(owner: number, folder: () => Directory) {
	return async (payload: ResolvedSharePayload, name: string, mimeType: string): Promise<SharedFile> => {
		if (owner !== generation) return { name, mimeType, bytes: 0 };
		let destination: string | undefined;
		try {
			const source = new File(payload.contentUri ?? payload.value);
			// Providers can misreport the size.
			const bytes = Math.max(payload.contentSize ?? 0, source.size ?? 0);
			if (bytes > MAX_FILE_BYTES || bytes === 0) return { name, mimeType, bytes };
			const kept = new File(folder(), `${Date.now()}-${keptCount++}-${name.replace(/[^\w.-]+/g, "_")}`);
			destination = kept.uri;
			await source.copy(kept);
			return { name, mimeType, bytes: kept.size, uri: kept.uri, read: () => kept.base64() };
		} catch {
			if (destination) forgetSharedFiles([{ previewUri: destination }]);
			return { name, mimeType, bytes: payload.contentSize ?? 1 };
		}
	};
}

/**
 * What was shared, unresolved, when resolving failed: only a shared link can
 * fail to resolve. Its text still reaches the prompt, and the files shared
 * with it are read straight from where the share left them.
 */
export function unresolvedPayloads(payloads: readonly SharePayload[]): ResolvedSharePayload[] {
	return payloads.flatMap((payload): ResolvedSharePayload[] => {
		const typed = payload.shareType === "text" || payload.shareType === "url";
		if (!/^(?:content|file):/i.test(payload.value)) {
			return typed ? [{ value: payload.value, shareType: payload.shareType, mimeType: payload.mimeType } as ResolvedSharePayload] : [];
		}
		return [{
			value: payload.value,
			shareType: typed ? "file" : payload.shareType,
			mimeType: payload.mimeType,
			contentUri: payload.value,
			contentMimeType: payload.mimeType,
			originalName: fileName(payload.value),
		} as ResolvedSharePayload];
	});
}

export function forgetSharedFiles(files: readonly { previewUri?: string }[]): void {
	const folder = new Directory(Paths.cache, KEPT_FOLDER).uri.replace(/\/?$/, "/");
	for (const file of files) {
		if (!file.previewUri?.startsWith(folder)) continue;
		try {
			const kept = new File(file.previewUri);
			if (kept.exists) kept.delete();
		} catch {
			// Already gone.
		}
	}
}

export function sweepSharedFiles(): void {
	try {
		const folder = new Directory(Paths.cache, KEPT_FOLDER);
		if (!folder.exists) return;
		for (const entry of folder.list()) {
			if (entry instanceof File && keptAt(entry) < startedAt) entry.delete();
		}
	} catch {
		// The next share sweeps again.
	}
}

function normalPath(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}

// Another app can send these to make us copy our private files into a draft.
export function reachesIntoApp(value: string, appId: string | null): boolean {
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
	if (scheme === "file") {
		let path: string;
		try {
			path = decodeURIComponent(value.replace(/^file:(?:\/\/[^/]*)?/i, "").split(/[?#]/)[0]);
		} catch {
			return true;
		}
		return !/^\/(?:storage|sdcard|mnt\/sdcard)\//.test(normalPath(path));
	}
	if (scheme === "content") {
		let authority: string;
		try {
			authority = decodeURIComponent(/^content:\/\/([^/?#]*)/i.exec(value)?.[1] ?? "").toLowerCase();
		} catch {
			return true;
		}
		// Android picks the provider by the decoded authority, without any user prefix.
		authority = authority.slice(authority.lastIndexOf("@") + 1);
		const own = appId?.toLowerCase();
		return Boolean(own && (authority === own || authority.startsWith(`${own}.`)));
	}
	return false;
}

function allowedPayload(payload: { value: string }): boolean {
	return Platform.OS !== "android" || !reachesIntoApp(payload.value, Application.applicationId);
}

function holdsFiles(payloads: readonly SharePayload[]): boolean {
	return payloads.some((payload) => (payload.shareType !== "text" && payload.shareType !== "url") || /^(?:content|file):/i.test(payload.value));
}

// The iOS extension stores each file as <uuid>/<original name>.
function fileName(uri: string): string | null {
	if (!/^file:/i.test(uri)) return null;
	try {
		return decodeURIComponent(uri.split(/[?#]/)[0].split("/").pop() ?? "") || null;
	} catch {
		return null;
	}
}

let taking = false;
let generation = 0;

export function shareGeneration(): number {
	return generation;
}

export function forgetPendingShares(): void {
	generation += 1;
	for (const pending of [takeHandedShare(), takeCarriedShare()]) {
		if (pending) forgetSharedFiles(pending.files);
	}
}

function joinShares(held: IncomingShare | null, share: IncomingShare): IncomingShare {
	return held ? { text: [held.text, share.text].filter(Boolean).join("\n\n"), files: [...held.files, ...share.files] } : share;
}

export type TaskShare = IncomingShare & { owner: number };

export function appendTaskShare(held: TaskShare | undefined, share: TaskShare): TaskShare {
	return held?.owner === share.owner ? { ...joinShares(held, share), owner: share.owner } : share;
}

let carried: IncomingShare | null = null;

/** A share read after its sheet closed: the system's copy is gone, so the next sheet shows it. */
export function carryShare(share: IncomingShare): void {
	carried = joinShares(carried, share);
}

/** The share carried over from a sheet that closed, once. */
export function takeCarriedShare(): IncomingShare | null {
	const share = carried;
	carried = null;
	return share;
}

let handed: IncomingShare | null = null;
const handedListeners = new Set<() => void>();

/**
 * Leaves a share already read for a New task page to take, as the share sheet
 * does when New task is picked: the system's copy is gone by then.
 */
export function handOnShare(share: IncomingShare, owner: number): void {
	if (owner !== generation) {
		forgetSharedFiles(share.files);
		return;
	}
	handed = joinShares(handed, share);
	for (const listener of [...handedListeners]) listener();
}

/** The share the sheet handed on, once. */
export function takeHandedShare(): IncomingShare | null {
	const share = handed;
	handed = null;
	return share;
}

/** Calls back whenever the sheet hands a share on, for a New task page that is already open. */
export function onShareHanded(listener: () => void): () => void {
	handedListeners.add(listener);
	return () => {
		handedListeners.delete(listener);
	};
}

// iOS returns each payload's keys in a different order every call.
function shareIdentity(payloads: readonly SharePayload[]): string {
	return JSON.stringify(payloads.map(({ shareType, mimeType, value }) => [shareType, mimeType, value]));
}

/**
 * Reads what was last shared into the app, once: the files are copied out of
 * the share's own cache first, which clearing it empties.
 */
export async function takeIncomingShare(preview?: (images: SharePreview[]) => void): Promise<IncomingShare | null> {
	if (taking) return null;
	const raw = getSharedPayloads();
	if (raw.length === 0) return null;
	taking = true;
	const read = shareIdentity(raw);
	const owner = generation;
	try {
		const allowed = raw.filter(allowedPayload);
		const keys = new Map<string, string[]>();
		if (preview) {
			const images = allowed.slice(0, 8).flatMap((payload) => {
				const { value, mimeType, shareType } = payload;
				if (shareType === "text" || shareType === "url" || (Platform.OS === "android" && !value.startsWith("content://"))) return [];
				const uri = localPreview(value, mimeType, Platform.OS === "android");
				if (!uri || !mimeType) return [];
				if (Platform.OS === "ios") {
					try {
						const size = new File(uri).size;
						if (!size || size > MAX_FILE_BYTES) return [];
					} catch { return []; }
				}
				const key = trayFileKey(payload);
				keys.set(value, [...(keys.get(value) ?? []), key]);
				return [{ key, name: "Shared image", previewUri: uri, mimeType }];
			});
			if (images.length) {
				preview(images);
				if (Platform.OS === "ios") await new Promise((resolve) => setTimeout(resolve, 0));
			}
		}
		// Resolving fetches links: Android only without a file, iOS always.
		const payloads = Platform.OS === "android" && holdsFiles(allowed)
			? (await getResolvedSharedPayloadsAsync().catch(() => unresolvedPayloads(allowed))).filter(allowedPayload)
			: unresolvedPayloads(allowed);
		if (owner !== generation) return null;
		let folder: Directory | undefined;
		const share = await sharedTask(payloads, keepSharedFile(owner, () => (folder ??= keptFolder())));
		if (owner !== generation) {
			forgetSharedFiles(share.files);
			return null;
		}
		// Only carry a view across the copy when the native source still matches.
		payloads.filter((payload) => !isText(payload)).forEach((payload, index) => {
			const key = keys.get(payload.value)?.shift();
			if (key) trayFileKey(share.files[index], key);
		});
		return share.text || share.files.length ? share : null;
	} finally {
		// Clearing empties whatever is shared now, so a share that arrived during
		// this read is kept for the next one instead.
		const newer = shareIdentity(getSharedPayloads()) !== read;
		if (!newer) clearSharedPayloads();
		taking = false;
		if (newer) shareWaiting();
	}
}

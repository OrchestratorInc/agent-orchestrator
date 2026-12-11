import { Directory, File, Paths } from "expo-file-system";
import { clearSharedPayloads, getResolvedSharedPayloadsAsync, getSharedPayloads, type ResolvedSharePayload, type SharePayload } from "expo-sharing";
import { shareWaiting } from "./shareLink";
import { MAX_FILE_BYTES, type PickedSpawnAttachment } from "./spawn-attachments";

const KEPT_FOR_MS = 24 * 60 * 60 * 1000;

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
export function sharedTask(payloads: readonly ResolvedSharePayload[], keep: (payload: ResolvedSharePayload, name: string, mimeType: string) => SharedFile): IncomingShare {
	const text: string[] = [];
	const files: PickedSpawnAttachment[] = [];
	payloads.forEach((payload, index) => {
		if (isText(payload)) {
			const value = payload.value.trim();
			if (value && !text.includes(value)) text.push(value);
			return;
		}
		const mimeType = payload.contentMimeType || payload.mimeType || "application/octet-stream";
		const file = keep(payload, sharedName(payload, index, mimeType), mimeType);
		files.push({
			name: file.name,
			mimeType: file.mimeType,
			bytes: file.bytes,
			...(file.uri ? { previewUri: file.uri } : {}),
			readData: file.read ?? (() => Promise.reject(new Error(`Could not read ${file.name}.`))),
		});
	});
	return { text: text.join("\n\n"), files };
}

function keptFolder(): Directory {
	const folder = new Directory(Paths.cache, "shared-into-task");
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

function keepSharedFile(folder: () => Directory) {
	return (payload: ResolvedSharePayload, name: string, mimeType: string): SharedFile => {
		try {
			const source = new File(payload.contentUri ?? payload.value);
			// A provider with no size reports 0: the copy the share made says how big it is.
			const bytes = payload.contentSize || source.size;
			if (bytes > MAX_FILE_BYTES || bytes === 0) return { name, mimeType, bytes };
			const kept = new File(folder(), `${Date.now()}-${keptCount++}-${name.replace(/[^\w.-]+/g, "_")}`);
			source.copySync(kept);
			return { name, mimeType, bytes: kept.size, uri: kept.uri, read: () => kept.base64() };
		} catch {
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
		} as ResolvedSharePayload];
	});
}

let taking = false;

function joinShares(held: IncomingShare | null, share: IncomingShare): IncomingShare {
	return held ? { text: [held.text, share.text].filter(Boolean).join("\n\n"), files: [...held.files, ...share.files] } : share;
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
export function handOnShare(share: IncomingShare): void {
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

/**
 * Reads what was last shared into the app, once: the files are copied out of
 * the share's own cache first, which clearing it empties.
 */
export async function takeIncomingShare(): Promise<IncomingShare | null> {
	if (taking) return null;
	const raw = getSharedPayloads();
	if (raw.length === 0) return null;
	taking = true;
	const read = JSON.stringify(raw);
	try {
		// A link that can't be fetched fails the whole read; its text still goes in.
		const payloads = await getResolvedSharedPayloadsAsync().catch(() => unresolvedPayloads(raw));
		let folder: Directory | undefined;
		return sharedTask(payloads, keepSharedFile(() => (folder ??= keptFolder())));
	} finally {
		// Clearing empties whatever is shared now, so a share that arrived during
		// this read is kept for the next one instead.
		const newer = JSON.stringify(getSharedPayloads()) !== read;
		if (!newer) clearSharedPayloads();
		taking = false;
		if (newer) shareWaiting();
	}
}

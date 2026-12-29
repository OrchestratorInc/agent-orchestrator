import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { MAX_ARTIFACT_CACHE_BYTES } from "../artifacts";
import { laneKey, requestLanes } from "../requestLanes";
import { MessageFileGoneError } from "../chat/messageFiles";
import type { MessageFile } from "../chat/types";
import { forgetOnCloudAccountChange } from "./accountCaches";
import { attachmentAccountPrefix } from "./attachmentCache";
import { hexDigest, type CloudUploadDeps } from "./attachments";
import type { CloudClient } from "./client";

// The phone's side of cloud attachments: reading a picked file to upload it,
// and keeping a sent one on the phone to show it. An attachment's bytes never
// change once uploaded, so a cached copy can be reused while it exists.

export const cloudUploadDeps: CloudUploadDeps = {
	readBytes: async (uri) => new Uint8Array(await new File(uri).arrayBuffer()),
	sha256: async (bytes) => hexDigest(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes as Uint8Array<ArrayBuffer>)),
};

const MAX_PENDING = 128;
const MAX_GONE = 128;
const MAX_COPIES = 256;
const downloads = new Map<string, Promise<string>>();
const publishing = new Map<string, Promise<string>>();
const gone = new Set<string>();
const writing = new Set<string>();
let workspace = new AbortController();
forgetOnCloudAccountChange(() => {
	workspace.abort();
	workspace = new AbortController();
	downloads.clear();
	gone.clear();
});

let newest: File | undefined;
function scheduleTrim(directory: Directory, saved: File) {
	const scheduled = Boolean(newest);
	newest = saved;
	if (scheduled) return;
	setTimeout(() => {
		const keep = newest;
		newest = undefined;
		try {
			const copies: { file: File; size: number; modified: number }[] = [];
			for (const file of directory.list()) {
				if (!(file instanceof File) || writing.has(file.name)) continue;
				if (file.name.includes("-pending-") && file.name.endsWith(".part")) {
					file.delete();
					continue;
				}
				const info = file.info();
				copies.push({ file, size: info.size ?? 0, modified: info.modificationTime ?? 0 });
			}
			let bytes = copies.reduce((sum, copy) => sum + copy.size, 0);
			let count = copies.length;
			for (const copy of copies.sort((a, b) => a.modified - b.modified)) {
				if (bytes <= MAX_ARTIFACT_CACHE_BYTES && count <= MAX_COPIES) break;
				if (copy.file.uri === keep?.uri) continue;
				copy.file.delete();
				bytes -= copy.size;
				count--;
			}
		} catch {}
	}, 0);
}

export function cloudAttachmentSource(client: Pick<CloudClient, "baseUrl" | "attachmentRequest">, accountId: string, orgId: string, sessionId: string) {
	const { signal } = workspace;
	let ownerPrefix: Promise<string> | undefined;
	const checkOwner = () => {
		if (signal.aborted) throw new Error("The Cloud workspace changed.");
	};
	return async (file: MessageFile): Promise<string> => {
		checkOwner();
		const key = JSON.stringify([client.baseUrl, accountId, orgId, sessionId, file.id]);
		const known = downloads.get(key);
		if (known) return known;
		if (gone.has(key)) throw new MessageFileGoneError(file.name);
		if (downloads.size >= MAX_PENDING) throw new Error("Too many attachment requests. Try again.");
		const download = (async () => {
			const previous = publishing.get(key);
			if (previous) await previous.catch(() => {});
			checkOwner();
			const [prefix, digest] = await Promise.all([
				ownerPrefix ??= attachmentAccountPrefix(accountId).catch((error) => { ownerPrefix = undefined; throw error; }),
				Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, key),
			]);
			checkOwner();
			const directory = new Directory(Paths.cache, "cloud-attachments");
			if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
			const extension = file.name.match(/\.[a-z0-9]{1,16}$/i)?.[0] ?? "";
			const destination = new File(directory, `${prefix}-${digest}${extension}`);
			if (destination.exists && destination.size === file.size) return destination.uri;
			const host = laneKey(client.baseUrl);
			const freeSlot = requestLanes.take(host, "long")
				?? await requestLanes.wait(host, "long", signal, () => new Error("The Cloud workspace changed."));
			let partial: File | undefined;
			let name: string | undefined;
			try {
				checkOwner();
				const { url, headers } = await client.attachmentRequest(orgId, sessionId, file.id);
				checkOwner();
				name = `${prefix}-pending-${Crypto.randomUUID()}.part`;
				partial = new File(directory, name);
				writing.add(name);
				await File.downloadFileAsync(url, partial, { headers, signal });
				checkOwner();
				if (partial.size !== file.size) throw new Error("The attachment size changed.");
				if (destination.exists) destination.delete();
				publishing.set(key, downloads.get(key)!);
				try {
					await partial.move(destination);
					checkOwner();
				} finally {
					publishing.delete(key);
				}
				scheduleTrim(directory, destination);
				return destination.uri;
			} catch (error) {
				if (partial?.exists) partial.delete();
				if (!signal.aborted && downloadStatus(error) === 404) {
					if (gone.size >= MAX_GONE) gone.delete(gone.values().next().value!);
					gone.add(key);
					throw new MessageFileGoneError(file.name);
				}
				throw error;
			} finally {
				if (name) writing.delete(name);
				freeSlot();
			}
		})();
		downloads.set(key, download);
		const release = () => { if (downloads.get(key) === download) downloads.delete(key); };
		download.then(release, release);
		return download;
	};
}

/**
 * The HTTP status a failed download reports, when it says one: expo-file-system
 * words it "response has status 404" on iOS and "response has status: 404" on
 * Android.
 */
export function downloadStatus(error: unknown): number | undefined {
	const match = /status:?\s*(\d{3})\b/.exec(error instanceof Error ? error.message : String(error));
	return match ? Number(match[1]) : undefined;
}

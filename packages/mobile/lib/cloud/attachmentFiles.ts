import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { MessageFileGoneError } from "../chat/messageFiles";
import type { MessageFile } from "../chat/types";
import { forgetOnCloudAccountChange } from "./accountCaches";
import { hexDigest, type CloudUploadDeps } from "./attachments";
import type { CloudClient } from "./client";

// The phone's side of cloud attachments: reading a picked file to upload it,
// and keeping a sent one on the phone to show it. An attachment's bytes never
// change once uploaded, so a cached copy can be reused while it exists.

export const cloudUploadDeps: CloudUploadDeps = {
	readBytes: async (uri) => new Uint8Array(await new File(uri).arrayBuffer()),
	sha256: async (bytes) => hexDigest(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes as Uint8Array<ArrayBuffer>)),
};

const downloads = new Map<string, Promise<string>>();
const publishing = new Map<string, Promise<string>>();

let generation = 0;
forgetOnCloudAccountChange(() => {
	generation++;
	downloads.clear();
});

export function cloudAttachmentSource(client: Pick<CloudClient, "baseUrl" | "attachmentRequest">, accountId: string, orgId: string, sessionId: string) {
	const owner = generation;
	const checkOwner = () => {
		if (owner !== generation) throw new Error("The Cloud workspace changed.");
	};
	return async (file: MessageFile): Promise<string> => {
		checkOwner();
		const key = JSON.stringify([client.baseUrl, accountId, orgId, sessionId, file.id]);
		const known = downloads.get(key);
		if (known) return known;
		const download = (async () => {
			const previous = publishing.get(key);
			if (previous) await previous.catch(() => {});
			checkOwner();
			const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, key);
			checkOwner();
			const directory = new Directory(Paths.cache, "cloud-attachments");
			if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
			const extension = file.name.match(/\.[a-z0-9]{1,16}$/i)?.[0] ?? "";
			const destination = new File(directory, digest + extension);
			if (destination.exists && destination.size === file.size) return destination.uri;
			const { url, headers } = await client.attachmentRequest(orgId, sessionId, file.id);
			checkOwner();
			const partial = new File(directory, Crypto.randomUUID() + ".part");
			try {
				await File.downloadFileAsync(url, partial, { headers });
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
				return destination.uri;
			} catch (error) {
				if (partial.exists) partial.delete();
				throw downloadStatus(error) === 404 ? new MessageFileGoneError(file.name) : error;
			}
		})();
		downloads.set(key, download);
		const release = () => { if (downloads.get(key) === download) downloads.delete(key); };
		download.then(release, (error: unknown) => { if (!(error instanceof MessageFileGoneError)) release(); });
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

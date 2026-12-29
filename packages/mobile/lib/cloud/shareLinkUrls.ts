import * as SecureStore from "expo-secure-store";
import { forgetOnCloudAccountChange } from "./accountCaches";

/**
 * The URLs of the share links this phone made. The control plane shows a
 * link's URL once, when it is made, and keeps only a hash of its code, so
 * the device that made a link is the only one that can share it again. The
 * desktop keeps its own, encrypted, in its main process; the phone keeps its
 * own in the keychain, one item per link, which Share link reads to offer the
 * same link again rather than making another.
 *
 * Each item names the control plane and the account that made it, so a link
 * is never offered to another account on this phone.
 */

type Stored = { baseUrl: string; userId: string; scope?: string; url: string };

/** The item's key: SecureStore keys take letters, digits, ".", "-" and "_", which a link id is. */
const key = (linkId: string) => `ao.shareLink.${linkId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
const sameControlPlane = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** Made this session, so a keychain that refuses a write never loses a link just made. */
const madeHere = new Map<string, Stored>();

const writes = new Map<string, Promise<void>>();
const reads = new Map<string, Promise<Stored | undefined>>();

function belongsTo(stored: Stored | undefined, baseUrl: string, userId: string, scope?: string): stored is Stored {
	return stored?.userId === userId && typeof stored.baseUrl === "string" && sameControlPlane(stored.baseUrl, baseUrl) && (stored.scope === undefined || stored.scope === scope);
}

async function fromDisk(id: string): Promise<Stored | undefined> {
	try {
		const raw = await SecureStore.getItemAsync(id);
		return raw ? JSON.parse(raw) as Stored : undefined;
	} catch {
		return undefined;
	}
}

function write(id: string, change: () => Promise<void>): Promise<void> {
	reads.delete(id);
	const next = (writes.get(id) ?? Promise.resolve()).then(change).catch(() => undefined).finally(() => {
		if (writes.get(id) === next) writes.delete(id);
	});
	writes.set(id, next);
	return next;
}

function read(id: string): Promise<Stored | undefined> {
	const pending = reads.get(id);
	if (pending) return pending;
	const request = (writes.get(id) ?? Promise.resolve())
		.then(() => madeHere.get(id) ?? fromDisk(id))
		.then((stored) => {
			if (reads.get(id) !== request) return undefined;
			reads.delete(id);
			return stored;
		});
	reads.set(id, request);
	return request;
}

export async function rememberShareLinkUrl(baseUrl: string, userId: string, linkId: string, url: string, scope?: string): Promise<void> {
	const id = key(linkId);
	const stored = { baseUrl, userId, url, scope };
	madeHere.set(id, stored);
	await write(id, async () => {
		await SecureStore.setItemAsync(id, JSON.stringify(stored));
		if (madeHere.get(id) === stored) madeHere.delete(id);
	});
}

/** The URLs this phone made for these links, by link id, for this control plane and account. */
export async function recallShareLinkUrls(baseUrl: string, userId: string, linkIds: readonly string[], scope?: string): Promise<Record<string, string>> {
	const found = await Promise.all(linkIds.map(async (linkId): Promise<[string, string] | undefined> => {
		const stored = await read(key(linkId));
		if (!belongsTo(stored, baseUrl, userId, scope) || typeof stored.url !== "string") return undefined;
		return [linkId, stored.url];
	}));
	return Object.fromEntries(found.filter((entry): entry is [string, string] => entry !== undefined));
}

/** Forgets the URLs of links that stopped working. */
export async function forgetShareLinkUrls(baseUrl: string, userId: string, linkIds: readonly string[], scope?: string): Promise<void> {
	await Promise.all(linkIds.map((linkId) => {
		const id = key(linkId);
		if (belongsTo(madeHere.get(id), baseUrl, userId, scope)) madeHere.delete(id);
		return write(id, async () => {
			if (belongsTo(await fromDisk(id), baseUrl, userId, scope)) await SecureStore.deleteItemAsync(id);
		});
	}));
}

/** Forgets the links made this session; tests start from none. */
export function forgetShareLinksMadeHere(): void {
	madeHere.clear();
	reads.clear();
}

forgetOnCloudAccountChange(forgetShareLinksMadeHere);

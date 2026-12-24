import * as SecureStore from "expo-secure-store";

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

type Stored = { baseUrl: string; userId: string; url: string };

/** The item's key: SecureStore keys take letters, digits, ".", "-" and "_", which a link id is. */
const key = (linkId: string) => `ao.shareLink.${linkId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
const sameControlPlane = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** Made this session, so a keychain that refuses a write never loses a link just made. */
const madeHere = new Map<string, Stored>();

export async function rememberShareLinkUrl(baseUrl: string, userId: string, linkId: string, url: string): Promise<void> {
	const stored: Stored = { baseUrl, userId, url };
	madeHere.set(linkId, stored);
	await SecureStore.setItemAsync(key(linkId), JSON.stringify(stored)).catch(() => undefined);
}

/** The URLs this phone made for these links, by link id, for this control plane and account. */
export async function recallShareLinkUrls(baseUrl: string, userId: string, linkIds: readonly string[]): Promise<Record<string, string>> {
	const found = await Promise.all(linkIds.map(async (linkId): Promise<[string, string] | undefined> => {
		let stored = madeHere.get(linkId);
		if (!stored) {
			try {
				const raw = await SecureStore.getItemAsync(key(linkId));
				stored = raw ? JSON.parse(raw) as Stored : undefined;
			} catch {
				stored = undefined;
			}
		}
		if (!stored || typeof stored.url !== "string" || stored.userId !== userId || !sameControlPlane(stored.baseUrl, baseUrl)) return undefined;
		return [linkId, stored.url];
	}));
	return Object.fromEntries(found.filter((entry): entry is [string, string] => entry !== undefined));
}

/** Forgets the URLs of links that stopped working. */
export async function forgetShareLinkUrls(linkIds: readonly string[]): Promise<void> {
	await Promise.all(linkIds.map(async (linkId) => {
		madeHere.delete(linkId);
		await SecureStore.deleteItemAsync(key(linkId)).catch(() => undefined);
	}));
}

/** Forgets the links made this session; tests start from none. */
export function forgetShareLinksMadeHere(): void {
	madeHere.clear();
}

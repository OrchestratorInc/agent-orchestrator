import type { ComposerMention } from "./cloud-mentions";

// A draft is saved as text (chat-drafts); the people and teams its chips
// name are kept beside it here, per draft, so a restored draft (a remount, a
// switch to another session and back) shows them as chips again and a send
// still carries them as typed tokens.

const PREFIX = "ao.chatDraftMentions:";
const writtenCache = new WeakMap<Storage, Map<string, string | null>>();

function storage(): Storage | undefined {
	try {
		return typeof window === "undefined" ? undefined : window.localStorage;
	} catch {
		return undefined;
	}
}

function cacheFor(store: Storage): Map<string, string | null> {
	let cache = writtenCache.get(store);
	if (!cache) {
		cache = new Map();
		writtenCache.set(store, cache);
	}
	return cache;
}

function valid(value: unknown): value is ComposerMention {
	if (!value || typeof value !== "object") return false;
	const mention = value as Partial<ComposerMention>;
	return (mention.kind === "person" || mention.kind === "team" || mention.kind === "bot") && typeof mention.id === "string" && typeof mention.name === "string";
}

export function readDraftMentions(scopeKey: string): ComposerMention[] {
	try {
		const store = storage();
		if (!store) return [];
		const raw = store.getItem(PREFIX + scopeKey);
		cacheFor(store).set(scopeKey, raw);
		if (!raw) return [];
		const saved = JSON.parse(raw) as unknown;
		return Array.isArray(saved) ? saved.filter(valid).map(({ kind, id, name, look, hostId, host, cloudOrgId, at }) => ({
			kind, id, name, ...(typeof look === "string" ? { look } : {}),
			...(typeof hostId === "string" ? { hostId } : {}), ...(typeof host === "string" ? { host } : {}), ...(typeof cloudOrgId === "string" ? { cloudOrgId } : {}), ...(typeof at === "number" ? { at } : {}),
		})) : [];
	} catch {
		return [];
	}
}

export function writeDraftMentions(scopeKey: string, mentions: readonly ComposerMention[]): void {
	try {
		const store = storage();
		if (!store) return;
		const cache = cacheFor(store);
		const serialized = mentions.length === 0 ? null : JSON.stringify(mentions);
		if (serialized === null) {
			if (cache.has(scopeKey) && cache.get(scopeKey) === null) return;
			store.removeItem(PREFIX + scopeKey);
			cache.set(scopeKey, null);
			return;
		}
		if (cache.get(scopeKey) === serialized && store.getItem(PREFIX + scopeKey) === serialized) return;
		store.setItem(PREFIX + scopeKey, serialized);
		cache.set(scopeKey, serialized);
	} catch {
		// Without it a restored draft keeps its text; its chips read as text.
	}
}

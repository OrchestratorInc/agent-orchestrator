import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useSyncExternalStore } from "react";
import type { ComposerTrayItem } from "./ComposerAttachmentTray";
import { discardPreview, localPreview } from "./localPreview";
import { afterDraftWrites, attachmentFingerprint } from "./pendingSend";
import type { ChatImage, ChatResource } from "./types";

export type ComposerAttachment =
	| { id: string; kind: "image"; name: string; bytes: number; image: ChatImage; previewUri?: string }
	| { id: string; kind: "preparing"; cancel?: () => void; name: string; bytes: number; previewUri?: string }
	| { id: string; kind: "resource"; name: string; bytes: number; resource: ChatResource; video?: { poster: string | null; seconds: number | null } };

/** A session's unsent attachments, and what the last pick had to say about them. */
export type ComposerAttachmentState = { items: readonly ComposerAttachment[]; notice?: string };

const EMPTY: ComposerAttachmentState = { items: [] };

// Kept outside the composer on purpose. On Android the photo and file pickers
// are separate activities, so opening one backgrounds the app; the store then
// drops its config and the session screen unmounts the chat. The pick resolves
// into the old composer, so whatever it chose has to land somewhere the new one
// reads. Keyed like the text draft: by machine and session.
const forgotten = new Map<string, number>();
let generation = 0;

function belongsTo(key: string, machine: string) {
	return key.startsWith(`${machine}.`) || key.startsWith(`reviewer.${machine}.`);
}

export function attachmentScope(key: string) {
	// Machine identities can contain dots. Match the same prefixes used to
	// clear the store, including picks that have not produced a slot yet.
	const started = generation;
	return () => {
		for (const [machine, when] of forgotten) {
			if (when > started && belongsTo(key, machine)) return false;
		}
		return true;
	};
}

const states = new Map<string, ComposerAttachmentState>();
const listeners = new Map<string, Set<() => void>>();

// A long paste goes from the message's text to a file here, so it is saved
// beside the draft, ahead of the draft's next write, and comes back with it.
export const PASTED_TEXT_ID = "pasted-text-";
const draftOf = (key: string) => `ao.chat.draft.${key}`;
const pastedOf = (state: ComposerAttachmentState) => state.items.filter((item) => item.id.startsWith(PASTED_TEXT_ID));
const restored = new Map<string, Promise<void>>();
const restoredPastes = new WeakSet<ComposerAttachment>();

function savePasted(key: string): Promise<void> {
	const at = `${draftOf(key)}.pasted`;
	return afterDraftWrites(draftOf(key), async () => {
		await restorePastedText(key);
		const pasted = pastedOf(readComposerAttachments(key));
		await (pasted.length ? AsyncStorage.setItem(at, JSON.stringify(pasted)) : AsyncStorage.removeItem(at));
	});
}

function savedPastes(raw: string | null): ComposerAttachment[] {
	try {
		const saved: unknown = JSON.parse(raw ?? "[]");
		return Array.isArray(saved) ? saved : [];
	} catch {
		return [];
	}
}

/** Brings back, once per launch, the long pastes a chat's draft held when the app was closed. A failed read can be tried again. */
export function restorePastedText(key: string): Promise<void> {
	const known = restored.get(key);
	if (known) return known;
	const run = AsyncStorage.getItem(`${draftOf(key)}.pasted`).then((raw) => {
		const saved = savedPastes(raw);
		for (const item of saved) if (item?.kind === "resource") restoredPastes.add(item);
		if (saved.length) updateComposerAttachments(key, (current) => ({ ...current, items: [...saved.filter((item) => !current.items.some((held) => held.id === item.id)), ...current.items] }));
	});
	restored.set(key, run);
	run.catch(() => restored.delete(key));
	return run;
}

const submitted = new WeakMap<ChatImage | ChatResource, string>();

export function submittedPasteIds(key: string, resources: ChatResource[]): string[] {
	return pastedOf(readComposerAttachments(key)).filter((item) => item.kind === "resource" && resources.includes(item.resource)).map((item) => item.id);
}

/** Older sends saved only the fingerprint. Match the entire restored set, never new picks. */
export async function legacyPasteIds(key: string, fingerprint: string): Promise<string[] | undefined> {
	await restorePastedText(key);
	const items = pastedOf(readComposerAttachments(key)).filter((item) => restoredPastes.has(item));
	const resources = items.flatMap((item) => item.kind === "resource" ? [item.resource] : []);
	if (!resources.length) return undefined;
	// With photos in the old message the fingerprint cannot be rebuilt. Ask the user to check the tray.
	return await attachmentFingerprint(undefined, resources) === fingerprint ? items.map((item) => item.id) : [];
}

export function rememberSubmittedAttachments(id: string, images?: ChatImage[], resources?: ChatResource[]): void {
	for (const image of images ?? []) submitted.set(image, id);
	for (const resource of resources ?? []) submitted.set(resource, id);
}

export function readComposerAttachments(key: string): ComposerAttachmentState {
	return states.get(key) ?? EMPTY;
}

/** Updates from the stored value, never a render's copy, which may belong to an unmounted composer. */
export function updateComposerAttachments(key: string, update: (current: ComposerAttachmentState) => ComposerAttachmentState) {
	const current = readComposerAttachments(key);
	const next = update(current);
	if (next === current) return;
	const pasted = pastedOf(next);
	const saving = pasted.map((item) => item.id).join() !== pastedOf(current).map((item) => item.id).join() ? savePasted(key) : undefined;
	// Edits are best effort. A delivered retry needs the original promise before it can acknowledge.
	void saving?.catch(() => {});
	if (next.items.length || next.notice) states.set(key, next);
	else states.delete(key);
	listeners.get(key)?.forEach((listener) => listener());
	return saving;
}

/** Drops every session's unsent attachments on one machine (`machine.` keys). */
export function forgetMachineComposerAttachments(machine: string): void {
	forgotten.set(machine, ++generation);
	for (const key of [...states.keys()]) {
		if (!belongsTo(key, machine)) continue;
		for (const item of readComposerAttachments(key).items) {
			if (item.kind === "preparing") { item.cancel?.(); discardPreview(item.previewUri); }
		}
		states.delete(key);
		listeners.get(key)?.forEach((listener) => listener());
	}
}

/** Drops one attachment the user removed, keeping what the last pick had to say. */
export function removeComposerAttachment(key: string, id: string): void {
	const removed = readComposerAttachments(key).items.find((item) => item.id === id);
	if (removed?.kind === "preparing") { removed.cancel?.(); discardPreview(removed.previewUri); }
	updateComposerAttachments(key, (current) => ({ items: current.items.filter((item) => item.id !== id), notice: current.notice }));
}

/**
 * What the composer's tray draws for each attachment: a photo from its own
 * bytes, a video from its first frame, anything else by name. Each data URI copies the whole photo, so
 * callers memoize this on the attachments rather than building it per render.
 */
export function composerTrayItems(items: readonly ComposerAttachment[]): ComposerTrayItem[] {
	return items.map((item) => {
		const tile = { key: item.id, name: item.name };
		if (item.kind === "preparing") return { ...tile, previewUri: item.previewUri, pending: true };
		if (item.kind === "image") return { ...tile, previewUri: item.previewUri ?? `data:${item.image.mimeType};base64,${item.image.data}` };
		if (item.video) return { ...tile, previewUri: item.video.poster ?? undefined, video: { seconds: item.video.seconds } };
		return { ...tile, previewUri: localPreview(item.resource.uri, item.resource.mimeType) };
	});
}

/**
 * Drops what a send delivered and nothing else. The send can finish after the
 * composer that started it was replaced, and the new one may have added more.
 */
export function forgetComposerAttachments(key: string, ids: ReadonlySet<string>): void {
	dropSubmitted(key, (item) => ids.has(item.id));
}

export function forgetRetriedAttachments(key: string, id: string, pastedIds?: string[]) {
	const sent = (item: ComposerAttachment) => item.kind !== "preparing" && submitted.get(item.kind === "image" ? item.image : item.resource) === id ||
		(item.id.startsWith(PASTED_TEXT_ID) && Boolean(pastedIds?.includes(item.id)));
	const saving = dropSubmitted(key, sent);
	if (saving || !pastedIds) return saving;
	// A prior read or removal may have failed. An empty tray alone cannot prove the paste is gone.
	return restorePastedText(key).then(() => dropSubmitted(key, sent) ?? savePasted(key));
}

function dropSubmitted(key: string, sent: (item: ComposerAttachment) => boolean) {
	return updateComposerAttachments(key, (current) => {
		const items = current.items.filter((item) => !sent(item));
		return items.length === current.items.length ? current : { items, notice: current.notice };
	});
}

export function useComposerAttachments(key: string): ComposerAttachmentState {
	const subscribe = useCallback((listener: () => void) => {
		let set = listeners.get(key);
		if (!set) listeners.set(key, set = new Set());
		set.add(listener);
		return () => {
			set.delete(listener);
			if (!set.size) listeners.delete(key);
		};
	}, [key]);
	const read = useCallback(() => readComposerAttachments(key), [key]);
	return useSyncExternalStore(subscribe, read, read);
}

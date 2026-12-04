import AsyncStorage from "@react-native-async-storage/async-storage";

import type { ChatExcerpt } from "./types";
import type { ProviderSwitchInput } from "./api";
import { isChatExcerpt } from "./responseQuotes";

export type PendingSendRecord = {
	id: string;
	draftText: string;
	text: string;
	hasAttachments: boolean;
	/**
	 * Every attachment is an image already on the machine, named in `text`: the
	 * text alone sends them all again. Absent on older records and on sends with
	 * other resources, which only the phone held.
	 */
	attachmentsStaged?: boolean;
	/** Which files the send carried (attachmentFingerprint); absent on older records. */
	attachmentsKey?: string;
	excerpts?: ChatExcerpt[];
	/** Absent on records saved by older builds, where every delivery was a send. */
	kind?: "send" | "steer";
	/** A send that also switches the chat's agent (desktop's pending switch). */
	providerSwitch?: ProviderSwitchInput;
};

export function pendingSendKey(host: string, conversation: string): string {
	return `ao.chat.pending.${encodeURIComponent(JSON.stringify([host, conversation]))}`;
}

export function needsAttachmentRecovery(restored: boolean, hasAttachments: boolean, payloadAvailable: boolean): boolean {
	return restored && hasAttachments && !payloadAvailable;
}

const draftWrites = new Map<string, Promise<void>>();

export function afterDraftWrites(key: string, write: () => Promise<void>): Promise<void> {
	const next = (draftWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(write);
	draftWrites.set(key, next);
	void next.finally(() => { if (draftWrites.get(key) === next) draftWrites.delete(key); }).catch(() => {});
	return next;
}

export async function readPendingSend(key: string): Promise<PendingSendRecord | null> {
	const raw = await AsyncStorage.getItem(key);
	if (!raw) return null;
	const saved = JSON.parse(raw) as PendingSendRecord;
	if (!saved.id || typeof saved.draftText !== "string" || typeof saved.text !== "string" || typeof saved.hasAttachments !== "boolean" ||
		(saved.attachmentsStaged !== undefined && typeof saved.attachmentsStaged !== "boolean") ||
		(saved.attachmentsKey !== undefined && typeof saved.attachmentsKey !== "string") ||
		(saved.kind !== undefined && saved.kind !== "send" && saved.kind !== "steer") ||
		(saved.excerpts !== undefined && (!Array.isArray(saved.excerpts) || saved.excerpts.length > 8 || !saved.excerpts.every(isChatExcerpt))) ||
		(saved.providerSwitch !== undefined && (typeof saved.providerSwitch?.targetHarness !== "string" ||
			(saved.providerSwitch.model !== undefined && typeof saved.providerSwitch.model !== "string")))) {
		throw new Error("The previous message's retry record is damaged. Discard it before sending another message.");
	}
	return saved;
}

/**
 * Why `candidate` cannot go out while `existing` is unresolved, or undefined
 * when it is the same send and reuses the earlier one's id.
 */
export function pendingSendConflict(
	existing: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch">,
	candidate: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch" | "hasAttachments">,
): string | undefined {
	if ((existing.kind ?? "send") !== (candidate.kind ?? "send") || existing.draftText !== candidate.draftText) {
		return "Resolve the previous message before sending another one.";
	}
	// The same text sent to another agent or model is a different request:
	// reusing the record would deliver the earlier switch while the composer
	// shows the new pick. Retry keeps the original; a new send must not.
	if (switchTarget(existing.providerSwitch) !== switchTarget(candidate.providerSwitch)) {
		return "Resolve the previous message first. It was sent to a different agent or model.";
	}
	if (candidate.hasAttachments) {
		return "Resolve the previous message first. Retrying with new attachments could silently discard them.";
	}
	return undefined;
}

export async function reservePendingSend(key: string, candidate: PendingSendRecord): Promise<PendingSendRecord> {
	const existing = await readPendingSend(key);
	if (existing) {
		const conflict = pendingSendConflict(existing, candidate);
		if (conflict) throw new Error(conflict);
		return existing;
	}
	// The record lets a send cut short by the app closing be retried under the
	// same id after it reopens. A phone whose storage is full or failing cannot
	// keep it, and that must not stop the message: it still goes, and this
	// session's retry (which keeps the send in memory) still works. Only the
	// retry after a relaunch is lost.
	try {
		await AsyncStorage.setItem(key, JSON.stringify(candidate));
	} catch { /* sent without the relaunch record */ }
	return candidate;
}

/** A switch's target and model as one comparable value; none for a plain send. */
function switchTarget(providerSwitch: ProviderSwitchInput | undefined): string {
	return providerSwitch ? `${providerSwitch.targetHarness}\u0000${providerSwitch.model ?? ""}` : "";
}

/**
 * Identifies a send's files, so a send with the same text but other files is
 * not taken for one the machine already has. Images are sampled (at most about
 * 64k characters each, plus their length) to stay cheap on large photos.
 */
export function attachmentFingerprint(images?: readonly { mimeType: string; data: string }[], resources?: readonly { uri: string; name: string }[]): string | undefined {
	if (!images?.length && !resources?.length) return undefined;
	let hash = 0x811c9dc5;
	const mix = (value: string, step = 1) => {
		for (let i = 0; i < value.length; i += step) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193) >>> 0;
		hash = Math.imul(hash ^ 0xff, 0x01000193) >>> 0;
	};
	for (const image of images ?? []) {
		mix(image.mimeType);
		mix(String(image.data.length));
		mix(image.data, Math.max(1, Math.floor(image.data.length / 65_536)));
	}
	for (const resource of resources ?? []) {
		mix(resource.uri);
		mix(resource.name);
	}
	return `${images?.length ?? 0}.${resources?.length ?? 0}.${hash.toString(36)}`;
}

/**
 * Whether a new send is the failed one the machine already received: same
 * kind and text, same agent or model, and the same files. Only then does the
 * new send stand for it instead of going out; a record from an older build
 * that had files has no fingerprint, so it never matches one with files.
 */
export function receivedAsSameMessage(
	failed: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch" | "hasAttachments" | "attachmentsKey">,
	candidate: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch" | "hasAttachments" | "attachmentsKey">,
): boolean {
	if ((failed.kind ?? "send") !== (candidate.kind ?? "send") || failed.draftText !== candidate.draftText) return false;
	if (switchTarget(failed.providerSwitch) !== switchTarget(candidate.providerSwitch)) return false;
	if (!failed.hasAttachments && !candidate.hasAttachments) return true;
	return Boolean(failed.attachmentsKey) && failed.attachmentsKey === candidate.attachmentsKey;
}

export async function clearPendingSend(key: string, id: string): Promise<void> {
	if ((await readPendingSend(key))?.id === id) await AsyncStorage.removeItem(key);
}

/**
 * Whether a failed send is shown as a banner. One with files that failed in
 * this composer is still in it, text and files, and the composer says so: its
 * Send settles it with the machine and goes again. A banner on top showed the
 * same failure twice, and after a long upload it was not always drawn. A
 * restored one is no longer in the composer, so its banner carries Retry.
 */
export function failedSendBanner(pending: { state: string; hasAttachments: boolean; restored?: boolean }): boolean {
	return pending.state === "failed" && !(pending.hasAttachments && !pending.restored);
}

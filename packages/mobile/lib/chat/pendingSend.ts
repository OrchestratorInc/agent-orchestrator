import AsyncStorage from "@react-native-async-storage/async-storage";
import { AoError } from "../../../shared/telemetry/ao-error";

import type { BotMention } from "./botMentions";
import type { ChatExcerpt } from "./types";
import type { ProviderSwitchInput } from "./api";
import { excerptDraftText, isChatExcerpt } from "./responseQuotes";

export type PendingSendRecord = {
	id: string;
	draftText: string;
	/**
	 * The draft as the composer held it, before anything was added to what was
	 * sent (Ultracode's prefix): what a retry's completion matches the composer
	 * against, exactly. Absent on older records and where nothing was added,
	 * and `draftText` is it.
	 */
	typedDraft?: string;
	text: string;
	hasAttachments: boolean;
	/**
	 * Every attachment is an image already on the machine, named in `text`: the
	 * text alone sends them all again. Absent on older records and on sends with
	 * other resources, which only the phone held.
	 */
	attachmentsStaged?: boolean;
	replacesAttachment?: true;
	pastedIds?: string[];
	/** Which files the send carried (attachmentFingerprint); absent on older records. */
	attachmentsKey?: string;
	excerpts?: ChatExcerpt[];
	/** Absent on records saved by older builds, where every delivery was a send. */
	kind?: "send" | "steer";
	/** A steer that goes as an ordinary message once no turn is left to take it. */
	orSend?: boolean;
	/** A send that also switches the chat's agent (desktop's pending switch). */
	providerSwitch?: ProviderSwitchInput;
	/** The orchestrators the message mentions, sent again with a retry. */
	botMentions?: BotMention[];
};

export function pendingSendKey(host: string, conversation: string): string {
	return `ao.chat.pending.${encodeURIComponent(JSON.stringify([host, conversation]))}`;
}

export function needsAttachmentRecovery(restored: boolean, hasAttachments: boolean, payloadAvailable: boolean): boolean {
	return restored && hasAttachments && !payloadAvailable;
}

const draftWrites = new Map<string, Promise<unknown>>();

export function afterDraftWrites<T>(key: string, write: () => Promise<T>): Promise<T> {
	const next = (draftWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(write);
	draftWrites.set(key, next);
	void next.finally(() => { if (draftWrites.get(key) === next) draftWrites.delete(key); }).catch(() => {});
	return next;
}

export async function readPendingSend(key: string): Promise<PendingSendRecord | null> {
	return (await readPendingSends(key))[0] ?? null;
}

export function readPendingSends(key: string): Promise<PendingSendRecord[]> {
	return afterDraftWrites(key, async () => (await loadPendingSends(key)).map(({ record }) => record));
}

const concurrentKey = (key: string) => key + ".concurrent";

async function loadPendingSends(key: string) {
	const entries: { slot: string; record: PendingSendRecord }[] = [];
	for (const slot of [key, concurrentKey(key)]) {
		const raw = await AsyncStorage.getItem(slot);
		if (raw) entries.push({ slot, record: validatePendingSend(JSON.parse(raw)) });
	}
	return entries;
}

function validatePendingSend(saved: PendingSendRecord & { captionOnly?: boolean }): PendingSendRecord {
	if (!saved?.id || typeof saved.draftText !== "string" || typeof saved.text !== "string" || typeof saved.hasAttachments !== "boolean" ||
		(saved.pastedIds !== undefined && (!Array.isArray(saved.pastedIds) || !saved.pastedIds.every((id) => typeof id === "string"))) ||
		(saved.replacesAttachment !== undefined && saved.replacesAttachment !== true) ||
		(saved.attachmentsStaged !== undefined && typeof saved.attachmentsStaged !== "boolean") ||
		(saved.attachmentsKey !== undefined && typeof saved.attachmentsKey !== "string") ||
		(saved.kind !== undefined && saved.kind !== "send" && saved.kind !== "steer") ||
		(saved.orSend !== undefined && typeof saved.orSend !== "boolean") ||
		(saved.typedDraft !== undefined && typeof saved.typedDraft !== "string") ||
		(saved.excerpts !== undefined && (!Array.isArray(saved.excerpts) || !saved.excerpts.every(isChatExcerpt))) ||
		(saved.botMentions !== undefined && !Array.isArray(saved.botMentions)) ||
		(saved.providerSwitch !== undefined && (typeof saved.providerSwitch?.targetHarness !== "string" ||
			(saved.providerSwitch.model !== undefined && typeof saved.providerSwitch.model !== "string") ||
			(saved.providerSwitch.resumeTurnId !== undefined && typeof saved.providerSwitch.resumeTurnId !== "string")))) {
		throw new Error("The previous message's retry record is damaged. Discard it before sending another message.");
	}
	if (saved.replacesAttachment && saved.captionOnly === true) {
		const { captionOnly, attachmentsStaged, ...caption } = saved;
		return { ...caption, hasAttachments: false };
	}
	return saved;
}

/**
 * A send's draft identities: what was sent (`draftText`, which a new send of
 * the same draft must match to be a retry), and, where the composer's draft
 * differs from it, the draft as typed (`typedDraft`).
 */
export function pendingDraft(sent: string, typed: string | undefined, excerpts?: readonly ChatExcerpt[]): Pick<PendingSendRecord, "draftText" | "typedDraft"> {
	const draftText = excerptDraftText(sent, excerpts);
	return typed === undefined || typed === sent ? { draftText } : { draftText, typedDraft: excerptDraftText(typed, excerpts) };
}

/** The draft a retried send was typed as, for the composer to match exactly. */
export function retriedDraft(record: Pick<PendingSendRecord, "draftText" | "typedDraft">): string {
	return record.typedDraft ?? record.draftText;
}

/**
 * Why `candidate` cannot go out while `existing` is unresolved, or undefined
 * when it is the same send and reuses the earlier one's id.
 */
export function pendingSendConflict(
	existing: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch" | "botMentions">,
	candidate: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch" | "botMentions" | "hasAttachments">,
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
	// Every Resume sends the same prompt, so only the turn tells two apart: an
	// earlier Resume's record would hand the new agent the wrong request.
	if (resumeTurn(existing.providerSwitch) !== resumeTurn(candidate.providerSwitch)) {
		return "Resolve the previous message first. It was resuming a different request.";
	}
	if (mentioned(existing.botMentions) !== mentioned(candidate.botMentions)) {
		return "Resolve the previous message first. It mentioned different orchestrators.";
	}
	if (candidate.hasAttachments) {
		return "Resolve the previous message first. Retrying with new attachments could silently discard them.";
	}
	return undefined;
}

export function reservePendingSend(key: string, candidate: PendingSendRecord, replace?: { id: string; stillHere(): void }, waitingWith?: string): Promise<PendingSendRecord> {
	return afterDraftWrites(key, async () => {
		const records = await loadPendingSends(key);
		if (records.length > 1) throw new AoError("CHAT_PENDING_SENDS_UNRESOLVED", "Resolve the previous messages before sending another one.");
		const existing = records[0]?.record;
		const together = existing && existing.id === waitingWith && existing.id !== candidate.id && (existing.kind ?? "send") !== (candidate.kind ?? "send") && !replace;
		if (existing && !together) {
			if (!replace) {
				const conflict = pendingSendConflict(existing, candidate);
				if (conflict) throw new Error(conflict);
				return existing;
			}
			if (existing.id !== replace.id) throw new AoError("CHAT_PENDING_SEND_UNRESOLVED", "Resolve the previous message before sending another one.");
		}
		replace?.stillHere();
		try {
			const slot = records[0]?.slot ?? key;
			const target = together ? (slot === key ? concurrentKey(key) : key) : slot;
			// Older apps check receipts only for attachments and replay only staged text on a miss.
			// Keep that recovery path for the original ID, with just the caption as replayable text.
			const record = candidate.replacesAttachment && !candidate.hasAttachments
				? { ...candidate, captionOnly: true, hasAttachments: true, attachmentsStaged: true }
				: candidate;
			await AsyncStorage.setItem(target, JSON.stringify(record));
		} catch (cause) {
			if (existing) throw cause;
		}
		return candidate;
	});
}

/** A switch's target and model as one comparable value; none for a plain send. */
function switchTarget(providerSwitch: ProviderSwitchInput | undefined): string {
	return providerSwitch ? `${providerSwitch.targetHarness}\u0000${providerSwitch.model ?? ""}` : "";
}

function resumeTurn(providerSwitch: ProviderSwitchInput | undefined): string {
	return providerSwitch?.resumeTurnId ?? "";
}

function mentioned(botMentions: readonly BotMention[] | undefined): string {
	return (botMentions ?? []).map((bot) => bot.projectId).sort().join("\u0000");
}

/**
 * Identifies a send's files, so a send with the same text but other files is
 * not taken for one the machine already has. A SHA-256 of every image's whole
 * data and every embedded file's contents: a small edit anywhere changes it. Hashed natively, so
 * large photos don't hold up the JS thread.
 */
export async function attachmentFingerprint(images?: readonly { mimeType: string; data: string }[], resources?: readonly { uri: string; name: string; mimeType?: string; text?: string }[]): Promise<string | undefined> {
	if (!images?.length && !resources?.length) return undefined;
	// Loaded only for a send with files (as in sentry.ts).
	const { CryptoDigestAlgorithm, digestStringAsync } = await import("expo-crypto");
	const parts: string[] = [];
	for (const image of images ?? []) parts.push(`image\u0000${image.mimeType}\u0000${image.data.length}\u0000${await digestStringAsync(CryptoDigestAlgorithm.SHA256, image.data)}`);
	// Two files of the same name share a URI: their contents tell them apart.
	for (const resource of resources ?? []) parts.push(`resource\u0000${resource.uri}\u0000${resource.name}\u0000${resource.mimeType ?? ""}\u0000${resource.text === undefined ? "-" : await digestStringAsync(CryptoDigestAlgorithm.SHA256, resource.text)}`);
	return digestStringAsync(CryptoDigestAlgorithm.SHA256, parts.join("\n"));
}

/**
 * Whether a new send is the failed one the machine already received: same
 * kind and text, same agent or model, same orchestrators mentioned, and the same files. Only then does the
 * new send stand for it instead of going out; a record from an older build
 * that had files has no fingerprint, so it never matches one with files.
 */
export function receivedAsSameMessage(
	failed: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch" | "botMentions" | "hasAttachments" | "attachmentsKey">,
	candidate: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch" | "botMentions" | "hasAttachments" | "attachmentsKey">,
): boolean {
	if ((failed.kind ?? "send") !== (candidate.kind ?? "send") || failed.draftText !== candidate.draftText) return false;
	if (switchTarget(failed.providerSwitch) !== switchTarget(candidate.providerSwitch)) return false;
	if (resumeTurn(failed.providerSwitch) !== resumeTurn(candidate.providerSwitch)) return false;
	if (mentioned(failed.botMentions) !== mentioned(candidate.botMentions)) return false;
	if (!failed.hasAttachments && !candidate.hasAttachments) return true;
	return Boolean(failed.attachmentsKey) && failed.attachmentsKey === candidate.attachmentsKey;
}

/** Preserve a legacy match before cleanup can change the set of saved pastes. */
export function savePendingPasteIds(key: string, id: string, fingerprint: string, pastedIds: string[]): Promise<void> {
	return afterDraftWrites(key, async () => {
		const entry = (await loadPendingSends(key)).find(({ record }) => record.id === id && record.attachmentsKey === fingerprint);
		if (!entry) throw new AoError("CHAT_PENDING_SEND_CHANGED", "The saved message changed. Reopen this chat.");
		await AsyncStorage.setItem(entry.slot, JSON.stringify({ ...entry.record, pastedIds }));
	});
}

export async function clearPendingSend(key: string, id: string): Promise<void> {
	await afterDraftWrites(key, async () => {
		const records = await loadPendingSends(key);
		const entry = records.find(({ record }) => record.id === id);
		if (entry) await AsyncStorage.removeItem(entry.slot);
	});
}

export function deliveryUncertain(cause: unknown): boolean {
	return typeof cause === "object" && cause !== null && "deliveryUncertain" in cause && cause.deliveryUncertain === true;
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

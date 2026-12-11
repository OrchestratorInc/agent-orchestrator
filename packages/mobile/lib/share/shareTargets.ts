import type { DashboardSession } from "../api";
import { isArchived } from "../agentsView";
import { MAX_IMAGE_BYTES, MAX_IMAGE_BYTES_TOTAL, SUPPORTED_IMAGE_TYPES } from "../chat/composerImages";
import type { ChatImage, ConversationItem } from "../chat/types";
import type { HostedProjectRow } from "../hostedRows";
import { appendSpawnAttachments, type PickedSpawnAttachment } from "../spawn-attachments";

/**
 * A chat worker the share can go to: one the phone can message the way its chat
 * does, on a paired machine or in Orchestrator Cloud. Terminal workers and
 * orchestrators (they sit in the strip) are left out.
 */
export function shareableWorker(session: DashboardSession & { hostId?: string }): boolean {
	if (isArchived(session)) return false;
	if (session.mode !== "chat") return false;
	if (session.kind === "orchestrator") return false;
	return true;
}

/** The strip's squares: orchestrators running now, on a paired machine or in Orchestrator Cloud. */
export function shareableOrchestrator(row: HostedProjectRow): row is HostedProjectRow & { link: NonNullable<HostedProjectRow["link"]> } {
	return row.action === "open" && Boolean(row.link?.id);
}

/**
 * Keeps the order the sheet opened with, so a poll never moves a row out from
 * under the thumb; workers that appear later go after the ones already shown.
 */
export function holdOrder<T>(items: readonly T[], keyOf: (item: T) => string, held: readonly string[]): T[] {
	const rank = new Map(held.map((key, index) => [key, index]));
	return items
		.map((item, index) => ({ item, rank: rank.get(keyOf(item)) ?? held.length + index }))
		.sort((a, b) => a.rank - b.rank)
		.map(({ item }) => item);
}

/**
 * The target's newest reply, whole and as written, to draw the way the chat
 * draws it above the composer, so the user writes knowing what it said last.
 * Empty when it has not replied yet.
 */
export function lastReplyMarkdown(items: readonly ConversationItem[]): string {
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index];
		if (item.kind !== "message" || item.role !== "assistant") continue;
		const text = item.text.trim();
		if (text) return text;
	}
	return "";
}

function base64Bytes(data: string): number {
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	return Math.floor((data.length * 3) / 4) - padding;
}

/**
 * Images the harness can see itself, within the composer's limits: the types
 * agents take, under 10 MB each and 25 MB together. Every file, these and the
 * rest (a HEIC photo, a large screenshot), is also staged in the workspace.
 */
export function inlineImages(files: readonly ChatImage[], harnessTakesImages: boolean): ChatImage[] | undefined {
	if (!harnessTakesImages) return undefined;
	const images: ChatImage[] = [];
	let total = 0;
	for (const file of files) {
		if (!SUPPORTED_IMAGE_TYPES.has(file.mimeType.trim().toLowerCase())) continue;
		const bytes = base64Bytes(file.data);
		if (bytes > MAX_IMAGE_BYTES || total + bytes > MAX_IMAGE_BYTES_TOTAL) continue;
		images.push(file);
		total += bytes;
	}
	return images.length ? images : undefined;
}

export type Draft = { text: string; files: readonly PickedSpawnAttachment[] };

/**
 * Adds to a draft without dropping what it holds. The new files meet New
 * task's rules (8 files, no SVG, 50 MB each, 100 MB together, none empty);
 * `error` says why any were left out.
 */
export function addToDraft(held: Draft, added: Draft): Draft & { error?: string } {
	const files = [...held.files];
	let error: string | undefined;
	for (const file of added.files) {
		if (file.bytes === 0) {
			error ??= `${file.name} is empty.`;
			continue;
		}
		const sized = (item: PickedSpawnAttachment) => ({ name: item.name, mimeType: item.mimeType, bytes: item.bytes ?? 0, data: "" });
		const next = appendSpawnAttachments(files.map(sized), [sized(file)]);
		if (next.error) {
			error ??= next.error;
			continue;
		}
		files.push(file);
	}
	return { text: [held.text, added.text].filter(Boolean).join("\n\n"), files, ...(error ? { error } : {}) };
}

/** What a later share adds to an earlier one: the route folds each new share into the last, so only the tail is new. */
export function shareTail(previous: Draft, share: Draft): Draft {
	return {
		files: share.files.slice(previous.files.length),
		text: share.text.startsWith(previous.text) ? share.text.slice(previous.text.length).trim() : share.text,
	};
}

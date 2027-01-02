import { appI18n } from "../i18n/instance";
import {
	parseChatDraftBoundaryKinds,
	type ChatDraftBoundaryKind,
	type ChatDraftDialogCopy,
} from "../../shared/chat-draft-risk";

export {
	type ChatDraftBoundaryKind,
} from "../../shared/chat-draft-risk";

export type ChatDraftBoundarySource = "composer" | "inline-edit" | "queued-edit";

const EMPTY_BOUNDARIES: readonly ChatDraftBoundaryKind[] = Object.freeze([]);
const boundaries = new Map<
	string,
	Map<ChatDraftBoundarySource, readonly ChatDraftBoundaryKind[]>
>();
const boundarySnapshots = new Map<string, readonly ChatDraftBoundaryKind[]>();
const windowDraftRisks = new Set<ChatDraftBoundaryKind>();
// Risks held by several owners at once, each until it lets go: the count per kind.
const windowRiskHolds = new Map<ChatDraftBoundaryKind, number>();
const holdsSettled = new Set<() => void>();
const draftFlushers = new Set<() => void>();
const retainedDraftFlushers = new Set<() => void>();
const listeners = new Set<() => void>();

function emitBoundaryChange(): void {
	for (const listener of listeners) listener();
}

function sameBoundaryKinds(
	left: readonly ChatDraftBoundaryKind[] | undefined,
	right: readonly ChatDraftBoundaryKind[],
): boolean {
	return Boolean(left && left.length === right.length && left.every((kind, index) => kind === right[index]));
}

function normalizeBoundaryKinds(
	kinds: ChatDraftBoundaryKind | readonly ChatDraftBoundaryKind[] | undefined,
): readonly ChatDraftBoundaryKind[] {
	if (!kinds) return EMPTY_BOUNDARIES;
	return parseChatDraftBoundaryKinds(Array.isArray(kinds) ? kinds : [kinds]) ?? EMPTY_BOUNDARIES;
}

function refreshBoundarySnapshot(sessionId: string): void {
	const sessionBoundaries = boundaries.get(sessionId);
	const next = sessionBoundaries
		? (parseChatDraftBoundaryKinds([...sessionBoundaries.values()].flat()) ?? EMPTY_BOUNDARIES)
		: EMPTY_BOUNDARIES;
	const previous = boundarySnapshots.get(sessionId) ?? EMPTY_BOUNDARIES;
	if (sameBoundaryKinds(previous, next)) return;
	if (next.length === 0) {
		boundarySnapshots.delete(sessionId);
	} else {
		boundarySnapshots.set(sessionId, Object.freeze(next));
	}
	emitBoundaryChange();
}

export function setChatDraftBoundary(
	sessionId: string,
	source: ChatDraftBoundarySource,
	kinds: ChatDraftBoundaryKind | readonly ChatDraftBoundaryKind[] | undefined,
): void {
	if (!sessionId) return;
	const normalized = normalizeBoundaryKinds(kinds);
	const sessionBoundaries = boundaries.get(sessionId);
	if (normalized.length === 0) {
		if (!sessionBoundaries?.delete(source)) return;
		if (sessionBoundaries.size === 0) boundaries.delete(sessionId);
		refreshBoundarySnapshot(sessionId);
		return;
	}
	if (sameBoundaryKinds(sessionBoundaries?.get(source), normalized)) return;
	const next =
		sessionBoundaries ?? new Map<ChatDraftBoundarySource, readonly ChatDraftBoundaryKind[]>();
	next.set(source, Object.freeze([...normalized]));
	boundaries.set(sessionId, next);
	refreshBoundarySnapshot(sessionId);
}

export function getChatDraftBoundary(sessionId: string): ChatDraftBoundaryKind | undefined {
	const active = getChatDraftBoundaries(sessionId);
	// A known failed write is more serious than an in-flight write and provides
	// the more accurate discard copy when both composer slices are unsafe.
	if (active.includes("persistence-failed")) return "persistence-failed";
	return active[0];
}

/** Every distinct risk currently active for one logical Chat session. */
export function getChatDraftBoundaries(sessionId: string): readonly ChatDraftBoundaryKind[] {
	return boundarySnapshots.get(sessionId) ?? EMPTY_BOUNDARIES;
}

export function subscribeChatDraftBoundaries(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function registerChatDraftFlusher(flush: () => void): () => void {
	draftFlushers.add(flush);
	return () => {
		draftFlushers.delete(flush);
	};
}

export function registerRetainedChatDraftFlusher(flush: () => void): () => void {
	retainedDraftFlushers.add(flush);
	return () => {
		retainedDraftFlushers.delete(flush);
	};
}

export function flushPendingChatDrafts(): void {
	for (const flush of Array.from(draftFlushers)) flush();
	for (const flush of Array.from(retainedDraftFlushers)) flush();
}

export function pendingChatDraftFlusherCountForTest(): number {
	return draftFlushers.size;
}

export function setWindowChatDraftRisk(kind: ChatDraftBoundaryKind, active: boolean): void {
	if (active) windowDraftRisks.add(kind);
	else windowDraftRisks.delete(kind);
}

/**
 * Counts the window as holding kind until the returned release runs. Unlike
 * setWindowChatDraftRisk, holds from different owners add up, so one letting go
 * never clears another's.
 */
export function holdWindowChatDraftRisk(kind: ChatDraftBoundaryKind): () => void {
	windowRiskHolds.set(kind, (windowRiskHolds.get(kind) ?? 0) + 1);
	let held = true;
	return () => {
		if (!held) return;
		held = false;
		const left = (windowRiskHolds.get(kind) ?? 1) - 1;
		if (left > 0) windowRiskHolds.set(kind, left);
		else windowRiskHolds.delete(kind);
		if (windowRiskHolds.size > 0) return;
		for (const settle of Array.from(holdsSettled)) settle();
	};
}

export function hasWindowChatDraftHolds(): boolean {
	return windowRiskHolds.size > 0;
}

/** Resolves once no hold is left, or after timeoutMs. */
export function windowChatDraftHoldsSettled(timeoutMs: number): Promise<void> {
	if (windowRiskHolds.size === 0) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			holdsSettled.delete(done);
			window.clearTimeout(timer);
			resolve();
		};
		const timer = window.setTimeout(done, timeoutMs);
		holdsSettled.add(done);
	});
}

export function getWindowChatDraftRisks(excludeSessionId?: string): readonly ChatDraftBoundaryKind[] {
	if (boundarySnapshots.size === 0 && windowDraftRisks.size === 0 && windowRiskHolds.size === 0) return EMPTY_BOUNDARIES;
	const active: ChatDraftBoundaryKind[] = [];
	for (const [sessionId, kinds] of boundarySnapshots) {
		if (sessionId !== excludeSessionId) active.push(...kinds);
	}
	active.push(...windowDraftRisks, ...windowRiskHolds.keys());
	return parseChatDraftBoundaryKinds(active) ?? EMPTY_BOUNDARIES;
}

let flushingForUnload = false;

/** True while the page flushes because it is unloading (beforeunload): a save must start before the flush returns. */
export function isChatDraftFlushForUnload(): boolean {
	return flushingForUnload;
}

export function flushAndGetWindowChatDraftRisks({ unload = false }: { unload?: boolean } = {}): readonly ChatDraftBoundaryKind[] {
	flushingForUnload = unload;
	try {
		flushPendingChatDrafts();
	} finally {
		flushingForUnload = false;
	}
	return getWindowChatDraftRisks();
}

export function confirmDiscardChatDraft(
	kind: ChatDraftBoundaryKind,
	confirm: (message: string) => boolean,
): boolean {
	return confirmDiscardChatDrafts([kind], confirm);
}

export function chatDraftDiscardWarning(
	kinds: Iterable<ChatDraftBoundaryKind>,
): string | undefined {
	const warnings = [...new Set(kinds)].map(chatDraftBoundaryCopy);
	if (warnings.length === 0) return undefined;
	return `${warnings.join("\n\n")}\n\n${appI18n.t("chat.draftDiscard.question")}`;
}

export function confirmDiscardChatDrafts(
	kinds: Iterable<ChatDraftBoundaryKind>,
	confirm: (message: string) => boolean,
): boolean {
	const warning = chatDraftDiscardWarning(kinds);
	return warning ? confirm(warning) : true;
}

export function chatDraftBoundaryCopy(kind: ChatDraftBoundaryKind): string {
	if (kind === "unsaved-files") return appI18n.t("files.unsavedNativeDetail");
	if (kind === "unsaved-artifact-edits") return appI18n.t("files.unsavedArtifactDetail");
	return appI18n.t(kind === "persistence-failed" ? "chat.draftDiscard.persistenceFailed" : "chat.draftDiscard.pendingAttachments");
}

export function chatDraftDialogCopy(kinds: Iterable<ChatDraftBoundaryKind>): ChatDraftDialogCopy {
	const unique = [...new Set(kinds)];
	// Only edited files at risk: the dialog is about them, not about a chat draft.
	const filesOnly = unique.length > 0 && unique.every((kind) => kind === "unsaved-files" || kind === "unsaved-artifact-edits");
	return {
		title: appI18n.t(filesOnly ? "files.unsavedNativeTitle" : "chat.draftDiscard.nativeTitle"),
		message: appI18n.t(filesOnly ? "files.unsavedNativeMessage" : "chat.draftDiscard.nativeMessage"),
		detail: unique.map(chatDraftBoundaryCopy).join("\n\n"),
		stay: appI18n.t("chat.draftDiscard.stay"),
		leave: appI18n.t("chat.draftDiscard.leaveAnyway"),
	};
}

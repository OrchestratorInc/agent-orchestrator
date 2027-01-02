import { isSupportedImageAttachment, useLocalImageUrls } from "./useLocalImageUrls";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { appI18n } from "../i18n";
import { raceAbort } from "../lib/cloud-cp/transport";
import { chatDraftScopeSessionId } from "../lib/chat-drafts";
import { INLINE_ATTACHMENT_BYTES, type OutgoingAttachment } from "../lib/attachment-uploads";
import { isCloudAttachmentReference } from "../lib/cloud-attachment-reference";

// Client-side mirror of the backend count cap (maxAttachments in
// backend/internal/httpd/controllers/sessions.go), so the user hears at
// paste/drop time instead of after submit. Files have no size cap: one too
// large to inline is streamed to the daemon from disk (lib/attachment-uploads).
export const MAX_ATTACHMENTS = 8;
export const attachmentLimitMessage = () => appI18n.t("chat.draft.attachmentLimit", { max: MAX_ATTACHMENTS });

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));

/** A single file staged for a task/orchestrator brief. */
export type FileAttachment = {
	/** Stable id for list keys and removal. */
	id: string;
	/** Browser-reported MIME type (e.g. "image/png", "text/plain"). */
	mimeType: string;
	/** Decoded byte size (from File.size), used to enforce the total-size cap. */
	bytes: number;
	/** File name for display. */
	name: string;
	dataUrl?: string;
	/**
	 * Base64 payload without the "data:...;base64," prefix, for upload. Only a
	 * file up to INLINE_ATTACHMENT_BYTES (or one bound for AO Cloud) is read; a
	 * larger one keeps just `file`, which is streamed from disk when it is sent.
	 */
	data?: string;
	/** Durable worktree-relative path, present only after daemon staging succeeds. */
	stagedPath?: string;
	/** The picked file, a handle on disk rather than its bytes: shown at once in a sent message, and uploaded when it has no `data`. */
	file?: File;
};

/**
 * Attachment payload shape accepted by the spawn API: `data` inline, or, for a
 * file too large to inline, `data` empty and `file` to upload first
 * (toWireAttachments).
 */
export type FileAttachmentPayload = OutgoingAttachment;

/** The outgoing form of an attachment that has its bytes inline or on disk. */
export function attachmentPayload({ mimeType, data, name, file }: Pick<FileAttachment, "mimeType" | "data" | "file"> & { name?: string }): FileAttachmentPayload[] {
	if (data) return [{ mimeType, data, ...(name ? { name } : {}) }];
	if (file) return [{ mimeType, data: "", file, ...(name ? { name } : {}) }];
	return [];
}

export type FileAttachmentOptions = {
	/** Previously staged descriptors restored for this owning surface. */
	initialAttachments?: FileAttachment[];
	/** Changes when the hook must replace its state with initialAttachments. */
	initialKey?: string;
	/**
	 * Make newly accepted bytes durable before their chips become visible. A
	 * rejection leaves the existing attachment list untouched. The signal
	 * aborts when the person removes every file it prepares while they wait.
	 */
	prepareAttachments?: (attachments: FileAttachment[], signal: AbortSignal) => Promise<FileAttachment[]>;
	/**
	 * Prepare each file on its own, as an upload to AO Cloud is: a file that
	 * fails shows its own reason while the rest attach, and removing one while
	 * it uploads cancels only that upload. Off, a batch attaches all or nothing.
	 */
	prepareEach?: boolean;
	/** Called after an accepted add, removal, or clear. */
	onAttachmentsChange?: (attachments: FileAttachment[]) => void;
	/**
	 * The largest file accepted, for a destination with its own limit (AO Cloud
	 * says how large one upload may be). Such files are read inline. Absent, any
	 * size is accepted.
	 */
	maxAttachmentBytes?: number;
};

/** A file still being read or staged. Its type is known from the start, so its placeholder can take the shape its tile will. */
type PendingFileAttachment = Pick<FileAttachment, "id" | "name" | "mimeType" | "file"> & { batchIds: readonly string[] };

type SharedAttachmentUpdate = {
	pending: number;
	pendingAttachments: PendingFileAttachment[];
	attachments?: FileAttachment[];
	error?: string | null;
};

type SharedAttachmentEntry = {
	tail?: Promise<unknown>;
	pending: Map<symbol, PendingFileAttachment[]>;
	generation: number;
	listeners: Map<symbol, (update: SharedAttachmentUpdate) => void>;
	attachments?: FileAttachment[];
	error?: string | null;
};

type SharedAttachmentWork = { token: symbol; generation: number };

// One controller per file still being read or prepared, by its pending id.
// Removing the file while it waits aborts it; so does discarding the work.
const pendingFileControllers = new Map<string, AbortController>();

function abortPendingFiles(files: Iterable<PendingFileAttachment>): void {
	for (const file of files) pendingFileControllers.get(file.id)?.abort();
}

/** A signal that aborts once every one of these has. */
function whenAllAborted(signals: AbortSignal[]): AbortSignal {
	const controller = new AbortController();
	const check = () => {
		if (signals.every((signal) => signal.aborted)) controller.abort();
	};
	for (const signal of signals) signal.addEventListener("abort", check, { once: true });
	check();
	return controller.signal;
}

/**
 * Take one file off a shared work's pending list. A file that was cancelled
 * and leaves its work with none takes the work off too, so nothing waits on it
 * and whatever it still finishes is not attached.
 */
function removeSharedPendingFile(key: string, id: string, cancelled: boolean): void {
	const entry = sharedAttachmentEntries.get(key);
	if (!entry) return;
	for (const [token, files] of entry.pending) {
		if (!files.some((file) => file.id === id)) continue;
		const rest = files.filter((file) => file.id !== id);
		if (cancelled && rest.length === 0) entry.pending.delete(token);
		else entry.pending.set(token, rest);
		notifySharedAttachmentEntry(key);
		return;
	}
}

/** The reason one file could not be prepared, as its preparer said it. */
function preparationFailure(error: unknown): string {
	const message = error instanceof Error ? error.message.trim() : "";
	return message || "The file couldn’t be uploaded.";
}

type CapturedPendingFileAttachmentEntry = {
	key: string;
	generation: number;
	tokens: readonly symbol[];
};

const pendingFileAttachmentCaptureEntries = Symbol("pending-file-attachment-capture");

/** Opaque handle for attachment work that was pending at a user-approved boundary. */
export type PendingFileAttachmentCapture = {
	readonly [pendingFileAttachmentCaptureEntries]: readonly CapturedPendingFileAttachmentEntry[];
};

function sharedAttachmentSnapshot(attachments: FileAttachment[]): FileAttachment[] {
	return attachments.map(({ id, mimeType, bytes, name, stagedPath, data, dataUrl, file }) => ({
		id,
		mimeType,
		bytes,
		name,
		// Unstaged files have no durable copy. Keep their bytes, or the handle on
		// disk of one too large to read, for retry. A cloud file's only local
		// preview is its bytes, so it keeps its dataUrl.
		...(stagedPath ? { stagedPath, ...(isCloudAttachmentReference(stagedPath) ? { dataUrl } : {}) } : { data, dataUrl, ...(data ? {} : { file }) }),
	}));
}

// Staging belongs to the AO session, not to one React mount. A controller or
// surface remount can happen while the daemon is writing bytes; keeping this
// tiny registry lets the replacement hook remain pending and receive the staged
// descriptors instead of restoring storage before the write and missing them.
const sharedAttachmentEntries = new Map<string, SharedAttachmentEntry>();

function sharedEntry(key: string): SharedAttachmentEntry {
	let entry = sharedAttachmentEntries.get(key);
	if (!entry) {
		entry = { pending: new Map(), generation: 0, listeners: new Map() };
		sharedAttachmentEntries.set(key, entry);
	}
	return entry;
}

function notifySharedAttachmentEntry(
	key: string,
	update: Omit<SharedAttachmentUpdate, "pending" | "pendingAttachments"> = {},
	originToken?: symbol,
): void {
	const entry = sharedAttachmentEntries.get(key);
	if (!entry) return;
	if (update.attachments !== undefined) entry.attachments = update.attachments;
	if (update.error !== undefined) entry.error = update.error;
	const notification = { pending: entry.pending.size, pendingAttachments: [...entry.pending.values()].flat(), ...update };
	for (const [token, listener] of entry.listeners) {
		if (token !== originToken) listener(notification);
	}
}

function beginSharedAttachmentWork(key: string, files: PendingFileAttachment[]): SharedAttachmentWork {
	const entry = sharedEntry(key);
	const work = { token: Symbol("chat-attachment-work"), generation: entry.generation };
	entry.pending.set(work.token, files);
	notifySharedAttachmentEntry(key);
	return work;
}

function endSharedAttachmentWork(key: string, token: symbol): void {
	const entry = sharedAttachmentEntries.get(key);
	if (!entry) return;
	entry.pending.delete(token);
	notifySharedAttachmentEntry(key);
	if (
		entry.pending.size === 0 &&
		entry.listeners.size === 0 &&
		(entry.attachments?.length ?? 0) === 0
	) {
		sharedAttachmentEntries.delete(key);
	}
}

function subscribeSharedAttachmentWork(
	key: string,
	token: symbol,
	listener: (update: SharedAttachmentUpdate) => void,
): () => void {
	const entry = sharedEntry(key);
	entry.listeners.set(token, listener);
	listener({
		pending: entry.pending.size,
		pendingAttachments: [...entry.pending.values()].flat(),
		...(entry.attachments !== undefined ? { attachments: entry.attachments } : {}),
		...(entry.error !== undefined ? { error: entry.error } : {}),
	});
	return () => {
		entry.listeners.delete(token);
		if (
			entry.pending.size === 0 &&
			entry.listeners.size === 0 &&
			(entry.attachments?.length ?? 0) === 0
		) {
			sharedAttachmentEntries.delete(key);
		}
	};
}

function sharedAttachmentPending(key: string | undefined): boolean {
	return Boolean(key && (sharedAttachmentEntries.get(key)?.pending.size ?? 0) > 0);
}

function sharedAttachmentWorkIsCurrent(key: string, work: SharedAttachmentWork): boolean {
	const entry = sharedAttachmentEntries.get(key);
	return Boolean(entry && entry.generation === work.generation && entry.pending.has(work.token));
}

export function discardPendingFileAttachments(key: string): void {
	const entry = sharedAttachmentEntries.get(key);
	if (!entry) return;
	entry.generation += 1;
	for (const files of entry.pending.values()) abortPendingFiles(files);
	entry.pending.clear();
	notifySharedAttachmentEntry(key, { error: null });
}

function attachmentKeyBelongsToSession(key: string, sessionId: string): boolean {
	return key === sessionId || chatDraftScopeSessionId(key) === sessionId;
}

/** Capture only the work that is pending when the user confirms leaving Chat. */
export function capturePendingFileAttachmentsForSession(
	sessionId: string,
): PendingFileAttachmentCapture {
	const entries: CapturedPendingFileAttachmentEntry[] = [];
	for (const [key, entry] of sharedAttachmentEntries) {
		if (!attachmentKeyBelongsToSession(key, sessionId) || entry.pending.size === 0) continue;
		entries.push({ key, generation: entry.generation, tokens: [...entry.pending.keys()] });
	}
	return { [pendingFileAttachmentCaptureEntries]: entries };
}

/**
 * Cancel exactly the pending work represented by a prior confirmation. Work
 * begun afterward remains current and can finish into the recoverable draft.
 */
export function discardCapturedPendingFileAttachments(
	capture: PendingFileAttachmentCapture,
): void {
	for (const captured of capture[pendingFileAttachmentCaptureEntries]) {
		const entry = sharedAttachmentEntries.get(captured.key);
		if (!entry || entry.generation !== captured.generation) continue;
		let changed = false;
		for (const token of captured.tokens) {
			abortPendingFiles(entry.pending.get(token) ?? []);
			changed = entry.pending.delete(token) || changed;
		}
		if (!changed) continue;
		notifySharedAttachmentEntry(captured.key);
		if (
			entry.pending.size === 0 &&
			entry.listeners.size === 0 &&
			(entry.attachments?.length ?? 0) === 0
		) {
			sharedAttachmentEntries.delete(captured.key);
		}
	}
}

/** Cancel every in-flight renderer generation owned by one logical AO session. */
export function discardPendingFileAttachmentsForSession(sessionId: string): void {
	for (const key of [...sharedAttachmentEntries.keys()]) {
		if (attachmentKeyBelongsToSession(key, sessionId)) discardPendingFileAttachments(key);
	}
}

/**
 * Remove only renderer descriptors/work for a deleted session incarnation. The
 * durable worktree bytes are intentionally outside this registry and untouched.
 */
export function purgeFileAttachmentsForSession(sessionId: string): void {
	for (const key of [...sharedAttachmentEntries.keys()]) {
		if (attachmentKeyBelongsToSession(key, sessionId)) purgeFileAttachments(key);
	}
}

/** Retire one completed owner without touching other drafts or staged bytes. */
export function purgeFileAttachments(key: string): void {
	const entry = sharedAttachmentEntries.get(key);
	if (!entry) return;
	entry.generation += 1;
	for (const files of entry.pending.values()) abortPendingFiles(files);
	entry.pending.clear();
	notifySharedAttachmentEntry(key, { attachments: [], error: null });
	if (entry.listeners.size === 0) sharedAttachmentEntries.delete(key);
}

export { isSupportedImageAttachment };

const readFileAsBase64 = (file: File, signal: AbortSignal): Promise<{ dataUrl: string; data: string }> =>
	new Promise((resolve, reject) => {
		const reader = new FileReader();
		const abort = () => {
			reader.abort();
			reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		reader.onloadend = () => signal.removeEventListener("abort", abort);
		reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
		reader.onload = () => {
			const dataUrl = typeof reader.result === "string" ? reader.result : "";
			const comma = dataUrl.indexOf(",");
			if (!dataUrl || comma < 0) {
				reject(new Error("Unreadable file data"));
				return;
			}
			resolve({
				dataUrl,
				data: dataUrl.slice(comma + 1),
			});
		};
		reader.readAsDataURL(file);
	});

/**
 * useFileAttachments stages files pasted, dropped, or picked into a brief and
 * exposes them as upload-ready payloads. The count cap (mirroring the backend)
 * is enforced here; files have no size cap unless the destination sets one.
 * Rejections / unreadable files surface through `error` for inline feedback,
 * until the next attachment action, a typed key (dismissError), or a send.
 *
 * Supports all file types except SVG (blocked for security). Images show thumbnails,
 * other files show a generic file icon.
 */
export function useFileAttachments(options: FileAttachmentOptions = {}) {
	const {
		initialAttachments = [],
		initialKey,
		prepareAttachments,
		prepareEach = false,
		onAttachmentsChange,
		maxAttachmentBytes,
	} = options;
	const [attachments, setAttachments] = useState<FileAttachment[]>(() => initialAttachments);
	const [error, setError] = useState<string | null>(null);
	const [preparing, setPreparing] = useState(() => sharedAttachmentPending(initialKey));
	const [pendingAttachments, setPendingAttachments] = useState<PendingFileAttachment[]>(() =>
		initialKey ? [...(sharedAttachmentEntries.get(initialKey)?.pending.values() ?? [])].flat() : []);
	const { urls: previewUrls, startPreviews } = useLocalImageUrls(
		[...attachments, ...pendingAttachments].slice(0, MAX_ATTACHMENTS).flatMap(({ file }) => file ?? []),
		maxAttachmentBytes,
	);
	const attachmentsRef = useRef<FileAttachment[]>(initialAttachments);
	const initialKeyRef = useRef(initialKey);
	const listenerTokenRef = useRef(Symbol("file-attachment-listener"));
	const localPending = useRef(new Set<PendingFileAttachment>());
	const pendingReadsRef = useRef<Set<Promise<unknown>>>(new Set());
	const addQueueRef = useRef<Promise<unknown> | undefined>(undefined);
	const generationRef = useRef(0);

	useLayoutEffect(() => {
		if (initialKeyRef.current === initialKey) return;
		generationRef.current++;
		initialKeyRef.current = initialKey;
		addQueueRef.current = undefined;
		pendingReadsRef.current.clear();
		attachmentsRef.current = initialAttachments;
		setAttachments(initialAttachments);
		setError(null);
		setPreparing(sharedAttachmentPending(initialKey));
		setPendingAttachments(initialKey ? [...(sharedAttachmentEntries.get(initialKey)?.pending.values() ?? [])].flat() : []);
	}, [initialAttachments, initialKey]);

	useEffect(() => {
		if (!initialKey) return;
		return subscribeSharedAttachmentWork(initialKey, listenerTokenRef.current, (update) => {
			setPendingAttachments((current) => current.length === update.pendingAttachments.length &&
				current.every((file, index) => file.id === update.pendingAttachments[index]?.id)
				? current : update.pendingAttachments);
			if (update.attachments) {
				attachmentsRef.current = update.attachments;
				setAttachments(update.attachments);
				onAttachmentsChange?.(update.attachments);
			}
			if (update.error !== undefined) setError(update.error);
			setPreparing(update.pending > 0);
		});
	}, [initialKey, onAttachmentsChange]);

	const reportError = useCallback((message: string) => {
		const append = (previous?: string | null) => previous ? previous + " " + message : message;
		if (initialKey) notifySharedAttachmentEntry(initialKey, { error: append(sharedAttachmentEntries.get(initialKey)?.error) });
		else setError(append);
	}, [initialKey]);

	const processFiles = useCallback(async (batch: { file: File; id: string }[], generation: number, sharedWork?: SharedAttachmentWork): Promise<FileAttachment[]> => {
		if (generationRef.current !== generation) return [];
		if (initialKey && sharedWork && !sharedAttachmentWorkIsCurrent(initialKey, sharedWork)) return [];
		// A file removed while it waited is not read, staged or attached.
		const cancelled = (id: string) => pendingFileControllers.get(id)?.signal.aborted !== false;
		const files = batch.filter(({ id }) => !cancelled(id));
		if (!files.length) return [];
		const errors = new Set<string>();

		// Check metadata before each read so rejected files never enter JS memory.
		// Only a small file is read; a large one stays a handle on disk and is
		// streamed to the daemon when it is sent.
		const pendingReads = (async () => {
			const results: Array<{ id: string; file: File; result?: { dataUrl: string; data: string } }> = [];
			for (const { id, file } of files) {
				if (cancelled(id)) continue;
				if (generationRef.current !== generation ||
					(initialKey && sharedWork && !sharedAttachmentWorkIsCurrent(initialKey, sharedWork))) break;
				if (attachmentsRef.current.length + results.length >= MAX_ATTACHMENTS) {
					errors.add(attachmentLimitMessage());
					break;
				}
				if (maxAttachmentBytes === undefined && file.size > INLINE_ATTACHMENT_BYTES) {
					results.push({ id, file });
					continue;
				}
				const result = await readFileAsBase64(file, pendingFileControllers.get(id)!.signal).catch(() => null);
				if (cancelled(id)) continue;
				if (!result) {
					errors.add(`Some files couldn't be read and were skipped.`);
					continue;
				}
				results.push({ id, file, result });
			}
			return results;
		})();
		pendingReadsRef.current.add(pendingReads);
		const results = await pendingReads;
		pendingReadsRef.current.delete(pendingReads);
		if (generationRef.current !== generation) return [];
		if (initialKey && sharedWork && !sharedAttachmentWorkIsCurrent(initialKey, sharedWork)) return [];

		const fresh: FileAttachment[] = [];
		for (const { id, file, result } of results) {
			if (cancelled(id)) continue;
			const isImage = file.type.startsWith("image/") && isSupportedImageAttachment(file.type);
			// The file keeps its pending id, which its chip and cancellation use.
			fresh.push({
				id,
				mimeType: file.type || "application/octet-stream",
				bytes: file.size,
				name: file.name,
				dataUrl: isImage ? result?.dataUrl : undefined,
				data: result?.data,
				file,
			});
		}

		const accepted = [...attachmentsRef.current];
		const acceptedFresh: FileAttachment[] = [];
		for (const a of fresh) {
			if (accepted.length >= MAX_ATTACHMENTS) {
				errors.add(attachmentLimitMessage());
				break;
			}
			accepted.push(a);
			acceptedFresh.push(a);
		}
		let added: FileAttachment[] = [];
		// Append to the live list, read after any wait: a removal that happened
		// while bytes were being staged must not resurrect an older snapshot.
		const commit = (prepared: FileAttachment[]) => {
			const shared = initialKey ? sharedAttachmentEntries.get(initialKey)?.attachments : undefined;
			const latest = shared?.map((item) => attachmentsRef.current.find(({ id }) => id === item.id) ?? item);
			const next = [...(latest ?? attachmentsRef.current), ...prepared];
			added = [...added, ...prepared];
			if (prepareEach && added.length > 1) {
				const order = (item: FileAttachment) => batch.findIndex(({ id }) => id === item.id);
				added.sort((a, b) => order(a) - order(b));
				next.sort((a, b) => order(a) - order(b));
			}
			attachmentsRef.current = next;
			setAttachments(next);
			onAttachmentsChange?.(next);
			if (initialKey) {
				notifySharedAttachmentEntry(
					initialKey,
					{ attachments: sharedAttachmentSnapshot(next) },
					listenerTokenRef.current,
				);
			}
		};
		const current = () => generationRef.current === generation &&
			!(initialKey && sharedWork && !sharedAttachmentWorkIsCurrent(initialKey, sharedWork));
		if (acceptedFresh.length > 0 && prepareAttachments && prepareEach) {
			// Each file on its own: one attaches as soon as it is ready, one that
			// fails says why, and one removed meanwhile is dropped.
			const failures = new Map<string, string[]>();
			await Promise.all(acceptedFresh.map(async (attachment) => {
				const signal = pendingFileControllers.get(attachment.id)?.signal;
				if (!signal || signal.aborted) return;
				try {
					const [prepared] = await raceAbort(prepareAttachments([attachment], signal), signal);
					if (!prepared) throw new Error("Attachment staging returned an incomplete result");
					if (!current() || signal.aborted) return;
					commit([prepared]);
					if (initialKey) removeSharedPendingFile(initialKey, attachment.id, false);
					else setPendingAttachments((pending) => pending.filter((file) => file.id !== attachment.id));
				} catch (error) {
					if (!current() || signal.aborted) return;
					const reason = preparationFailure(error);
					failures.set(reason, [...(failures.get(reason) ?? []), attachment.name]);
				}
			}));
			if (generationRef.current !== generation) return [];
			for (const [reason, names] of failures) errors.add(`Couldn’t attach ${names.join(", ")}: ${reason}`);
		} else if (acceptedFresh.length > 0) {
			let prepared = acceptedFresh;
			if (prepareAttachments) {
				try {
					// Removing a file waits for its batch and drops it; removing them
					// all lets the preparer stop.
					const signals = acceptedFresh.flatMap((attachment) => pendingFileControllers.get(attachment.id)?.signal ?? []);
					const signal = whenAllAborted(signals);
					prepared = await raceAbort(prepareAttachments(acceptedFresh, signal), signal);
					if (generationRef.current !== generation) return [];
					if (initialKey && sharedWork && !sharedAttachmentWorkIsCurrent(initialKey, sharedWork)) return [];
					if (prepared.length !== acceptedFresh.length) {
						throw new Error("Attachment staging returned an incomplete result");
					}
				} catch {
					if (generationRef.current !== generation) return [];
					if (initialKey && sharedWork && !sharedAttachmentWorkIsCurrent(initialKey, sharedWork)) return [];
					const failed = acceptedFresh.filter(({ id }) => !cancelled(id));
					if (failed.length) {
						const names = failed.map(({ name }) => name).join(", ");
						const pending = initialKey ? sharedAttachmentEntries.get(initialKey)?.pending.size : localPending.current.size;
						const otherFiles = attachmentsRef.current.length || (pending ?? 0) > (initialKey ? 1 : failed.length);
						errors.add(otherFiles ? appI18n.t("chat.draft.attachFailed", { names }) : "Files couldn’t be saved. Nothing was attached.");
					}
					if (errors.size) reportError([...errors].join(" "));
					return [];
				}
			}
			// The preparer answers in order, one for each file it was given.
			const kept = prepared.filter((_, index) => !cancelled(acceptedFresh[index]!.id));
			if (kept.length > 0) commit(kept);
		}
		if (errors.size && current()) reportError([...errors].join(" "));
		return added;
	}, [initialKey, maxAttachmentBytes, onAttachmentsChange, prepareAttachments, prepareEach, reportError]);

	const getPendingAttachments = useCallback(() => initialKey
		? [...(sharedAttachmentEntries.get(initialKey)?.pending.values() ?? [])].flat()
		: [...localPending.current], [initialKey]);

	/** Resolves with the attachments this batch actually added, staged when staging is on. */
	const addFiles = useCallback((files: Iterable<File>, ids?: ReadonlyMap<File, string>, reservedSlots = 0): Promise<FileAttachment[]> => {
		// Serialize batches. Two paste/drop events can arrive before React publishes
		// `preparing`; processing both against the same attachment snapshot could
		// otherwise exceed count/byte caps or overwrite one batch with the other.
		const sharedKey = initialKey;
		const entry = sharedKey ? sharedEntry(sharedKey) : undefined;
		const previous = entry ? entry.tail : addQueueRef.current;
		if (!previous) {
			setError(null);
			if (sharedKey) notifySharedAttachmentEntry(sharedKey, { error: null });
		}
		const pendingFiles = getPendingAttachments();
		const occupied = new Set([...attachmentsRef.current, ...pendingFiles].map(({ id }) => id));
		const batch: File[] = [];
		const errors = new Set<string>();
		for (const file of files) {
			if (!file.type && (!file.size || file.name.endsWith("/"))) continue;
			if (file.type.toLowerCase().trim() === "image/svg+xml") {
				errors.add("SVG files are not supported for security reasons.");
			} else if (maxAttachmentBytes !== undefined && file.size > maxAttachmentBytes) {
				errors.add(`Each file must be under ${mb(maxAttachmentBytes)} MB.`);
			} else if (occupied.size + batch.length + reservedSlots >= MAX_ATTACHMENTS) {
				errors.add(attachmentLimitMessage());
				break;
			} else batch.push(file);
		}
		if (errors.size) reportError([...errors].join(" "));
		if (!batch.length) return Promise.resolve([]);
		startPreviews(batch);
		const generation = generationRef.current;
		const batchIds = batch.map((file) => ids?.get(file) ?? crypto.randomUUID());
		const pending = batch.map((file, index) => ({ id: batchIds[index]!, name: file.name, mimeType: file.type, file, batchIds }));
		for (const file of pending) pendingFileControllers.set(file.id, new AbortController());
		const entries = batch.map((file, index) => ({ file, id: pending[index]!.id }));
		const sharedWork = sharedKey ? beginSharedAttachmentWork(sharedKey, pending) : undefined;
		if (!sharedKey) {
			for (const item of pending) localPending.current.add(item);
			setPendingAttachments((current) => [...current, ...pending]);
		}
		setPreparing(true);
		// Preserve the hook's existing contract: the first FileReader starts in the
		// same turn as addFiles. Only a later overlapping batch needs to wait for the
		// current queue, otherwise callers cannot observe the pending read immediately.
		const start = () => processFiles(entries, generation, sharedWork);
		const run = previous ? previous.then(start) : start();
		const settled = run
			.catch((): FileAttachment[] => {
				if (generation === generationRef.current && (!sharedKey || !sharedWork || sharedAttachmentWorkIsCurrent(sharedKey, sharedWork))) {
					reportError("Some files couldn’t be prepared and were skipped.");
				}
				return [];
			})
			.finally(() => {
				for (const file of pending) pendingFileControllers.delete(file.id);
				if (entry?.tail === settled) entry.tail = undefined;
				if (addQueueRef.current === settled) addQueueRef.current = undefined;
				if (sharedKey && sharedWork) endSharedAttachmentWork(sharedKey, sharedWork.token);
				else {
					for (const item of pending) localPending.current.delete(item);
					setPendingAttachments((current) => current.filter((file) => !pending.some((item) => item.id === file.id)));
					if (!addQueueRef.current && generation === generationRef.current) setPreparing(false);
				}
			});
		if (entry) entry.tail = settled;
		addQueueRef.current = settled;
		return settled;
	}, [getPendingAttachments, initialKey, maxAttachmentBytes, processFiles, reportError, startPreviews]);

	/**
	 * Clear the notice about files that were not attached. Their files are gone,
	 * so it would otherwise stay under the composer until the next attachment.
	 */
	const dismissError = useCallback(() => {
		setError(null);
		if (initialKey && sharedAttachmentEntries.get(initialKey)?.error) {
			notifySharedAttachmentEntry(initialKey, { error: null }, listenerTokenRef.current);
		}
	}, [initialKey]);

	/**
	 * Remove a file that is still being read or uploaded: its upload is
	 * cancelled, its chip goes at once, and nothing waits on it any more.
	 */
	const cancelPending = useCallback((id: string) => {
		pendingFileControllers.get(id)?.abort();
		if (initialKey) removeSharedPendingFile(initialKey, id, true);
		else {
			for (const file of localPending.current) {
				if (file.id === id) localPending.current.delete(file);
			}
			setPendingAttachments((current) => current.filter((file) => file.id !== id));
		}
	}, [initialKey]);

	const remove = useCallback((id: string) => {
		const next = attachmentsRef.current.filter((a) => a.id !== id);
		attachmentsRef.current = next;
		setAttachments(next);
		onAttachmentsChange?.(next);
		if (initialKey) {
			notifySharedAttachmentEntry(
				initialKey,
				{ attachments: sharedAttachmentSnapshot(next), error: null },
				listenerTokenRef.current,
			);
		}
		setError(null);
	}, [initialKey, onAttachmentsChange]);

	const clear = useCallback(() => {
		generationRef.current++;
		pendingReadsRef.current.clear();
		if (!initialKey) {
			setPreparing(false);
			addQueueRef.current = undefined;
			abortPendingFiles(localPending.current);
			localPending.current.clear();
			setPendingAttachments([]);
		}
		attachmentsRef.current = [];
		setAttachments([]);
		onAttachmentsChange?.([]);
		if (initialKey) {
			notifySharedAttachmentEntry(
				initialKey,
				{ attachments: [], error: null },
				listenerTokenRef.current,
			);
		}
		setError(null);
	}, [initialKey, onAttachmentsChange]);

	const reconcilePersistedAttachments = useCallback((persisted: FileAttachment[]) => {
		// A hidden React Activity renders before its effects subscribe. By the time it
		// reconnects, another same-scope surface may have accepted and cleared the
		// durable draft. Prefer a live shared descriptor snapshot when one exists (it
		// owns pending work and failed-persistence recovery); otherwise re-seed from
		// storage at the commit boundary instead of reviving render-time descriptors.
		const shared = initialKey
			? sharedAttachmentEntries.get(initialKey)?.attachments
			: undefined;
		const next = shared ?? persisted;
		attachmentsRef.current = next;
		setAttachments(next);
	}, [initialKey]);

	/** Puts back the files of a message that was handed back, over whatever the shared draft holds. */
	const restoreAttachments = useCallback((restored: FileAttachment[]) => {
		attachmentsRef.current = restored;
		setAttachments(restored);
		if (initialKey) notifySharedAttachmentEntry(initialKey, { attachments: restored, error: null }, listenerTokenRef.current);
	}, [initialKey]);

	const toPayload = useCallback(
		(): FileAttachmentPayload[] =>
			attachments.flatMap(({ mimeType, data, file }) => attachmentPayload({ mimeType, data, file })),
		[attachments],
	);

	const toSettledPayload = useCallback(async (): Promise<FileAttachmentPayload[]> => {
		while (addQueueRef.current) await addQueueRef.current;
		while (pendingReadsRef.current.size > 0) {
			await Promise.allSettled(Array.from(pendingReadsRef.current));
		}
		return attachmentsRef.current.flatMap(({ mimeType, data, file }) => attachmentPayload({ mimeType, data, file }));
	}, []);
	// Read from the same ref as toSettledPayload so a submit resumed after FileReader
	// completion can cache staged paths without waiting for another React render.
	const attachmentSignature = useCallback(
		() => attachmentsRef.current.map((attachment) => attachment.id).join(":"),
		[],
	);
	const hasPendingReads = useCallback(
		() => pendingReadsRef.current.size > 0 || sharedAttachmentPending(initialKey),
		[initialKey],
	);
	const hasPendingWork = useCallback(
		() => Boolean(addQueueRef.current) || pendingReadsRef.current.size > 0 || sharedAttachmentPending(initialKey),
		[initialKey],
	);

	return {
		attachments,
		pendingAttachments,
		previewUrls,
		error,
		preparing,
		addFiles,
		remove,
		cancelPending,
		dismissError,
		clear,
		reconcilePersistedAttachments,
		restoreAttachments,
		getAttachments: () => attachmentsRef.current,
		getPendingAttachments,
		toPayload,
		toSettledPayload,
		attachmentSignature,
		hasPendingReads,
		hasPendingWork,
	};
}
